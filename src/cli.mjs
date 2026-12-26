#!/usr/bin/env node
/** node src/cli.mjs BEFORE AFTER: compares two .sql files, or two folders of migrations, on this machine. */
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { compare } from "./compare.mjs";
import { render } from "./comment.mjs";

/** The files under `root`; links are left alone. */
export function readLocal(root) {
  if (!lstatSync(root).isDirectory()) return { named: true, files: [{ path: root, text: readFileSync(root, "utf8") }] };
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .map((path) => ({ path: relative(root, path), text: readFileSync(path, "utf8") }));
  return { named: false, files };
}

if (import.meta.main) {
  const [from, to] = process.argv.slice(2);
  if (!from || !to) {
    console.error("Usage: node src/cli.mjs BEFORE AFTER   (two .sql files, or two folders of migrations)");
    process.exit(2);
  }
  const [a, b] = [readLocal(from), readLocal(to)];
  if (a.named !== b.named) {
    console.error("Compare a file with a file, or a folder with a folder.");
    process.exit(2);
  }
  // Two files on disk have two names; in a pull request it is one file.
  if (a.named) a.files[0].path = b.files[0].path;
  console.log(render([compare(a.files, b.files, { named: a.named })]) ?? "Nothing to say about this change.");
}
