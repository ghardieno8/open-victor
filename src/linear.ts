// Minimal Linear CLI for the agent, across every team the API key can see,
// through Linear's GraphQL API with a personal API key. Built to dist/linear.js
// and run through bin/linear.

import { readFileSync } from "node:fs";

const HELP = `linear teams                               every team: key and name
linear search <text> [--team KEY]          issues matching the text
linear list --team KEY [--mine] [--state NAME] [--limit N]
                                           recent issues in a team
linear get ENG-12                          title, state, branch name, description
linear create --team KEY --title T [--body B | --body-file F]
                                           new issue, assigned to the key's owner
linear comment ENG-12 <text>               add a comment

Env: LINEAR_API_KEY (required).`;

const API = "https://api.linear.app/graphql";

async function gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
  const key = process.env.LINEAR_API_KEY;
  if (!key) fail("LINEAR_API_KEY is not set");
  const res = await fetch(API, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: key },
    body: JSON.stringify({ query, variables }),
  });
  const json = (await res.json()) as { data?: T; errors?: { message: string }[] };
  if (!res.ok || json.errors?.length) fail(json.errors?.map((e) => e.message).join("; ") || `HTTP ${res.status}`);
  return json.data as T;
}

function fail(message: string): never {
  console.error(`linear: ${message}`);
  process.exit(1);
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

/** Positional words: everything that is not a --flag or a flag's value. */
function words(args: string[], valueFlags: string[]): string {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (valueFlags.includes(args[i]!)) i++;
    else if (!args[i]!.startsWith("--")) out.push(args[i]!);
  }
  return out.join(" ");
}

function teamKey(args: string[], required: boolean): string | undefined {
  const key = flag(args, "--team")?.toUpperCase();
  if (!key && required) fail("this command needs --team KEY (see `linear teams`)");
  return key;
}

interface IssueSummary {
  identifier: string;
  title: string;
  url: string;
  branchName: string;
  state: { name: string };
  assignee: { name: string } | null;
}

const SUMMARY = "identifier title url branchName state { name } assignee { name }";

function line(i: IssueSummary): string {
  return `${i.identifier}  [${i.state.name}]  ${i.title}\n  ${i.url}\n  branch: ${i.branchName}${i.assignee ? `\n  assignee: ${i.assignee.name}` : ""}`;
}

function print(nodes: IssueSummary[]): void {
  console.info(nodes.length ? nodes.map(line).join("\n") : "no matching issues");
}

async function teams(): Promise<void> {
  const data = await gql<{ teams: { nodes: { key: string; name: string }[] } }>(`{ teams(first: 100) { nodes { key name } } }`);
  console.info(data.teams.nodes.map((t) => `${t.key}  ${t.name}`).join("\n"));
}

async function search(args: string[]): Promise<void> {
  const term = words(args, ["--team"]);
  if (!term) fail("search needs some text");
  const key = teamKey(args, false);
  const data = await gql<{ searchIssues: { nodes: IssueSummary[] } }>(
    `query($term: String!, $filter: IssueFilter) { searchIssues(term: $term, filter: $filter, first: 10) { nodes { ${SUMMARY} } } }`,
    { term, filter: key ? { team: { key: { eq: key } } } : undefined },
  );
  print(data.searchIssues.nodes);
}

async function list(args: string[]): Promise<void> {
  const key = teamKey(args, true);
  const state = flag(args, "--state");
  const limit = Math.min(Number(flag(args, "--limit") ?? 20) || 20, 100);
  const filter: Record<string, unknown> = { team: { key: { eq: key } } };
  if (state) filter.state = { name: { eqIgnoreCase: state } };
  if (args.includes("--mine")) filter.assignee = { isMe: { eq: true } };
  const data = await gql<{ issues: { nodes: IssueSummary[] } }>(
    `query($filter: IssueFilter, $first: Int) { issues(filter: $filter, first: $first, orderBy: updatedAt) { nodes { ${SUMMARY} } } }`,
    { filter, first: limit },
  );
  print(data.issues.nodes);
}

async function get(id: string): Promise<void> {
  const data = await gql<{ issue: IssueSummary & { description: string | null } }>(
    `query($id: String!) { issue(id: $id) { ${SUMMARY} description } }`,
    { id },
  );
  console.info(`${line(data.issue)}\n\n${data.issue.description ?? "(no description)"}`);
}

async function create(args: string[]): Promise<void> {
  const key = teamKey(args, true);
  const title = flag(args, "--title");
  if (!title) fail("create needs --title");
  const bodyFile = flag(args, "--body-file");
  const description = bodyFile ? readFileSync(bodyFile, "utf8") : (flag(args, "--body") ?? "");

  const lookup = await gql<{ viewer: { id: string }; teams: { nodes: { id: string }[] } }>(
    `query($key: String!) { viewer { id } teams(filter: { key: { eq: $key } }) { nodes { id } } }`,
    { key },
  );
  const teamId = lookup.teams.nodes[0]?.id;
  if (!teamId) fail(`no team with key ${key} (see \`linear teams\`)`);

  const data = await gql<{ issueCreate: { success: boolean; issue: IssueSummary } }>(
    `mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { ${SUMMARY} } } }`,
    { input: { teamId, title, description, assigneeId: lookup.viewer.id } },
  );
  if (!data.issueCreate.success) fail("issueCreate returned success: false");
  console.info(line(data.issueCreate.issue));
}

async function comment(id: string, body: string): Promise<void> {
  if (!body) fail("comment needs some text");
  const found = await gql<{ issue: { id: string; identifier: string } }>(
    `query($id: String!) { issue(id: $id) { id identifier } }`,
    { id },
  );
  await gql(`mutation($input: CommentCreateInput!) { commentCreate(input: $input) { success } }`, {
    input: { issueId: found.issue.id, body },
  });
  console.info(`commented on ${found.issue.identifier}`);
}

const [command, ...rest] = process.argv.slice(2);
switch (command) {
  case "teams":
    await teams();
    break;
  case "search":
    await search(rest);
    break;
  case "list":
    await list(rest);
    break;
  case "get":
    await get(rest[0] ?? fail("get needs an issue id"));
    break;
  case "create":
    await create(rest);
    break;
  case "comment":
    await comment(rest[0] ?? fail("comment needs an issue id"), rest.slice(1).join(" "));
    break;
  default:
    console.info(HELP);
    process.exit(command ? 1 : 0);
}
