# open-victor

A Slack bot you host yourself. Mention it in a thread and it runs a coding agent on your
repository, then replies in the thread with the answer or a draft pull request.

It runs on one Linux server, talks to Slack over Socket Mode so it needs no public URL, and
uses the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) to do the
work. The bot is called Victor by default. You can call yours anything.

This is an independent project. It is not affiliated with or endorsed by Anthropic or Slack.

## Using it

- In a channel, write `@victor <what you want>` in a thread. It reads the whole thread as
  context, reacts 👀, posts progress, and replies with what it did and a draft PR link.
- In a DM, every message is a request. Paste a link to a Slack thread and it reads that
  thread for context. The reply stays in the DM.
- For a follow-up, mention it again in the same thread, for example `@victor also add a
  test`. It resumes the same session and worktree, and sees only the messages since its last run.
- Only the people on your allow list can start work. Anyone else gets a one-line refusal.
  Other people's messages in a thread reach the agent as context, marked as not instructions.
- It runs one job at a time. Extra requests queue, and it says so.
- A question costs no worktree. It answers from a clean clone of your base branch. A
  worktree and branch appear only when the request needs code changed.
- With a Linear API key, it reads tickets, and every PR gets one: the ticket the thread
  names, an existing match, or a new one. Without a key, Linear is never mentioned.
- It reads the web for changelogs and API docs.

## How it works

```
Slack (Socket Mode) -> src/index.ts -> main clone reset to the base branch (src/workspace.ts)
                                    -> brief from the thread (src/brief.ts)
                                    -> Claude Agent SDK query() (src/runner.ts)
                                    -> progress edits + final reply in the thread
```

- Every job starts in `~victor/repo`, the main clone, reset to `origin/<baseBranch>` first.
  A hook refuses edits anywhere in it except the thread's own worktree, so it stays clean.
- When the request needs a change, the agent runs `start-work [branch]`. That creates the
  thread's worktree at `~victor/repo/.claude/worktrees/slack-<channel>-<ts>` and runs your
  `worktreeSetup` command in it. The bot adds that directory to the clone's
  `.git/info/exclude`, so you need not change your `.gitignore`.
- The agent loads your repo's `CLAUDE.md` and `.claude/settings.json`, and nothing from a
  home directory.
- Threads idle for `worktreeTtlDays` are forgotten and their worktrees removed. Branches and
  PRs stay.

## Quick start

This is the short version. [QUICKSTART.md](QUICKSTART.md) is the full walkthrough, with what
you should see at each step and what to do when something goes wrong.

You need a Linux server with systemd, and these installed system-wide (in `/usr`, not under
a home directory): Node 20 or newer, [Bun](https://bun.sh), git and the
[GitHub CLI](https://cli.github.com). The repository must be on GitHub, because the agent
opens pull requests with `gh`.

**1. Create the Slack app.** Go to [api.slack.com/apps](https://api.slack.com/apps), choose
Create New App, then From a manifest, and paste [`slack-manifest.yaml`](slack-manifest.yaml).
Install it to your workspace. Copy the Bot User OAuth Token, which starts `xoxb-`. Under
Basic Information, create an App-Level Token with the `connections:write` scope, which
starts `xapp-`.

**2. Get the other two keys.**

- An Anthropic API key from the [Claude Console](https://console.anthropic.com). Give it a
  spend limit.
- A GitHub [fine-grained token](https://github.com/settings/personal-access-tokens) for the
  one repository the bot works on. Permissions: Contents read and write, Pull requests read
  and write. Leave Workflows off.

**3. Install.** On the server, as an admin user who can sudo:

```bash
git clone https://github.com/ghardieno8/open-victor.git
```

```bash
cd open-victor && bash deploy/install.sh
```

The script builds the app, creates an unprivileged `victor` user, installs the app
read-only in `/opt/open-victor`, writes `/etc/victor/victor.config.json` and a sandboxed
systemd unit, and tells you what is left to fill in.

**4. Fill in the config.**

```bash
sudoedit /etc/victor/victor.config.json
```

Set `repoUrl`, `allowedSlackUsers` and the four values under `secrets`. To find a Slack
user id, open the person's profile in Slack, click the three dots, and choose Copy member
ID. Then start it and watch the log:

```bash
sudo systemctl restart victor && sudo journalctl -u victor -f
```

The first start clones your repository. When the log says `connected as`, it is ready.

**5. Try it.** Invite the bot to a channel with `/invite @victor` and ask it something:
`@victor where do we validate upload sizes?`

## Configuration

Everything is in one file, `victor.config.json`. Start from
[`victor.config.example.json`](victor.config.example.json). Every setting also has an
environment variable, and the variable wins when both are set, so you can run from the
environment alone. That suits Docker, and it lets you keep secrets out of the JSON. See
[`deploy/env.example`](deploy/env.example).

| Key | Environment variable | What it does |
| --- | --- | --- |
| `repoUrl` | `REPO_URL` | Clone URL of the repository to work on. Required. |
| `allowedSlackUsers` | `ALLOWED_SLACK_USERS` | Slack user ids that may start work. Required. Comma-separated in the environment. |
| `botName` | `BOT_NAME` | What the bot calls itself in prompts, logs and commits. Default `Victor`. |
| `baseBranch` | `BASE_BRANCH` | Branch that work starts from and PRs target. Default `main`. |
| `model` | `AGENT_MODEL` | Model id, for example `claude-opus-5-5`. Empty uses the SDK's default. |
| `maxTurns` | `AGENT_MAX_TURNS` | Turn limit for one job. Default 300. |
| `timeoutMinutes` | `AGENT_TIMEOUT_MIN` | Time limit for one job. Default 120. |
| `worktreeTtlDays` | `WORKTREE_TTL_DAYS` | Idle days before a thread's worktree is removed. Default 7. |
| `mainSetup` | `MAIN_SETUP` | Shell command run in the main clone after cloning and whenever the base branch moves. Use it to install dependencies, for example `npm ci`. |
| `worktreeSetup` | `WORKTREE_SETUP` | Shell command run in each new worktree, for example `npm ci && cp "$AGENT_REPO/.env" .env`. |
| `instructions` | `AGENT_INSTRUCTIONS` | Text added to the agent's system prompt. Put your house rules here, for example which checks to run before a PR. |
| `linearTeam` | `LINEAR_TEAM` | Linear team key for new tickets when the request names no team, for example `ENG`. |
| `gitName`, `gitEmail` | `GIT_NAME`, `GIT_EMAIL` | Commit identity. Defaults to the bot name and `<name>@localhost`. |
| `scratchDb` | | Optional scratch database, created by the installer. See below. |
| `secrets.slackBotToken` | `SLACK_BOT_TOKEN` | The `xoxb-` token. Required. |
| `secrets.slackAppToken` | `SLACK_APP_TOKEN` | The `xapp-` token. Required. |
| `secrets.anthropicApiKey` | `ANTHROPIC_API_KEY` | Pays for the agent's runs. Required, unless you use the personal token below. |
| `secrets.githubToken` | `GH_TOKEN` | Clones, pushes and opens PRs. Needed for a private repo and for any PR. |
| `secrets.linearApiKey` | `LINEAR_API_KEY` | Optional. Turns on the Linear behaviour. |

The setup commands and the agent get these variables: `AGENT_REPO` for the main clone,
`AGENT_WORKTREE`, `AGENT_BRANCH`, `AGENT_BASE_BRANCH`, and `SCRATCH_DATABASE_URL` when you
have a scratch database. The service's PATH is `~victor/.local/bin:/usr/local/bin:/usr/bin:/bin`,
so the tools your repo needs must be in one of those.

The bot reads its config only when it starts. After a change, run
`sudo systemctl restart victor`. A restart kills a running job, so check first:
`pgrep -u victor -f claude` prints nothing when the bot is idle.

### Scratch database

If your tests need Postgres, the installer can create a role and a database that only the
bot uses. Set `scratchDb.enabled` to `true`, and set `scratchDb.psql` to a command that
reaches Postgres as a superuser, such as `sudo -u postgres psql` or
`docker exec -i my-postgres psql -U postgres`. Run `deploy/install.sh` again. It writes the
connection URL to `/etc/victor/env` as `SCRATCH_DATABASE_URL`. Point your app at it in
`mainSetup` or `worktreeSetup`, for example
`echo "DATABASE_URL=$SCRATCH_DATABASE_URL" > .env`.

## Slack app manifest

This is [`slack-manifest.yaml`](slack-manifest.yaml). Change the two names if your bot is
not called Victor. Slack matches mentions by the bot's user id, so you can rename it later
in the app's App Home settings without touching the server.

```yaml
display_information:
  name: Victor
  description: Turns requests in a thread into coding agent runs and draft pull requests.
  background_color: "#0f172a"
features:
  app_home:
    home_tab_enabled: false
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
  bot_user:
    display_name: victor
    always_online: true
oauth_config:
  scopes:
    bot:
      - app_mentions:read  # @victor in channels
      - channels:history   # read the thread it was mentioned in (public channels)
      - groups:history     # same, private channels it has been invited to
      - im:history         # DMs to the bot
      - chat:write         # progress and results
      - reactions:write    # 👀 / ✅ on the request
      - users:read         # names in the brief
settings:
  event_subscriptions:
    bot_events:
      - app_mention
      - message.im
  interactivity:
    is_enabled: false
  org_deploy_enabled: false
  socket_mode_enabled: true
  token_rotation_enabled: false
```

## Authentication

Use an Anthropic API key. It is the default, it is what the Agent SDK documents, and it is
the only option for a bot that more than one person uses.

There is one other option, for personal use only. If you are the only person on the allow
list and you pay for a Claude subscription, you can run the bot on that subscription. Run
`claude setup-token` on a machine where you are signed in to Claude Code, and put the
one-year token it prints in `secrets.claudeCodeOauthToken` or `CLAUDE_CODE_OAUTH_TOKEN`.
Leave the API key empty, because the API key wins when both are set.

Do not use that token for a team bot, and do not offer it to anyone else. Anthropic's
[Agent SDK docs](https://code.claude.com/docs/en/agent-sdk/overview) say that, unless
previously approved, third-party developers may not offer claude.ai login or rate limits
for their products, including agents built on the SDK. Their
[usage policy](https://code.claude.com/docs/en/legal-and-compliance) says the same about
routing requests through subscription credentials on behalf of other users. The bot logs a
warning at start when it runs on a subscription token. Check the current terms yourself
before you rely on this.

## Security

Read this before you install it on a server that holds anything else.

The agent runs with permission prompts bypassed. Nobody is there to approve a command, so
it runs every command it decides to run. That makes two things true. Whatever the bot's
Linux user can do, the agent can do. And whoever can put text in front of the agent can try
to steer it: a Slack message from someone in the thread, a web page it reads, a ticket, a
file in your repository, the README of a dependency. Prompts ask the agent to ignore
instructions like that, and they mostly work. A prompt is still not a control.

So the control is the operating system. The installer sets up these layers, and you should
keep all of them.

1. **Its own Linux user, with no way up.** The bot runs as `victor`, which has no sudo. The
   installer refuses to continue if that user is in `sudo`, `docker`, `adm` or a similar
   group. Membership of `docker` is root by another name. The SDK itself refuses to start
   in bypass mode as root.
2. **A systemd sandbox.** The unit lets the service write only inside its own home
   directory. Every other home directory is replaced by an empty one, so your own SSH keys
   and checkouts are not there to read. The rest of the filesystem is read-only, and
   `NoNewPrivileges` blocks setuid programs.
3. **Code and config it cannot change.** The app in `/opt/open-victor` and the config in
   `/etc/victor` belong to root. The agent can read them and cannot edit them, so it cannot
   add someone to its own allow list.
4. **A GitHub token for one repository.** That token is the most the agent can do on
   GitHub. Give it Contents and Pull requests and nothing else. Without the Workflows
   permission it cannot change your CI workflows. The token can still push to any branch,
   so protect your base branch with a branch rule. The prompt tells the agent never to
   push there, and the rule is what stops it.
5. **An allow list.** Only the Slack users you list can start a job. Treat the list as a
   list of people who can run commands on this server as `victor`, because that is what it is.

What the layers do not cover:

- **The agent can read every secret in the config.** It runs as the same Linux user as the
  bot. The bot removes the Slack tokens from the agent's environment, which stops them
  leaking by accident, but a determined agent can read the config file. So scope every
  token as tightly as its service allows, and set a spend limit on the API key. A Linear
  API key acts as the person who made it. Consider a separate Linear user for the bot.
- **The network is open.** The agent can fetch any URL, and so it can send anything it can
  read to anywhere. Keep production credentials off this server. If your repository needs a
  `.env`, give the bot's copy development values only.
- **Other things on the same server.** The sandbox hides home directories. It does not hide
  services listening on localhost, or files elsewhere that every user can read. A small
  dedicated server or VM is the safest home for the bot.
- **Your repository configures the agent.** It loads `CLAUDE.md` and
  `.claude/settings.json` from your base branch, including any hooks defined there. Anyone
  who can merge to that branch can change how the agent behaves.
- **Pull requests still need a person.** The agent opens draft PRs and never merges. Review
  them as you would review a stranger's code.

If you use Docker, the container replaces layers 1 to 3. Do not mount the Docker socket
into it, do not run it privileged, and do not run it as root.

To report a security problem in open-victor, open a private security advisory on the
GitHub repository.

## Docker

Docker is optional. The image contains the bot, git and the GitHub CLI.

```bash
cp victor.config.example.json victor.config.json
```

Fill it in, then:

```bash
docker compose up -d --build
```

The clone and thread state live in the `victor-home` volume. The image does not contain
your repository's toolchain. If the agent should run your tests, build your own image
`FROM` this one and add what the repo needs. The `scratchDb` step belongs to the installer
and does not apply here. Set `SCRATCH_DATABASE_URL` yourself if you have a database for it.

## Updating and removing

To update, pull this repo and run the installer again when no job is running. It rebuilds,
replaces the app and restarts the service. It leaves your config alone.

```bash
git pull && bash deploy/install.sh
```

To remove it:

```bash
sudo systemctl disable --now victor && sudo rm -rf /etc/systemd/system/victor.service /opt/open-victor /etc/victor
```

Then delete the `victor` user with `sudo userdel -r victor`, which also deletes its clone
of your repository.

The installer takes `VICTOR_USER`, `APP_DIR`, `CONF_DIR` and `SERVICE` as environment
variables if you want different names or a second bot on the same server.

## Development

```bash
bun install && bun test && bunx tsc --noEmit
```

The bot is built with Bun and runs under Node, because Slack's Socket Mode client needs a
WebSocket ping that Bun's `undici` lacks.

## Licence

[MIT](LICENSE).
