// Slack entry point: a Socket Mode Bolt app. A mention (or a DM) from an
// allowed user becomes an agent job (a worktree only if it changes code); the
// result comes back in the same thread. Follow-ups in that thread resume the
// same session.

import { App, LogLevel } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";
import { branchName, buildBrief, chunk, parsePermalink, stripBotMention, toMrkdwn, type ThreadMessage } from "./brief";
import { agentEnv, configPath, loadConfig, type Config } from "./config";
import { runAgent } from "./runner";
import { StateStore } from "./state";
import { currentBranch, ensureClone, refreshMain, removeWorktree, worktreePathFor, type Workspace } from "./workspace";

let config: Config;
try {
  config = loadConfig();
} catch (err) {
  console.error(`victor: ${(err as Error).message}\n(config file: ${configPath()})`);
  process.exit(1);
}
const log = config.botName.toLowerCase();
const allowed = new Set(config.allowedUsers);
const workspace: Workspace = {
  repoUrl: config.repoUrl,
  repoDir: config.repoDir,
  worktreesDir: config.worktreesDir,
  baseBranch: config.baseBranch,
  mainSetup: config.mainSetup,
  env: agentEnv(config),
};
const state = new StateStore(config.stateFile);
const app = new App({
  token: config.slackBotToken,
  appToken: config.slackAppToken,
  socketMode: true,
  logLevel: LogLevel.INFO,
});

let botUserId = "";
const names = new Map<string, string>();

interface Request {
  /** Where the reply goes. */
  channel: string;
  threadTs: string;
  messageTs: string;
  /** The allowed user who asked. */
  user: string;
  text: string;
  /** Where the context comes from: the same thread, or one a DM linked to. */
  contextChannel: string;
  contextTs: string;
}

// ---------------------------------------------------------------- queue

let queue: Promise<void> = Promise.resolve();
let pending = 0;

function enqueue(job: () => Promise<void>): number {
  const ahead = pending;
  pending += 1;
  queue = queue.then(job).catch((err) => console.error(`${log}: job crashed`, err)).finally(() => {
    pending -= 1;
  });
  return ahead;
}

// ---------------------------------------------------------------- slack helpers

async function resolveNames(client: WebClient, ids: Iterable<string>): Promise<void> {
  for (const id of ids) {
    if (names.has(id)) continue;
    try {
      const res = await client.users.info({ user: id });
      names.set(id, res.user?.profile?.display_name || res.user?.real_name || res.user?.name || id);
    } catch {
      names.set(id, id);
    }
  }
}

async function readThread(client: WebClient, channel: string, ts: string): Promise<ThreadMessage[]> {
  const out: ThreadMessage[] = [];
  let cursor: string | undefined;
  do {
    const res = await client.conversations.replies({ channel, ts, limit: 200, cursor });
    for (const m of res.messages ?? []) {
      out.push({ ts: m.ts ?? "0", user: m.user, botId: m.bot_id, text: m.text ?? "" });
    }
    cursor = res.response_metadata?.next_cursor || undefined;
  } while (cursor && out.length < 1000);
  return out;
}

async function react(client: WebClient, channel: string, ts: string, name: string, add = true): Promise<void> {
  try {
    if (add) await client.reactions.add({ channel, timestamp: ts, name });
    else await client.reactions.remove({ channel, timestamp: ts, name });
  } catch {
    // already_reacted / no_reaction are harmless
  }
}

/** Posts markdown as a Slack markdown block (Slack renders standard markdown there). */
async function postMarkdown(client: WebClient, channel: string, threadTs: string, text: string): Promise<void> {
  const body = text.length > 11_500 ? `${text.slice(0, 11_500)}\n\n…(cut, full text in the PR)` : text;
  // A reply that tags someone goes out as mrkdwn sections, where <@ID> is a
  // real, notifying mention. Everything else keeps the richer markdown block.
  const blocks = /<@[A-Z0-9]+>/.test(body)
    ? chunk(toMrkdwn(body)).map((piece) => ({ type: "section", text: { type: "mrkdwn", text: piece } }))
    : [{ type: "markdown", text: body }];
  await client.chat.postMessage({ channel, thread_ts: threadTs, text: body.slice(0, 3_000), blocks: blocks as never });
}

// ---------------------------------------------------------------- the job

async function handle(client: WebClient, req: Request): Promise<void> {
  const progress: string[] = [];
  let progressTs: string | undefined;
  let lastUpdate = 0;
  let header = "";

  const render = () => [header, ...progress.slice(-6).map((s) => `• ${s}`)].join("\n");
  const update = async (force = false) => {
    if (!progressTs || (!force && Date.now() - lastUpdate < 10_000)) return;
    lastUpdate = Date.now();
    await client.chat.update({ channel: req.channel, ts: progressTs, text: render() }).catch(() => {});
  };

  try {
    const thread = await readThread(client, req.contextChannel, req.contextTs);
    await resolveNames(client, [req.user, ...thread.flatMap((m) => [m.user ?? "", ...[...m.text.matchAll(/<@([A-Z0-9]+)>/g)].map((x) => x[1]!)])].filter(Boolean));
    const newestTs = thread.reduce((max, m) => (Number(m.ts) > Number(max) ? m.ts : max), req.messageTs);

    const existing = state.get(req.channel, req.threadTs);
    const resuming = Boolean(existing?.sessionId);
    // No worktree yet: the agent creates this one with `start-work` only if the
    // request needs code changed. A question runs in the clean main clone.
    const worktree = worktreePathFor(config.worktreesDir, req.channel, req.threadTs);
    const defaultBranch = existing?.branch ?? branchName([req.text, ...thread.map((m) => m.text)], new Date(), config.linearTeam ? [config.linearTeam] : []);
    await refreshMain(workspace);
    const branchBefore = await currentBranch(worktree);
    header = resuming ? (branchBefore ? `Picking this up again in \`${branchBefore}\`.` : "Picking this up again.") : "Looking into it.";
    const posted = await client.chat.postMessage({ channel: req.channel, thread_ts: req.threadTs, text: header });
    progressTs = posted.ts;

    const prompt = buildBrief({
      request: req.text,
      thread,
      requesterId: req.user,
      names,
      botUserId,
      sinceTs: resuming ? existing?.lastSeenTs : undefined,
    });

    const outcome = await runAgent(config, {
      prompt,
      repoDir: config.repoDir,
      worktree,
      defaultBranch,
      resumeSessionId: resuming ? existing?.sessionId : undefined,
      onProgress: (step) => {
        if (progress[progress.length - 1] !== step) progress.push(step);
        void update();
      },
    });

    // Undefined when the agent only answered; otherwise the branch it chose.
    const branch = await currentBranch(worktree).catch(() => undefined);
    state.put({
      channel: req.channel,
      threadTs: req.threadTs,
      sessionId: outcome.sessionId,
      branch: branch ?? defaultBranch,
      lastSeenTs: newestTs,
      lastActivity: Date.now(),
    });

    header = `${outcome.ok ? "Done" : "Stopped"} after ${outcome.minutes} min, ${outcome.turns} turns${branch ? `, in \`${branch}\`` : ", no code changed"}.`;
    await update(true);
    await postMarkdown(client, req.channel, req.threadTs, outcome.text);
    await react(client, req.channel, req.messageTs, "eyes", false);
    await react(client, req.channel, req.messageTs, outcome.ok ? "white_check_mark" : "warning");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${log}: job failed`, err);
    await client.chat.postMessage({ channel: req.channel, thread_ts: req.threadTs, text: `I couldn't start this: ${msg.slice(0, 1500)}` });
    await react(client, req.channel, req.messageTs, "eyes", false);
    await react(client, req.channel, req.messageTs, "x");
  }
}

async function accept(client: WebClient, req: Request): Promise<void> {
  await react(client, req.channel, req.messageTs, "eyes");
  const ahead = enqueue(() => handle(client, req));
  if (ahead > 0) {
    await client.chat.postMessage({ channel: req.channel, thread_ts: req.threadTs, text: `Queued behind ${ahead} job${ahead === 1 ? "" : "s"}.` });
  }
}

// ---------------------------------------------------------------- events

app.event("app_mention", async ({ event, client }) => {
  if (!event.user || event.bot_id) return;
  const threadTs = event.thread_ts ?? event.ts;
  if (!allowed.has(event.user)) {
    await client.chat.postMessage({ channel: event.channel, thread_ts: threadTs, text: "Sorry, I only take requests from the people on my allow list." });
    return;
  }
  await accept(client, {
    channel: event.channel,
    threadTs,
    messageTs: event.ts,
    user: event.user,
    text: stripBotMention(event.text, botUserId),
    contextChannel: event.channel,
    contextTs: threadTs,
  });
});

// DMs: every message from an allowed user is a request. A Slack link in it
// points the agent at that thread for context; the reply stays in the DM.
app.message(async ({ message, client }) => {
  if (message.channel_type !== "im" || message.subtype !== undefined) return;
  if (!("user" in message) || !message.user || !allowed.has(message.user)) return;
  const text = message.text ?? "";
  const threadTs = message.thread_ts ?? message.ts;
  const linked = parsePermalink(text);
  await accept(client, {
    channel: message.channel,
    threadTs,
    messageTs: message.ts,
    user: message.user,
    text,
    contextChannel: linked?.channel ?? message.channel,
    contextTs: linked?.ts ?? threadTs,
  });
});

// ---------------------------------------------------------------- housekeeping

async function prune(): Promise<void> {
  const cutoff = Date.now() - config.worktreeTtlMs;
  for (const t of state.all()) {
    if (t.lastActivity >= cutoff) continue;
    try {
      await removeWorktree(config.repoDir, worktreePathFor(config.worktreesDir, t.channel, t.threadTs));
    } catch (err) {
      console.error(`${log}: prune failed`, t.channel, t.threadTs, err);
    }
    state.delete(t.channel, t.threadTs);
  }
}

if (config.auth.kind === "oauth-token") {
  console.warn(
    `${log}: using CLAUDE_CODE_OAUTH_TOKEN, a subscription login. That is for your own personal use only` +
      (allowed.size > 1 ? `, and ${allowed.size} people are on the allow list` : "") +
      ". Use an Anthropic API key for a bot other people use.",
  );
}
// Clone before taking requests, so a bad repo URL or token shows up in the log at start.
await ensureClone(workspace);
await app.start();
const auth = await app.client.auth.test();
botUserId = auth.user_id ?? "";
console.info(`${log}: connected as ${auth.user} (${botUserId}), taking requests from ${[...allowed].join(", ")}`);
await prune();
setInterval(() => void prune(), 6 * 3_600_000);
