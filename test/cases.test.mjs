/**
 * Every folder in test/cases is one pull request: the files before, the files
 * after, and what should be said. A finding that is not expected fails too.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";
import { compare } from "../src/compare.mjs";
import { render } from "../src/comment.mjs";
import { readLocal } from "../src/cli.mjs";

const root = new URL("cases/", import.meta.url).pathname;
export const cases = readdirSync(root).filter((n) => existsSync(`${root}${n}/expect.json`)).sort();

for (const name of cases) {
  const expect = JSON.parse(readFileSync(`${root}${name}/expect.json`, "utf8"));
  test(`${name}: ${expect.about}`, () => {
    const before = readLocal(`${root}${name}/before`).files;
    const after = readLocal(`${root}${name}/after`).files;
    const named = after.length === 1 && after[0].path === "schema.sql";
    const result = compare(before, after, { named });
    const said = result.findings.map((f) => `${f.rule}: ${f.problem}`);
    assert.equal(said.length, expect.findings.length, said.join("\n") || "nothing was said");
    expect.findings.forEach(([rule, ...words], i) => {
      assert.equal(result.findings[i].rule, rule, said.join("\n"));
      for (const w of words) assert.ok(said[i].includes(w), `${said[i]} should name ${w}`);
    });
    const unread = result.unread.map((u) => `${u.name}: ${u.reason}`);
    assert.equal(unread.length, expect.unread?.length ?? 0, unread.join("\n") || "everything was read");
    expect.unread?.forEach((w, i) => assert.ok(unread[i].includes(w), unread[i]));
    for (const w of expect.never ?? []) assert.ok(!said.join("\n").includes(w), `old problem named: ${w}`);

    const comment = render([result]);
    if (!said.length && !unread.length) assert.equal(comment, null);
    else safe(comment);
  });
}

/** Outside the code blocks, the only Markdown and HTML in a comment is ours. */
export function safe(comment) {
  const outside = comment.replace(/^(`{3,})sql\n[\s\S]*?\n\1$/gm, "");
  const ours = /<!-- factql-schema-check -->|<\/?details>|<\/?summary>|<\/?sub>|<a href="https:\/\/github\.com\/factql\/factql-schema-check">|<\/a>/g;
  const rest = outside.replace(ours, "");
  assert.doesNotMatch(rest, /[<>`[\]@]/, "raw Markdown or HTML got through");
  assert.doesNotMatch(rest, /https?:|www\.|(?<!&)#\d/, "a link or a reference got through");
  assert.doesNotMatch(rest, /&#64;(?!&#8203;)|&#35;(?!&#8203;)/, "a mention can still form");
  assert.doesNotMatch(comment, /[\u202a-\u202e\u2066-\u2069]/, "a right-to-left character got through");
  assert.equal((outside.match(/<details>/g) ?? []).length, (outside.match(/<\/details>/g) ?? []).length);
}

test("a huge, hostile change still fits in one comment", () => {
  const long = "&@#<*".repeat(400);
  const sql = Array.from({ length: 60 }, (_, i) => `CREATE TABLE "t${i}${long}" (id int, status int, "amount ${long}" int);`).join("\n");
  const comment = render([compare([], [{ path: "a.sql", text: sql }])]);
  assert.ok(comment.length < 65_536, String(comment.length));
  assert.match(comment, /And \d+ more/);
  safe(comment);
});
