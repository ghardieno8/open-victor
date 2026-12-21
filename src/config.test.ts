import { describe, expect, test } from "bun:test";
import { agentEnv, gitEnv, resolveConfig } from "./config";
import { systemAppend } from "./runner";

const file = {
  botName: "Robin",
  repoUrl: "https://github.com/example/app.git",
  allowedSlackUsers: ["U0000000001", "U0000000002"],
  secrets: { slackBotToken: "bot", slackAppToken: "app", anthropicApiKey: "key", githubToken: "gh" },
};

describe("resolveConfig", () => {
  test("reads the file and fills in defaults", () => {
    const c = resolveConfig(file, {}, "/home/robin");
    expect(c.botName).toBe("Robin");
    expect(c.allowedUsers).toEqual(["U0000000001", "U0000000002"]);
    expect(c.baseBranch).toBe("main");
    expect(c.repoDir).toBe("/home/robin/repo");
    expect(c.worktreesDir).toBe("/home/robin/repo/.claude/worktrees");
    expect(c.auth).toEqual({ kind: "api-key", value: "key" });
    expect(c.gitEmail).toBe("robin@localhost");
    expect(c.maxTurns).toBe(300);
    expect(c.jobTimeoutMs).toBe(120 * 60_000);
    expect(c.linearApiKey).toBeUndefined();
  });

  test("the environment alone is enough, and wins over the file", () => {
    const env = {
      SLACK_BOT_TOKEN: "b",
      SLACK_APP_TOKEN: "a",
      ANTHROPIC_API_KEY: "k",
      REPO_URL: "https://github.com/example/other.git",
      ALLOWED_SLACK_USERS: "U0000000009, U0000000008",
      AGENT_TIMEOUT_MIN: "30",
    };
    expect(resolveConfig({}, env, "/h").allowedUsers).toEqual(["U0000000009", "U0000000008"]);
    const c = resolveConfig(file, env, "/h");
    expect(c.repoUrl).toBe("https://github.com/example/other.git");
    expect(c.slackBotToken).toBe("b");
    expect(c.jobTimeoutMs).toBe(30 * 60_000);
  });

  test("lists every problem at once", () => {
    expect(() => resolveConfig({ allowedSlackUsers: ["alice"], maxTurns: -1 }, {}, "/h")).toThrow(
      /"alice" is not a Slack user id[\s\S]*anthropicApiKey[\s\S]*slackBotToken[\s\S]*slackAppToken[\s\S]*repoUrl/,
    );
    expect(() => resolveConfig({ ...file, allowedSlackUsers: [] }, {}, "/h")).toThrow(/at least one Slack user id/);
    expect(() => resolveConfig({ ...file, maxTurns: 1.5 }, {}, "/h")).toThrow(/maxTurns/);
  });

  test("an API key wins over a subscription token", () => {
    const secrets = { ...file.secrets, claudeCodeOauthToken: "sub" };
    expect(resolveConfig({ ...file, secrets }, {}, "/h").auth.kind).toBe("api-key");
    const { anthropicApiKey: _, ...onlyToken } = secrets;
    expect(resolveConfig({ ...file, secrets: onlyToken }, {}, "/h").auth).toEqual({ kind: "oauth-token", value: "sub" });
  });
});

describe("agentEnv", () => {
  test("drops Slack tokens and passes exactly one Claude credential", () => {
    const c = resolveConfig({ ...file, secrets: { ...file.secrets, linearApiKey: "lin" } }, {}, "/h");
    const env = agentEnv(c, { SLACK_BOT_TOKEN: "x", SLACK_APP_TOKEN: "y", CLAUDE_CODE_OAUTH_TOKEN: "stray", VICTOR_CONFIG: "/etc/v.json", PATH: "/bin" });
    expect(env.SLACK_BOT_TOKEN).toBeUndefined();
    expect(env.SLACK_APP_TOKEN).toBeUndefined();
    expect(env.VICTOR_CONFIG).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBe("key");
    expect(env.GH_TOKEN).toBe("gh");
    expect(env.LINEAR_API_KEY).toBe("lin");
    expect(env.PATH).toMatch(/\/bin:\/bin$/);
  });

  test("git identity and GitHub credentials come from the environment", () => {
    const env = gitEnv({ gitName: "Robin", gitEmail: "robin@localhost", githubToken: "gh", repoUrl: "https://github.com/example/app.git" });
    expect(env.GIT_AUTHOR_NAME).toBe("Robin");
    expect(env.GIT_CONFIG_COUNT).toBe("3");
    expect(env.GIT_CONFIG_VALUE_2).toBe("!gh auth git-credential");
    // Another host: no GitHub helper.
    expect(gitEnv({ gitName: "R", gitEmail: "r@localhost", githubToken: "gh", repoUrl: "https://gitlab.com/example/app.git" }).GIT_CONFIG_COUNT).toBe("1");
  });
});

describe("systemAppend", () => {
  const places = { repoDir: "/home/robin/repo", worktree: "/home/robin/repo/.claude/worktrees/slack-C1-17" };

  test("without Linear or a scratch database, neither is mentioned", () => {
    const prompt = systemAppend(resolveConfig({ ...file, baseBranch: "develop" }, {}, "/home/robin"), places, "robin");
    expect(prompt).toContain("You are Robin.");
    expect(prompt).toContain("the unprivileged `robin` user");
    expect(prompt).toContain("origin/develop");
    expect(prompt).not.toContain("Linear");
    expect(prompt).not.toContain("SCRATCH_DATABASE_URL");
  });

  test("with them, the agent is told how to use them", () => {
    const c = resolveConfig(
      { ...file, linearTeam: "eng", instructions: "Run `make check` before a PR.", secrets: { ...file.secrets, linearApiKey: "lin", scratchDatabaseUrl: "postgresql://x" } },
      {},
      "/home/robin",
    );
    const prompt = systemAppend(c, places, "robin");
    expect(prompt).toContain("## Linear");
    expect(prompt).toContain("--team ENG");
    expect(prompt).toContain("SCRATCH_DATABASE_URL is a scratch database");
    expect(prompt).toContain("Run `make check` before a PR.");
    // The URL itself stays out of the prompt.
    expect(prompt).not.toContain("postgresql://x");
  });
});
