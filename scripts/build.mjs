/**
 * Turns rules/*.ts into the JavaScript the action runs, with nothing but Node.
 *
 *   npm run build                      rebuild rules/*.js
 *   npm run build -- <schema-check>    first copy parse.ts and rules.ts from that folder
 *
 * parse.ts and rules.ts are the files behind https://factql.ai/schema-checker/,
 * copied without a change, so the page and this check give the same advice.
 */
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

const rules = new URL("../rules/", import.meta.url);

export function compile(name) {
  const js = stripTypeScriptTypes(readFileSync(new URL(`${name}.ts`, rules), "utf8"), { mode: "transform" });
  return `// Made from ${name}.ts by scripts/build.mjs. Do not edit.\n${js.replace(' from "./parse"', ' from "./parse.js"')}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const from = process.argv[2];
  for (const name of ["parse", "rules"]) {
    if (from) copyFileSync(`${from}/${name}.ts`, new URL(`${name}.ts`, rules));
    writeFileSync(new URL(`${name}.js`, rules), compile(name));
  }
}
