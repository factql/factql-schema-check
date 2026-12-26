/** Runs the real action as GitHub would, against a small stand-in for GitHub's API. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { MARKER } from "../src/comment.mjs";
import { readLocal } from "../src/cli.mjs";
import { compile } from "../scripts/build.mjs";

const [BASE, HEAD, MAIN] = ["a", "b", "c"].map((c) => c.repeat(40));
const dir = mkdtempSync(join(tmpdir(), "schema-check-"));
let server;
let url;
let gh;

/** Git's own shape: folders and files by id. */
function store(commit, files) {
  const root = {};
  for (const f of files) {
    const parts = f.path.split("/");
    const name = parts.pop();
    let at = root;
    for (const p of parts) at = at[p] ??= {};
    at[name] = f;
  }
  const save = (node, id) => {
    const tree = Object.entries(node).map(([path, x]) => {
      if (typeof x.text !== "string") return { path, type: "tree", mode: "040000", sha: save(x, createHash("sha1").update(commit + path + JSON.stringify(x)).digest("hex")) };
      const sha = createHash("sha1").update(x.text).digest("hex");
      gh.blobs.set(sha, x.text);
      return { path, type: "blob", mode: x.link ? "120000" : "100644", sha, size: x.text.length };
    });
    gh.trees.set(id, tree);
    return id;
  };
  save(root, commit);
}
const deep = (id, at = "") => gh.trees.get(id).flatMap((e) => [{ ...e, path: at + e.path }, ...(e.type === "tree" ? deep(e.sha, `${at}${e.path}/`) : [])]);

function answer(method, path, body) {
  const [, tree] = /\/git\/trees\/(\w+)/.exec(path) ?? [];
  if (gh.down) return [502, {}];
  if (path.includes("/compare/")) return [200, { merge_base_commit: { sha: BASE } }];
  if (tree) return [200, { tree: path.includes("recursive") ? deep(tree) : gh.trees.get(tree), truncated: false }];
  if (path.includes("/git/blobs/")) return [200, { content: Buffer.from(gh.blobs.get(path.split("/").pop())).toString("base64") }];
  if (path === "/graphql") {
    const ids = Object.entries(body.variables).filter(([k]) => /^s\d/.test(k));
    return [200, { data: { repository: Object.fromEntries(ids.map(([k, sha]) => [`b${k.slice(1)}`, { text: gh.blobs.get(sha), isTruncated: gh.truncates, isBinary: false }])) } }];
  }
  if (method === "GET") {
    const page = Number(new URL(path, "http://x").searchParams.get("page"));
    return [200, gh.comments.slice((page - 1) * 100, page * 100)];
  }
  gh.writes.push(method);
  if (gh.readOnly) return [403, {}];
  const id = Number(path.split("/").pop());
  if (method === "POST") gh.comments.push({ id: 900 + gh.comments.length, user: { login: "github-actions[bot]" }, body: body.body });
  if (method === "PATCH") gh.comments.find((c) => c.id === id).body = body.body;
  if (method === "DELETE") gh.comments = gh.comments.filter((c) => c.id !== id);
  return method === "DELETE" ? [204, null] : [200, {}];
}

before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d)).on("end", () => {
      const [status, out] = answer(req.method, req.url, raw && JSON.parse(raw));
      res.writeHead(status, { "content-type": "application/json" }).end(out ? JSON.stringify(out) : undefined);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true });
});
beforeEach(() => {
  gh = { trees: new Map(), blobs: new Map(), comments: [], writes: [], readOnly: false, down: false, truncates: false };
});

function load(name) {
  const root = new URL(`cases/${name}/`, import.meta.url).pathname;
  store(BASE, readLocal(`${root}before`).files);
  store(HEAD, readLocal(`${root}after`).files);
}

async function run(inputs = {}, event = { pull_request: { number: 7, base: { sha: MAIN }, head: { sha: HEAD } } }) {
  const [eventPath, summary, output] = ["event.json", "summary.md", "output"].map((f) => join(dir, f));
  writeFileSync(eventPath, JSON.stringify(event));
  writeFileSync(summary, "");
  writeFileSync(output, "");
  const settings = { schema: "migrations", fail: "false", skip: "", "github-token": "t", ...inputs };
  const child = spawn(process.execPath, [new URL("../src/action.mjs", import.meta.url).pathname], {
    env: {
      GITHUB_REPOSITORY: "shop/app", GITHUB_API_URL: url, GITHUB_GRAPHQL_URL: `${url}/graphql`,
      GITHUB_EVENT_PATH: eventPath, GITHUB_STEP_SUMMARY: summary, GITHUB_OUTPUT: output,
      ...Object.fromEntries(Object.entries(settings).map(([k, v]) => [`INPUT_${k.toUpperCase()}`, v])),
    },
  });
  let log = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (log += d));
  const code = await new Promise((r) => child.on("close", r));
  return { code, log, summary: readFileSync(summary, "utf8"), output: readFileSync(output, "utf8") };
}

test("writes one comment, leaves it when nothing changed, edits it, then takes it away", async () => {
  load("01-rename-column");
  const first = await run();
  assert.deepEqual([first.code, first.output, gh.comments.length], [0, "findings=1\n", 1]);
  assert.ok(gh.comments[0].body.startsWith(MARKER) && gh.comments[0].body.includes("total&#95;net"));
  await run();
  assert.deepEqual(gh.writes, ["POST"]);
  load("08-currency-dropped");
  await run();
  assert.equal(gh.comments.length, 1);
  assert.ok(gh.comments[0].body.includes("currency"));
  load("21-silent-explained");
  const last = await run();
  assert.deepEqual([gh.writes, gh.comments, last.summary], [["POST", "PATCH", "DELETE"], [], ""]);
});

test("says nothing when there is nothing to say", async () => {
  load("22-silent-index-data-view");
  assert.equal((await run()).code, 0);
  assert.deepEqual(gh.writes, []);
});

test("never touches a comment of someone else, and finds its own on page two", async () => {
  load("01-rename-column");
  gh.comments = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, user: { login: "mallory" }, body: `${MARKER} mine` }));
  gh.comments.push({ id: 500, user: { login: "github-actions[bot]" }, body: `${MARKER} old` });
  await run();
  assert.deepEqual(gh.writes, ["PATCH"]);
  assert.ok(gh.comments.slice(0, 100).every((c) => c.body === `${MARKER} mine`));
});

test("a fork's read-only token: no comment, no failure, result in the summary", async () => {
  load("01-rename-column");
  gh.readOnly = true;
  const r = await run();
  assert.equal(r.code, 0);
  assert.match(r.log, /::notice::GitHub did not let this run write/);
  assert.match(r.summary, /total&#95;net/);
});

test("fails only when asked to", async () => {
  load("01-rename-column");
  assert.equal((await run({ fail: "true" })).code, 1);
  assert.equal((await run({ fail: "true", skip: "gone" })).code, 0);
  load("50-unread-rails");
  assert.equal((await run({ fail: "true" })).code, 0);
});

test("trouble with GitHub or the settings warns and blocks nobody", async () => {
  load("01-rename-column");
  for (const [inputs, says] of [[{ schema: "nowhere" }, /neither version/], [{ schema: "" }, /Say where/], [{ skip: "typo" }, /don't know/]]) {
    const r = await run(inputs);
    assert.equal(r.code, 0);
    assert.match(r.log, says);
  }
  assert.match((await run({}, { push: {} })).log, /only works on pull_request/);
  gh.down = true;
  const r = await run();
  assert.equal(r.code, 0);
  assert.match(r.log, /::warning::The schema was not checked. GitHub answered 502/);
  assert.equal((await run({ fail: "true" })).code, 1);
});

test("nothing from the pull request reaches the log", async () => {
  load("40-hostile-names");
  const r = await run();
  assert.equal(r.log, "Things to look at: 3\n");
});

test("a single file, a cut-off text, a link in place of a file", async () => {
  gh.truncates = true;
  load("09-dump-rename");
  assert.equal((await run({ schema: "schema.sql" })).output, "findings=1\n");
  const [file] = readLocal(new URL("cases/09-dump-rename/after", import.meta.url).pathname).files;
  store(HEAD, [{ path: "schema.sql", text: "/etc/passwd", link: true }]);
  const r = await run({ schema: "schema.sql" });
  assert.equal(r.output, "findings=0\n");
  assert.ok(file && gh.comments[0].body.includes("not any more"));
});

test("rules/*.js are built from rules/*.ts", () => {
  for (const name of ["parse", "rules"]) assert.equal(readFileSync(new URL(`../rules/${name}.js`, import.meta.url), "utf8"), compile(name));
});
