import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSchema } from "../rules/parse.js";

test("a renamed ENUM keeps the column's schema name and []", () => {
  const [t] = parseSchema([
    "CREATE TYPE public.st AS ENUM ('a'); CREATE TABLE t (id int, tags public.st[], n st [3] [ ]);",
    "ALTER TYPE public.st RENAME TO state;",
  ]).tables;
  assert.deepEqual(t.columns.map((c) => c.type), ["int", "public.state[]", "state[3][]"]);
  assert.deepEqual(t.columns[1].values, ["a"]);
});
