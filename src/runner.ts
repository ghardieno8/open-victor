// One agent run through the Claude Agent SDK, reporting progress as it goes.

import { query, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { userInfo } from "node:os";
import { resolve, sep } from "node:path";
import { agentEnv, type Config } from "./config";

export interface RunInput {
  prompt: string;
  /** The main clone: where the agent starts, every turn, so a resumed session finds itself. */
  repoDir: string;
  /** This thread's worktree path, created only if the agent runs `start-work`. */
  worktree: string;
  /** The branch `start-work` uses when the agent does not name one. */
  defaultBranch: string;
  resumeSessionId?: string;
  onProgress: (step: string) => void;
}

export interface RunOutcome {
  sessionId?: string;
  ok: boolean;
  text: string;
  turns: number;
  minutes: number;
}

interface Places {
  repoDir: string;
  worktree: string;
}

/** The system prompt section that tells the agent how this deployment works. Pure, so it is tested. */
export function systemAppend(config: Config, { repoDir, worktree }: Places, user: string = userInfo().username): string {
  const base = config.baseBranch;
  const linear = Boolean(config.linearApiKey);
  const database = config.scratchDatabaseUrl
    ? "SCRATCH_DATABASE_URL is a scratch database on this server, yours to use and reset. Never connect to any other database or to production services, and never deploy."
    : "Never connect to a production database or service, and never deploy.";
  const newTicket = config.linearTeam
    ? `create one in ${config.linearTeam} (\`--team ${config.linearTeam}\`) unless the request names another team`
    : "create one in the team the request names, or the team that fits best from \`linear teams\` (say which you chose)";

  const sections = [
    `## Running unattended from Slack
You are ${config.botName}. You were started from a Slack message on a server, as the unprivileged \`${user}\` user. Nobody can answer questions while you run: make reasonable choices, note them, and keep going.
- You start in ${repoDir}, a clone of the repo on the latest origin/${base}. Follow CLAUDE.md and the AGENTS.md of each area you touch, when the repo has them.
- ${database}
- If you are blocked or need a decision only the requester can make, stop and say exactly what you need.`,

    `## Questions versus changes
Many requests are questions: explain something, find where it lives, check a claim${linear ? ", read a ticket" : ""}. Answer those from ${repoDir} and change nothing. Do not run \`start-work\` for them.
Only when the request needs code or docs changed:
1. ${linear ? "If the change needs a ticket (it does whenever it ends in a PR), find or create it first (below), so the branch can carry its name." : "Pick a short branch name, or let \`start-work\` choose one."}
2. Run \`start-work${linear ? " <ticket-branch-name>" : " [branch]"}\` (or plain \`start-work\`). It creates this thread's worktree at ${worktree} from origin/${base} and prints the path. Then \`cd ${worktree}\` and do all the work there. Running it again in a later turn of this thread is safe: it prints the same path.
3. Files in ${repoDir} outside that worktree cannot be edited: an edit there is refused. The clone is reset to origin/${base} before every job, so anything left in it is lost.
- Never push to ${base}, never merge, never force-push, never touch another branch.
- Before opening a PR, run the tests for what you touched and the checks the repo documents (typecheck, lint). Say in your final message what you ran.`,

    `## The web
You have WebSearch and WebFetch. Use them to read public documentation, changelogs and API references whenever the work depends on them. Never say you cannot read a public page without having tried.`,
  ];

  if (linear) {
    sections.push(`## Linear
The \`linear\` command is on your PATH and can read every team its API key can. \`linear teams\` lists them.
- \`linear search <text> [--team KEY]\`, \`linear list --team KEY [--mine] [--state "In Progress"] [--limit N]\`, \`linear get ENG-12\`, \`linear create --team KEY --title "..." --body-file <file>\`, \`linear comment ENG-12 "..."\`. New issues are assigned to the owner of the API key.
- Answer questions about any team's tickets. Search without \`--team\` first when the request does not say which team.
- A PR needs a ticket: the one the request or thread names; otherwise an existing match; otherwise ${newTicket}. Write the description for people: what and why, short sentences.
- Use the ticket's branch name for \`start-work\` and put its id in the PR title. When the PR is open, \`linear comment\` the PR link on the ticket.
- Do not change a ticket's status, assignee or labels unless asked.`);
  }

  sections.push(`## Finishing
When the work is done and checked, commit it, push the branch and open a draft pull request against ${base} with \`gh pr create --draft\`.
Your final message is posted to Slack as it is. To tag someone, write their tag from the People list in the brief (\`<@U…>\`); a plain @name is just text and notifies no one. Tag people only when the request asks you to, or when they must act. Keep it short. For a question, the answer. For a change: what changed, how you checked it, the ${linear ? "ticket and PR links" : "PR link"}, and anything the requester has to do.`);

  if (config.instructions) sections.push(`## From the operator of this bot\n${config.instructions}`);
  return `\n${sections.join("\n\n")}`;
}

const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/**
 * Whether an edit tool may write to this path: anywhere outside the main clone
 * (scratch files), or inside this thread's worktree. The rest of the clone is
 * off limits, because it must stay a clean copy of origin/main.
 */
export function editAllowed(path: string, { repoDir, worktree }: Places): boolean {
  const target = resolve(path);
  const inside = (dir: string) => target === dir || target.startsWith(`${dir}${sep}`);
  return !inside(resolve(repoDir)) || inside(resolve(worktree));
}

/**
 * A short, readable line for the Slack progress message, or null for calls not
 * worth showing. Bash calls carry Claude Code's own one-line `description`.
 */
export function describeToolUse(name: string, input: Record<string, unknown>): string | null {
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string).trim() : "");
  const clip = (s: string, n = 70) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
  const file = () => str("file_path").split("/").pop() || "a file";
  const sentence = (s: string) => clip(s.charAt(0).toUpperCase() + s.slice(1));
  switch (name) {
    case "Bash": {
      const description = str("description");
      if (description) return sentence(description);
      const first = str("command").split("\n")[0] ?? "";
      return first ? `Running \`${clip(first, 50)}\`` : null;
    }
    case "Edit":
    case "MultiEdit":
    case "Write":
      return `Editing ${file()}`;
    case "Read":
      return `Reading ${file()}`;
    case "Grep":
    case "Glob":
      return "Searching the code";
    case "WebSearch":
      return `Searching the web: ${clip(str("query"), 50)}`;
    case "WebFetch": {
      const url = str("url");
      try {
        return `Reading ${new URL(url).hostname}`;
      } catch {
        return "Reading a web page";
      }
    }
    case "Agent":
    case "Task":
      return sentence(`Subagent: ${str("description") || "working"}`);
    case "TodoWrite":
    case "ToolSearch":
    case "Skill":
      return null;
    default:
      return null;
  }
}

export async function runAgent(config: Config, input: RunInput): Promise<RunOutcome> {
  const started = Date.now();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), config.jobTimeoutMs);
  let sessionId = input.resumeSessionId;
  let lastText = "";

  try {
    const stream = query({
      prompt: input.prompt,
      options: {
        cwd: input.repoDir,
        resume: input.resumeSessionId,
        model: config.model,
        maxTurns: config.maxTurns,
        abortController: abort,
        // Load CLAUDE.md and .claude/settings.json from the repo, and nothing
        // from the user's home directory.
        settingSources: ["project"],
        systemPrompt: { type: "preset", preset: "claude_code", append: systemAppend(config, input) },
        // Unattended: no one can approve prompts. Isolation comes from the
        // unprivileged Linux user and the systemd sandbox (or the container),
        // not from prompts. See the README's security section.
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        env: {
          ...agentEnv(config),
          AGENT_REPO: input.repoDir,
          AGENT_WORKTREE: input.worktree,
          AGENT_BRANCH: input.defaultBranch,
          AGENT_BASE_BRANCH: config.baseBranch,
          ...(config.worktreeSetup ? { AGENT_WORKTREE_SETUP: config.worktreeSetup } : {}),
        },
        // Hooks run even under bypassPermissions: this is what keeps the main
        // clone clean while questions and changes share it as the start point.
        hooks: {
          PreToolUse: [
            {
              hooks: [
                async (hook) => {
                  if (hook.hook_event_name !== "PreToolUse" || !EDIT_TOOLS.has(hook.tool_name)) return {};
                  const raw = (hook.tool_input ?? {}) as Record<string, unknown>;
                  const path = typeof raw.file_path === "string" ? raw.file_path : typeof raw.notebook_path === "string" ? raw.notebook_path : "";
                  if (!path || editAllowed(path, input)) return {};
                  return {
                    hookSpecificOutput: {
                      hookEventName: "PreToolUse",
                      permissionDecision: "deny",
                      permissionDecisionReason: `The main clone is read-only. To change code, run \`start-work\`, then edit inside ${input.worktree}.`,
                    },
                  };
                },
              ],
            },
          ],
        },
        stderr: (data) => process.stderr.write(data),
      },
    });

    for await (const message of stream as AsyncIterable<SDKMessage>) {
      if ("session_id" in message && typeof message.session_id === "string") sessionId = message.session_id;
      if (message.type === "assistant" && message.parent_tool_use_id === null) {
        for (const block of message.message.content) {
          if (block.type === "tool_use") {
            const step = describeToolUse(block.name, (block.input ?? {}) as Record<string, unknown>);
            if (step) input.onProgress(step);
          } else if (block.type === "text" && block.text.trim()) {
            lastText = block.text;
          }
        }
      }
      if (message.type === "result") {
        const minutes = Math.round((Date.now() - started) / 60_000);
        if (message.subtype === "success") {
          return { sessionId, ok: !message.is_error, text: message.result || lastText, turns: message.num_turns, minutes };
        }
        const why = message.subtype === "error_max_turns" ? `hit the ${config.maxTurns}-turn limit` : message.errors.join("; ") || message.subtype;
        return { sessionId, ok: false, text: `Stopped: ${why}.\n\n${lastText}`.trim(), turns: message.num_turns, minutes };
      }
    }
    return { sessionId, ok: false, text: lastText || "The agent ended without a result.", turns: 0, minutes: Math.round((Date.now() - started) / 60_000) };
  } catch (err) {
    const minutes = Math.round((Date.now() - started) / 60_000);
    const text = abort.signal.aborted
      ? `Stopped after ${minutes} min (time limit). Reply in this thread to continue.\n\n${lastText}`
      : `The agent failed: ${err instanceof Error ? err.message : String(err)}`;
    return { sessionId, ok: false, text: text.trim(), turns: 0, minutes };
  } finally {
    clearTimeout(timer);
  }
}
