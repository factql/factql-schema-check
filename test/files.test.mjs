import assert from "node:assert/strict";
import { test } from "node:test";
import { byRunOrder, forwardOnly, isCode, isSchema } from "../src/files.mjs";

test("the undo half of a file is left out, for every tool that keeps both in one", () => {
  for (const mark of ["-- +goose Down", "-- migrate:down", "-- +migrate Down", "# --- !Downs"]) {
    assert.equal(forwardOnly(`up\n${mark}\nundo`).includes("undo"), false, mark);
  }
  assert.ok(forwardOnly("-- down with this\nkeep").includes("keep"));
});

test("files run in the order the tools run them", () => {
  const sorted = (...f) => f.sort(byRunOrder).join(" ");
  assert.equal(sorted("V10__a.sql", "R__v.sql", "V1.1__a.sql", "V2__a.sql", "V1__a.sql"), "V1__a.sql V1.1__a.sql V2__a.sql V10__a.sql R__v.sql");
  assert.equal(sorted("m/10_a/m.sql", "m/9_a/m.sql", "m/0002_b.sql"), "m/0002_b.sql m/9_a/m.sql m/10_a/m.sql");
});

test("undo files and code are told apart from SQL", () => {
  assert.deepEqual(["m/U2__x.sql", "m/x.down.sql", "a/down.sql", "a/markdown.sql", "m/up.sql"].map((p) => isSchema(p)), [false, false, false, true, true]);
  assert.deepEqual(["m/1.rb", "m/__init__.py", "m/readme.md", "schema.prisma"].map(isCode), [true, false, false, true]);
});
