// Configuration: one JSON file (victor.config.json), with environment variables
// on top. Every setting can come from either, so a Docker deployment can use the
// environment alone. The environment wins when both are set.

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface Config {
  /** The name the bot uses for itself in replies, logs and git commits. */
  botName: string;
  slackBotToken: string;
  slackAppToken: string;
  /** Slack user ids whose messages start or steer work. */
  allowedUsers: string[];
  /** Clone URL of the repository the agent works on. */
  repoUrl: string;
  /** The branch work starts from and pull requests target. */
  baseBranch: string;
  /** Main checkout of the repo. Kept on the base branch; never edited directly. */
  repoDir: string;
  /** Where threads' worktrees go: inside the clone, so the agent's `cd` into one sticks. */
  worktreesDir: string;
  /** JSON file mapping Slack threads to agent sessions. */
  stateFile: string;
  /** Which Claude credential the agent uses. */
  auth: { kind: "api-key" | "oauth-token"; value: string };
  githubToken: string | undefined;
  linearApiKey: string | undefined;
  /** Linear team key for new tickets when the request names no team. */
  linearTeam: string | undefined;
  /** Connection URL of a scratch database the agent may use, if there is one. */
  scratchDatabaseUrl: string | undefined;
  /** Shell command run in the main clone after cloning and whenever the base branch moves. */
  mainSetup: string | undefined;
  /** Shell command run in each new worktree. */
  worktreeSetup: string | undefined;
  /** Extra text appended to the agent's system prompt. */
  instructions: string | undefined;
  gitName: string;
  gitEmail: string;
  model: string | undefined;
  maxTurns: number;
  jobTimeoutMs: number;
  /** Worktrees idle longer than this are removed. */
  worktreeTtlMs: number;
}

type Env = Record<string, string | undefined>;
type FileConfig = Record<string, unknown>;

/** Reads the config file. A missing file is fine: the environment may hold everything. */
export function readConfigFile(path: string): FileConfig {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`cannot read ${path}: ${(err as Error).message}`);
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("the top level must be an object");
    return parsed as FileConfig;
  } catch (err) {
    throw new Error(`${path} is not valid JSON: ${(err as Error).message}`);
  }
}

/**
 * Turns the config file and the environment into a Config. Pure, so the rules
 * are unit-tested. Reports every problem at once, not only the first.
 */
export function resolveConfig(file: FileConfig, env: Env, home: string = homedir()): Config {
  const problems: string[] = [];
  const secrets = (typeof file.secrets === "object" && file.secrets !== null ? file.secrets : {}) as FileConfig;

  const text = (envName: string, from: FileConfig, key: string): string | undefined => {
    const fromEnv = env[envName]?.trim();
    if (fromEnv) return fromEnv;
    const value = from[key];
    if (value === undefined || value === null || value === "") return undefined;
    if (typeof value !== "string") {
      problems.push(`${key} must be a string`);
      return undefined;
    }
    return value.trim() || undefined;
  };
  const need = (envName: string, from: FileConfig, key: string): string => {
    const value = text(envName, from, key);
    if (!value) problems.push(`${from === secrets ? "secrets." : ""}${key} (or ${envName}) is not set`);
    return value ?? "";
  };
  const int = (envName: string, key: string, fallback: number): number => {
    const raw = env[envName]?.trim() || file[key];
    if (raw === undefined || raw === null || raw === "") return fallback;
    const n = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isInteger(n) || n <= 0) {
      problems.push(`${key} (or ${envName}) must be a positive whole number`);
      return fallback;
    }
    return n;
  };

  const botName = text("BOT_NAME", file, "botName") ?? "Victor";

  const usersRaw = env.ALLOWED_SLACK_USERS?.trim() ? env.ALLOWED_SLACK_USERS.split(",") : file.allowedSlackUsers;
  const allowedUsers = Array.isArray(usersRaw) ? usersRaw.map((u) => String(u).trim()).filter(Boolean) : [];
  if (usersRaw !== undefined && !Array.isArray(usersRaw)) problems.push("allowedSlackUsers must be a list of Slack user ids");
  if (allowedUsers.length === 0) problems.push("allowedSlackUsers (or ALLOWED_SLACK_USERS) needs at least one Slack user id");
  for (const id of allowedUsers) {
    if (!/^[UW][A-Z0-9]{5,}$/.test(id)) problems.push(`"${id}" is not a Slack user id (they look like U0123ABCDEF: Slack profile -> ⋮ -> Copy member ID)`);
  }

  const apiKey = text("ANTHROPIC_API_KEY", secrets, "anthropicApiKey");
  const oauthToken = text("CLAUDE_CODE_OAUTH_TOKEN", secrets, "claudeCodeOauthToken");
  if (!apiKey && !oauthToken) problems.push("secrets.anthropicApiKey (or ANTHROPIC_API_KEY) is not set");

  const repoDir = text("REPO_DIR", file, "repoDir") ?? `${home}/repo`;
  const slug = botName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "victor";

  const config: Config = {
    botName,
    slackBotToken: need("SLACK_BOT_TOKEN", secrets, "slackBotToken"),
    slackAppToken: need("SLACK_APP_TOKEN", secrets, "slackAppToken"),
    allowedUsers,
    repoUrl: need("REPO_URL", file, "repoUrl"),
    baseBranch: text("BASE_BRANCH", file, "baseBranch") ?? "main",
    repoDir,
    worktreesDir: text("WORKTREES_DIR", file, "worktreesDir") ?? `${repoDir}/.claude/worktrees`,
    stateFile: text("STATE_FILE", file, "stateFile") ?? `${home}/.local/state/victor/threads.json`,
    // An API key wins when both are set, so a stray token never changes who pays.
    auth: apiKey ? { kind: "api-key", value: apiKey } : { kind: "oauth-token", value: oauthToken ?? "" },
    githubToken: text("GH_TOKEN", secrets, "githubToken"),
    linearApiKey: text("LINEAR_API_KEY", secrets, "linearApiKey"),
    linearTeam: text("LINEAR_TEAM", file, "linearTeam")?.toUpperCase(),
    scratchDatabaseUrl: text("SCRATCH_DATABASE_URL", secrets, "scratchDatabaseUrl"),
    mainSetup: text("MAIN_SETUP", file, "mainSetup"),
    worktreeSetup: text("WORKTREE_SETUP", file, "worktreeSetup"),
    instructions: text("AGENT_INSTRUCTIONS", file, "instructions"),
    gitName: text("GIT_NAME", file, "gitName") ?? botName,
    gitEmail: text("GIT_EMAIL", file, "gitEmail") ?? `${slug}@localhost`,
    model: text("AGENT_MODEL", file, "model"),
    maxTurns: int("AGENT_MAX_TURNS", "maxTurns", 300),
    jobTimeoutMs: int("AGENT_TIMEOUT_MIN", "timeoutMinutes", 120) * 60_000,
    worktreeTtlMs: int("WORKTREE_TTL_DAYS", "worktreeTtlDays", 7) * 86_400_000,
  };

  if (problems.length) throw new Error(`configuration is incomplete:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  return config;
}

export function configPath(env: Env = process.env): string {
  return resolve(env.VICTOR_CONFIG?.trim() || "victor.config.json");
}

export function loadConfig(env: Env = process.env): Config {
  return resolveConfig(readConfigFile(configPath(env)), env);
}

/** The app's bin/ directory (start-work, linear), found from the running bundle in dist/. */
export function appBinDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "bin");
}

/**
 * Git settings passed through the environment, so nothing is written to a
 * ~/.gitconfig: the commit identity, `push.autoSetupRemote`, and GitHub
 * credentials from GH_TOKEN through `gh` when the repo is on github.com.
 */
export function gitEnv(config: Pick<Config, "gitName" | "gitEmail" | "githubToken" | "repoUrl">): Record<string, string> {
  const settings: [string, string][] = [["push.autoSetupRemote", "true"]];
  if (config.githubToken && /^https:\/\/github\.com\//.test(config.repoUrl)) {
    // The empty value clears any helper set elsewhere; the second line adds gh's.
    settings.push(["credential.https://github.com.helper", ""], ["credential.https://github.com.helper", "!gh auth git-credential"]);
  }
  const out: Record<string, string> = {
    GIT_AUTHOR_NAME: config.gitName,
    GIT_AUTHOR_EMAIL: config.gitEmail,
    GIT_COMMITTER_NAME: config.gitName,
    GIT_COMMITTER_EMAIL: config.gitEmail,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: String(settings.length),
  };
  settings.forEach(([key, value], i) => {
    out[`GIT_CONFIG_KEY_${i}`] = key;
    out[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  if (config.githubToken) out.GH_TOKEN = config.githubToken;
  return out;
}

const CLAUDE_AUTH_VARS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

/**
 * The environment handed to the agent process and to the setup hooks. It
 * starts from the bot's own environment with the Slack tokens and the config
 * path removed, then adds exactly one Claude credential, git and GitHub
 * settings, and the optional Linear key and scratch database URL.
 */
export function agentEnv(config: Config, env: Env = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (key.startsWith("SLACK_") || key === "VICTOR_CONFIG" || CLAUDE_AUTH_VARS.includes(key)) continue;
    out[key] = value;
  }
  Object.assign(out, gitEnv(config));
  out[config.auth.kind === "api-key" ? "ANTHROPIC_API_KEY" : "CLAUDE_CODE_OAUTH_TOKEN"] = config.auth.value;
  if (config.linearApiKey) out.LINEAR_API_KEY = config.linearApiKey;
  else delete out.LINEAR_API_KEY;
  if (config.scratchDatabaseUrl) out.SCRATCH_DATABASE_URL = config.scratchDatabaseUrl;
  out.PATH = `${appBinDir()}:${out.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`;
  return out;
}
