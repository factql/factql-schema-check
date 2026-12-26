/**
 * The GitHub side. It reads both versions of the schema as text through the API.
 * The pull request is never checked out, and nothing from it is ever run.
 *
 * Nothing from the pull request is printed to the log either: GitHub obeys
 * commands that appear there.
 */
import { appendFileSync, readFileSync } from "node:fs";
import { MAX_CHARS, compare } from "./compare.mjs";
import { MARKER, render } from "./comment.mjs";
import { RULES } from "../rules/rules.js";
import { isCode, isSchema } from "./files.mjs";

const env = process.env;
const input = (name) => (env[`INPUT_${name.toUpperCase()}`] ?? "").trim();
const lines = (s) => s.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
const repo = `/repos/${env.GITHUB_REPOSITORY}`;
const BOT = "github-actions[bot]";

class Refused extends Error {}
/** A mistake in the workflow file: our own words, safe to print. */
class Setup extends Error {}

async function api(method, path, body) {
  const url = path === "graphql" ? env.GITHUB_GRAPHQL_URL : env.GITHUB_API_URL + path;
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, {
      method,
      headers: { authorization: `Bearer ${input("github-token")}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "factql-schema-check" },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (res.ok) return res.status === 204 ? null : res.json();
    if (res.status === 403 && method !== "GET") throw new Refused();
    // Never repeat a POST: a second comment is worse than none.
    if (res.status < 500 || attempt === 3 || (method !== "GET" && path !== "graphql")) throw new Error(`GitHub answered ${res.status} to ${method}`);
    await new Promise((r) => setTimeout(r, attempt * 1000));
  }
}

/** The files at `path` in a commit, as `{ path, sha, size }`. Links and submodules are left out. */
async function list(commit, path) {
  let sha = commit;
  const parts = path.split("/").filter((p) => p && p !== ".");
  for (const [i, part] of parts.entries()) {
    const entry = (await api("GET", `${repo}/git/trees/${sha}`)).tree.find((e) => e.path === part);
    if (!entry) return { named: false, files: [] };
    if (entry.type === "blob") {
      const isFile = i === parts.length - 1 && entry.mode !== "120000";
      return { named: isFile, files: isFile ? [{ path: parts.join("/"), sha: entry.sha, size: entry.size }] : [] };
    }
    sha = entry.sha;
  }
  const all = await api("GET", `${repo}/git/trees/${sha}?recursive=1`);
  if (all.truncated) throw new Setup("The schema folder holds too many files for GitHub to list. Name a smaller folder, or one schema file.");
  const files = all.tree
    .filter((e) => e.type === "blob" && e.mode !== "120000")
    .map((e) => ({ path: [...parts, e.path].join("/"), sha: e.sha, size: e.size }));
  return { named: false, files };
}

/** Texts by blob id, 50 to a request: a long migration history would use up the hourly limit one by one. */
async function texts(files) {
  const out = new Map();
  const wanted = [...new Map(files.map((f) => [f.sha, f])).values()];
  const [owner, name] = env.GITHUB_REPOSITORY.split("/");
  const small = wanted.filter((f) => f.size < 100_000);
  for (let i = 0; i < small.length; i += 50) {
    const batch = small.slice(i, i + 50);
    const fields = batch.map((_, n) => `b${n}: object(oid: $s${n}) { ... on Blob { text isTruncated isBinary } }`).join("\n");
    const query = `query($owner: String!, $name: String!, ${batch.map((_, n) => `$s${n}: GitObjectID!`).join(", ")}) { repository(owner: $owner, name: $name) { ${fields} } }`;
    const variables = { owner, name, ...Object.fromEntries(batch.map((f, n) => [`s${n}`, f.sha])) };
    const { data } = await api("POST", "graphql", { query, variables });
    batch.forEach((f, n) => {
      const blob = data?.repository?.[`b${n}`];
      if (blob && !blob.isTruncated && typeof blob.text === "string") out.set(f.sha, blob.text);
    });
  }
  for (const f of wanted) {
    if (out.has(f.sha)) continue;
    const blob = await api("GET", `${repo}/git/blobs/${f.sha}`);
    out.set(f.sha, Buffer.from(blob.content, "base64").toString("utf8"));
  }
  return out;
}

async function check(path, base, head, skip) {
  const [before, after] = await Promise.all([list(base, path), list(head, path)]);
  if (!before.files.length && !after.files.length) throw new Setup("One of the paths under `schema` is in neither version of the repository. Check the spelling.");
  const named = before.named || after.named;
  // For code we only need to know that it changed, and the blob id says that.
  const code = (files) => files.filter((f) => isCode(f.path)).map((f) => ({ path: f.path, text: f.sha }));
  const sql = (files) => files.filter((f) => isSchema(f.path, named));
  const [was, is] = [sql(before.files), sql(after.files)];
  if ([was, is].some((side) => side.reduce((n, f) => n + f.size, 0) > MAX_CHARS)) {
    return { findings: [], unread: [{ name: path, reason: "it is over 3 MB. Point the check at a file with the definitions only, without the rows" }] };
  }
  const unchanged = was.length === is.length && was.every((f) => is.some((g) => g.path === f.path && g.sha === f.sha));
  const content = unchanged ? new Map() : await texts([...was, ...is]);
  const load = (files) => files.map((f) => ({ path: f.path, text: content.get(f.sha) ?? "" }));
  return compare([...load(was), ...code(before.files)], [...load(is), ...code(after.files)], { named, skip });
}

/** One comment: written, changed or taken away. Only ever our own, whatever the text of others says. */
async function publish(number, body) {
  let mine;
  for (let page = 1; !mine; page++) {
    const batch = await api("GET", `${repo}/issues/${number}/comments?per_page=100&page=${page}`);
    mine = batch.find((c) => c.user?.login === BOT && c.body?.startsWith(MARKER));
    if (batch.length < 100) break;
  }
  if (!body) return mine && api("DELETE", `${repo}/issues/comments/${mine.id}`);
  if (!mine) return api("POST", `${repo}/issues/${number}/comments`, { body });
  if (mine.body !== body) return api("PATCH", `${repo}/issues/comments/${mine.id}`, { body });
}

async function main() {
  const pr = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")).pull_request;
  if (!pr) throw new Setup("This check only works on pull_request and pull_request_target events.");
  const paths = lines(input("schema"));
  if (!paths.length) throw new Setup("Say where the schema is, with the `schema` setting.");
  const skip = lines(input("skip"));
  if (skip.some((s) => s !== "gone" && !Object.hasOwn(RULES, s))) throw new Setup(`\`skip\` has a name we don't know. The names are: gone, ${Object.keys(RULES).join(", ")}.`);
  const fails = input("fail") === "true";

  // From where the branch started, so changes made on the main branch since are not blamed on this one.
  const { merge_base_commit: base } = await api("GET", `${repo}/compare/${pr.base.sha}...${pr.head.sha}?per_page=1&page=2`);
  const results = [];
  for (const path of paths) results.push(await check(path, base.sha, pr.head.sha, skip));
  const body = render(results, { fails });
  const count = results.reduce((n, r) => n + r.findings.length, 0);

  if (body && env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${body}\n`);
  if (env.GITHUB_OUTPUT) appendFileSync(env.GITHUB_OUTPUT, `findings=${count}\n`);
  try {
    await publish(pr.number, body);
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    console.log("::notice::GitHub did not let this run write a comment (it never does for pull requests from forks). The result is on the summary page of this run.");
  }
  console.log(`Things to look at: ${count}`);
  if (fails && count) process.exitCode = 1;
}

main().catch((e) => {
  // Advice that could not be given must not block anyone, unless they asked for a check that can fail.
  const why = e instanceof Setup || /^GitHub answered/.test(e.message) ? e.message : `unexpected ${e.name}`;
  console.log(`::warning::The schema was not checked. ${why}`);
  if (input("fail") === "true") process.exitCode = 1;
});
