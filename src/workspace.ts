// The main clone (repoDir) is where every job runs: on the base branch,
// read-only by rule, reset before each job. A thread gets its own worktree only
// when its agent runs `start-work` (bin/start-work) because it is about to
// change code.

import { execFile } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** What the workspace needs from the config. */
export interface Workspace {
  repoUrl: string;
  repoDir: string;
  worktreesDir: string;
  baseBranch: string;
  mainSetup?: string;
  /** Environment for git and the setup hook: credentials, identity, PATH. */
  env: Record<string, string>;
}

const HOOK_TIMEOUT_MS = 30 * 60_000;

async function run(cmd: string[], cwd: string, env?: Record<string, string>, timeout?: number): Promise<string> {
  const [file, ...args] = cmd;
  try {
    const { stdout } = await execFileAsync(file!, args, { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024 });
    return stdout.trim();
  } catch (err) {
    const e = err as { code?: number; stderr?: string; stdout?: string; message: string };
    throw new Error(`${cmd.join(" ")} failed (${e.code ?? "?"}): ${(e.stderr || e.stdout || e.message).trim().slice(-2_000)}`);
  }
}

/**
 * Clones the repo on first start. Worktrees live inside the clone, so their
 * directory goes into .git/info/exclude: `git status` stays clean and
 * `git clean` leaves them alone whatever the repo's own .gitignore says.
 */
export async function ensureClone(ws: Workspace): Promise<void> {
  if (!existsSync(join(ws.repoDir, ".git"))) {
    mkdirSync(dirname(ws.repoDir), { recursive: true });
    await run(["git", "clone", "--quiet", "--branch", ws.baseBranch, ws.repoUrl, ws.repoDir], dirname(ws.repoDir), ws.env);
  }
  const inside = relative(ws.repoDir, ws.worktreesDir);
  if (inside && !inside.startsWith("..")) {
    const exclude = join(ws.repoDir, ".git", "info", "exclude");
    const line = `/${inside}/`;
    const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
    if (!current.split("\n").includes(line)) {
      mkdirSync(dirname(exclude), { recursive: true });
      appendFileSync(exclude, `${current && !current.endsWith("\n") ? "\n" : ""}${line}\n`);
    }
  }
}

/**
 * Puts the main clone exactly on the base branch, throwing away anything a job
 * left in it. Ignored files stay (`git clean` without -x), so installed
 * dependencies and a local .env survive. When the branch has moved since the
 * setup hook last succeeded, the hook runs again.
 */
export async function refreshMain(ws: Workspace): Promise<void> {
  await ensureClone(ws);
  await run(["git", "fetch", "--quiet", "origin", ws.baseBranch], ws.repoDir, ws.env);
  await run(["git", "checkout", "--quiet", "--force", "-B", ws.baseBranch, `origin/${ws.baseBranch}`], ws.repoDir, ws.env);
  await run(["git", "clean", "-fdq"], ws.repoDir, ws.env);
  if (!ws.mainSetup) return;
  const head = await run(["git", "rev-parse", "HEAD"], ws.repoDir, ws.env);
  const stamp = join(ws.repoDir, ".git", "victor-main-setup");
  const done = existsSync(stamp) ? readFileSync(stamp, "utf8").trim() : "";
  if (done === head) return;
  await run(["bash", "-c", ws.mainSetup], ws.repoDir, { ...ws.env, AGENT_REPO: ws.repoDir }, HOOK_TIMEOUT_MS);
  writeFileSync(stamp, `${head}\n`);
}

/** Where a thread's worktree goes if its agent runs `start-work`. One per thread. */
export function worktreePathFor(worktreesDir: string, channel: string, threadTs: string): string {
  return join(worktreesDir, `slack-${channel}-${threadTs.replace(".", "-")}`);
}

export async function removeWorktree(repoDir: string, dir: string): Promise<void> {
  if (existsSync(dir)) await run(["git", "worktree", "remove", "--force", dir], repoDir);
  await run(["git", "worktree", "prune"], repoDir);
}

/** The branch a thread's worktree is on now, or undefined when it has none (a question). */
export async function currentBranch(dir: string): Promise<string | undefined> {
  if (!existsSync(dir)) return undefined;
  return run(["git", "rev-parse", "--abbrev-ref", "HEAD"], dir);
}
