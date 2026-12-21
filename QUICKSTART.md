# Quick start

From nothing to a bot answering in your Slack. Allow about 20 minutes, most of it creating
tokens.

This guide uses the installer, which sets the bot up as a systemd service. If you would
rather use Docker, see [Docker](README.md#docker) in the README.

## Before you start

You need:

- A Linux server with systemd where you can `sudo`. It needs no public address, because
  the bot connects out to Slack.
- A repository on GitHub for the bot to work on.
- Permission to add an app to your Slack workspace.
- An Anthropic account with API access.

Install these on the server system-wide. That means under `/usr` or `/opt`, not inside a
home directory, because the service cannot see home directories.

| Tool | Check it |
| --- | --- |
| Node 20 or newer | `node --version` |
| [Bun](https://bun.sh) | `bun --version` |
| git | `git --version` |
| [GitHub CLI](https://cli.github.com) | `gh --version` |
| rsync | `rsync --version` |

You will collect four secrets and one id on the way. Keep a note open for them.

| What | Looks like | Step |
| --- | --- | --- |
| Slack bot token | `xoxb-...` | 1 |
| Slack app token | `xapp-...` | 1 |
| Anthropic API key | `sk-ant-...` | 2 |
| GitHub token | `github_pat_...` | 2 |
| Your Slack member ID | `U0123ABCDEF` | 4 |

## 1. Create the Slack app

1. Open [api.slack.com/apps](https://api.slack.com/apps) and choose **Create New App**,
   then **From a manifest**.
2. Pick your workspace and paste the contents of [`slack-manifest.yaml`](slack-manifest.yaml).
   To call the bot something other than Victor, change the two names in the manifest first.
3. Choose **Install to Workspace** and approve it.
4. Under **OAuth & Permissions**, copy the **Bot User OAuth Token**. It starts `xoxb-`.
5. Under **Basic Information**, find **App-Level Tokens** and generate one with the
   `connections:write` scope. It starts `xapp-`.

## 2. Create the other two keys

**Anthropic API key.** Create one in the [Claude Console](https://console.anthropic.com)
and give it a spend limit. A long agent run can use a lot of tokens, and the limit is your
ceiling.

**GitHub token.** Create a
[fine-grained token](https://github.com/settings/personal-access-tokens) that covers only
the repository the bot works on:

- Contents: read and write
- Pull requests: read and write
- Workflows: leave off

The agent can read every secret the bot holds, so keep each one as narrow as this.
[Security](README.md#security) in the README explains why.

## 3. Install

On the server, as an admin user who can `sudo`. Do not run it as root.

```bash
git clone https://github.com/ghardieno8/open-victor.git
```

```bash
cd open-victor && bash deploy/install.sh
```

The installer builds the app, creates an unprivileged `victor` user, puts the app in
`/opt/open-victor` owned by root, and writes the config and a sandboxed systemd unit. On a
first run it finishes with:

```
Not started yet. Still to fill in: repoUrl, allowedSlackUsers, secrets.slackBotToken, ...
```

That is expected. The next step fills them in.

## 4. Fill in the config

Find your Slack member ID first. In Slack, open your profile, click the three dots, and
choose **Copy member ID**.

```bash
sudoedit /etc/victor/victor.config.json
```

Set these and leave the rest at its default for now:

```json
{
  "repoUrl": "https://github.com/your-org/your-repo.git",
  "baseBranch": "main",
  "allowedSlackUsers": ["U0123ABCDEF"],
  "secrets": {
    "slackBotToken": "xoxb-...",
    "slackAppToken": "xapp-...",
    "anthropicApiKey": "sk-ant-...",
    "githubToken": "github_pat_..."
  }
}
```

Only the people in `allowedSlackUsers` can start work. Add a member ID for each person.

Start the bot and watch its log:

```bash
sudo systemctl restart victor && sudo journalctl -u victor -f
```

The first start clones your repository, which can take a minute. It is ready when you see:

```
victor: connected as victor (U0...), taking requests from U0123ABCDEF
```

## 5. Try it

In Slack, invite the bot to a channel:

```
/invite @victor
```

Then try these in order. Each one tests a little more.

1. **A question.** It should react 👀, show its progress in one message, and answer in the
   thread. It makes no branch.

   ```
   @victor where do we validate upload sizes?
   ```

2. **A small change.** It should work on its own branch and reply with a link to a draft
   pull request. It never merges.

   ```
   @victor fix the typo in the README title
   ```

3. **A follow-up.** Reply in the same thread. It should carry on in the same branch and
   update the same pull request.

   ```
   @victor also add a line to the changelog
   ```

4. **A direct message.** Message the bot directly and paste a link to any thread. It reads
   that thread for context and answers in the DM.

## Make it yours

These are optional. Change the config, then restart with `sudo systemctl restart victor`.

| Setting | What it does |
| --- | --- |
| `worktreeSetup` | A command that runs in each new worktree, for example `npm ci`. Set it if your tests need dependencies installed. |
| `mainSetup` | The same for the main clone, run again whenever the base branch moves. |
| `instructions` | Extra guidance for the agent, such as how to run your tests or which checks must pass before a pull request. |
| `linearTeam` and `secrets.linearApiKey` | Every pull request gets a Linear ticket, and the branch is named after it. |
| `scratchDb` | A throwaway Postgres database for the agent's test runs. Needs the installer run again. |
| `model`, `maxTurns`, `timeoutMinutes` | Which model runs, and the limits on one job. |

The agent also reads your repository's own `CLAUDE.md` and `.claude/settings.json`, so
guidance you already keep there applies here too.

The full list is under [Configuration](README.md#configuration) in the README.

## If something goes wrong

Start with the log. Most problems say what they are there.

```bash
sudo journalctl -u victor -n 50
```

| What you see | What to do |
| --- | --- |
| The installer says `node is at ..., inside a home directory` | Node came from nvm or similar. Install it system-wide, for example from NodeSource, and run the installer again. |
| The installer says a tool `is not installed` | Install it system-wide and run the installer again. |
| The log shows `configuration is incomplete:` and a list | Each line names a setting that is missing or malformed. Fix them in `/etc/victor/victor.config.json` and restart. |
| The service starts but never logs `connected as` | Check the two Slack tokens. `slackBotToken` starts `xoxb-` and `slackAppToken` starts `xapp-`. They are easy to swap. |
| The first start fails while cloning | The GitHub token cannot read the repository. Check that it covers that repository and has Contents access. |
| The bot does not react to a mention | Invite it to the channel with `/invite @victor`. In a private channel it must be a member. |
| "Sorry, I only take requests from the people on my allow list." | Add your member ID to `allowedSlackUsers` and restart. |
| "Queued behind 1 job." | Normal. It runs one job at a time and will get to yours. |
| "I couldn't start this: ..." | The message carries the error. It is most often a failed fetch from GitHub or a `mainSetup` command that exits non-zero. |
| It answers questions but cannot open a pull request | The GitHub token needs Pull requests read and write. |

## Updating

Pull and run the installer again when no job is running. It rebuilds, replaces the app and
restarts the service. It leaves your config alone.

```bash
git pull && bash deploy/install.sh
```

## Where next

- [Security](README.md#security): what the sandbox does, and what the agent can still reach.
- [Authentication](README.md#authentication): why an API key is the default.
- [How it works](README.md#how-it-works): clones, worktrees and sessions.
