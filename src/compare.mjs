/** Compares a schema before and after a change, and keeps only what the change caused. */
import { MAX_CHARS, detectDialect, parseSchema } from "../rules/parse.js";
import { RULES, reportOn, family } from "../rules/rules.js";
import { byRunOrder, forwardOnly, isCode, isSchema } from "./files.mjs";

/** Left out: "this table has no description" would be said about almost every new table. */
const TOO_COMMON = "no-comments";
/** These list every column with the problem, each on its own, so old ones can be taken out. */
const ONE_BY_ONE = ["money-no-currency", "unclear-names"];

/** `public.Orders` and `orders` are the same table in two dumps. */
const key = (name) => name.toLowerCase().replace(/^public\./, "");
const item = (rule, table, column) => JSON.stringify([rule, key(table), column ? key(column) : null]);
const firstSentence = (text) => text.split(". ")[0].replace(/\.?$/, "");
const lookup = (tables) => new Map(tables.map((t) => [key(t.name), t]));

/** What is in `after` and not in `before`, counting repeats. */
function fresh(before, after, id) {
  const left = new Map();
  for (const x of before) left.set(id(x), (left.get(id(x)) ?? 0) + 1);
  return after.filter((x) => {
    const n = left.get(id(x)) ?? 0;
    if (n) left.set(id(x), n - 1);
    return !n;
  });
}

/** Follows the renames: what each old table and column is called now. */
function follow(before, changes) {
  const tables = new Map(before.map((t) => [key(t.name), { now: t.name, columns: new Map(t.columns.map((c) => [key(c.name), c.name])) }]));
  for (const c of changes) {
    if (c.action !== "rename") continue;
    for (const t of tables.values()) {
      if (key(t.now) !== key(c.table)) continue;
      if (c.column === null) t.now = c.to;
      else for (const [old, now] of t.columns) if (key(now) === key(c.column)) t.columns.set(old, c.to);
    }
  }
  return tables;
}

const WHY_GONE = "Any saved question, report or metric that uses the old name will stop working, and AI that learned it may look for data that is no longer there.";

/** `[{ path, text }]` on both sides; `named` when the setting is one file and not a folder. */
export function compare(beforeFiles, afterFiles, { named = false, skip = [] } = {}) {
  const old = new Map(beforeFiles.map((f) => [f.path, f.text]));
  const unread = afterFiles
    .filter((f) => isCode(f.path) && old.get(f.path) !== f.text)
    .map((f) => ({ name: f.path, reason: "it is code or settings, not SQL, and this check never runs anything" }));
  const done = (findings = []) => ({ findings, unread });

  const pick = (files) =>
    files.filter((f) => isSchema(f.path, named)).sort((a, b) => byRunOrder(a.path, b.path));
  const [was, is] = [pick(beforeFiles), pick(afterFiles)];
  if (was.length === is.length && was.every((f, i) => f.path === is[i].path && f.text === is[i].text)) return done();
  if (was.length && !is.length) {
    if (!unread.length) unread.push({ name: was[0].path, reason: "it was here before this change and is not any more, so there is nothing to compare" });
    return done();
  }

  const sql = (files) => files.map((f) => forwardOnly(f.text));
  const dialect = detectDialect([...sql(was), ...sql(is)].join("\n"));
  const read = (files) => parseSchema(sql(files), dialect);
  const before = read(was);
  const after = read(is);
  // No CREATE TABLE at all is an empty schema. Any other error means we could not read it.
  for (const side of [after, before]) {
    if (side.error && !/^(We could not find|Paste your)/.test(side.error)) {
      unread.push({ name: side === after ? "The schema" : "The schema before this change", reason: `nothing was compared. ${firstSentence(side.error)}` });
      return done();
    }
  }

  const at = (u, files) => (u.file === undefined ? "" : `${files[u.file].path}: `);
  const id = (u) => `${u.name} ${u.reason}`.replace(/\d+/g, "#");
  const lost = fresh(before.unread, after.unread, id);
  for (const u of [...lost, ...fresh(before.skipped, after.skipped, id)]) unread.push({ name: `${at(u, is)}${u.name}`, reason: u.reason });

  const changes = fresh(before.changes, after.changes, (c) => JSON.stringify(c));
  const now = follow(before.tables, changes);
  const news = lookup(after.tables);
  const olds = lookup(before.tables);
  const findings = [];

  // ── What went away ─────────────────────────────────────────────────────
  const muted = new Set([TOO_COMMON, ...skip]);
  const gone = (what, problem) => muted.has("gone") || findings.push({ rule: "gone", title: what, problem, wrongAnswer: WHY_GONE, fix: "", advice: [] });
  const cantTell = (name) => lost.some((u) => key(u.name) === key(name) || /^line \d+ to the end$/.test(u.name));
  /** For each table that is still here: what it was, and which of its columns are new or different. */
  const history = new Map();
  for (const t of before.tables) {
    const { now: name, columns } = now.get(key(t.name));
    const next = news.get(key(name));
    if (!next) {
      if (!cantTell(name)) gone("A table is gone", `The table ${t.name} was dropped.`);
      continue;
    }
    const renamed = key(name) !== key(t.name);
    if (renamed) gone("A table has a new name", `The table ${t.name} is now called ${name}.`);
    const left = new Map(next.columns.map((c) => [key(c.name), c]));
    const changed = new Set();
    let moved = renamed;
    const missing = [];
    for (const c of t.columns) {
      const to = columns.get(key(c.name));
      const same = left.get(key(to));
      left.delete(key(to));
      if (!same) missing.push(c);
      else if (key(to) !== key(c.name)) {
        gone("A column has a new name", `${name}.${c.name} is now called ${to}.`);
        changed.add(key(to));
        moved = true;
      } else if (c.type !== same.type || c.comment !== same.comment || String(c.values) !== String(same.values)) changed.add(key(to));
    }
    for (const c of missing) {
      // A dump never says "renamed". One new column of the same kind is worth a mention, not a claim.
      const like = [...left.values()].filter((n) => family(n) === family(c));
      const hint = missing.length === 1 && like.length === 1 ? ` ${like[0].name} is new in the same table: if it replaces ${c.name}, say so in its comment.` : "";
      gone("A column is gone", `${name}.${c.name} was removed.${hint}`);
      moved = true;
    }
    for (const c of left.keys()) changed.add(c);
    const keys = (x) => JSON.stringify([x.comment, x.primaryKey, x.unique, x.foreignKeys]).toLowerCase();
    history.set(key(name), { was: t, changed, moved: moved || keys(t) !== keys(next), names: new Map([...columns].map(([o, n]) => [key(n), o])) });
  }
  for (const c of changes.filter((x) => !x.known)) {
    const what = c.column ? `${c.table}.${c.column}` : `The table ${c.table}`;
    const kind = c.column ? "column" : "table";
    if (c.action === "rename") gone(`A ${kind} has a new name`, `${what} is now called ${c.to}.`);
    else gone(`A ${kind} is gone`, `${what} was ${c.column ? "removed" : "dropped"}.`);
  }

  // ── What the rules say now, and did not say before ─────────────────────
  if (after.error) return done(findings);
  const known = new Set();
  for (const f of before.error ? [] : reportOn(before).findings) {
    for (const w of f.where) {
      const t = now.get(key(w.table));
      known.add(item(f.rule, t.now, w.column && t.columns.get(key(w.column))));
    }
  }
  const isOld = (f, w) => known.has(item(f.rule, w.table, w.column));
  const wasUnread = new Set(before.unread.map((u) => key(u.name)));
  const touched = (w) => {
    const h = history.get(key(w.table));
    if (!h) return !wasUnread.has(key(w.table));
    return h.moved || (w.column ? h.changed.has(key(w.column)) : h.changed.size > 0);
  };
  const caused = (f) => f.where.some((w) => !isOld(f, w) && touched(w));
  const report = reportOn(after);
  const told = new Set();
  for (const rule of Object.keys(RULES)) {
    if (muted.has(rule)) continue;
    let found = report.findings.filter((f) => f.rule === rule && caused(f));
    if (ONE_BY_ONE.includes(rule) && found.some((f) => f.where.some((w) => isOld(f, w)))) {
      // Say it again as if the old columns had been explained, so only the new ones are named.
      const again = read(is);
      const tables = lookup(again.tables);
      for (const w of found.flatMap((f) => f.where.filter((x) => isOld(f, x)))) {
        if (w.column) tables.get(key(w.table)).columns.find((c) => c.name === w.column).comment = "explained";
      }
      found = reportOn(again).findings.filter((f) => f.rule === rule && caused(f));
    }
    for (const f of found) {
      f.where.forEach((w) => told.add(item(rule, w.table, w.column)));
      findings.push({ ...f, title: RULES[rule].title });
    }
  }

  // ── A new code in a list that was already there ────────────────────────
  if (!muted.has("unexplained-codes")) {
    for (const t of after.tables) {
      const h = history.get(key(t.name));
      for (const c of h ? t.columns : []) {
        const old = h.was.columns.find((x) => key(x.name) === h.names.get(key(c.name)));
        if (!old?.values.length || told.has(item("unexplained-codes", t.name, c.name))) continue;
        const says = (v) => new RegExp(`(^|[^\\p{L}\\p{N}])${RegExp.escape(v)}($|[^\\p{L}\\p{N}])`, "u").test(c.comment);
        const added = c.values.filter((v) => !old.values.includes(v) && v.length < 3 && !says(v));
        const explained = c.comment ? old.values.some(says) : known.has(item("unexplained-codes", t.name, c.name));
        if (!added.length || !explained) continue;
        const codes = added.map((v) => `'${v}'`).join(" and ");
        findings.push({
          rule: "unexplained-codes",
          title: "A new code with no explanation",
          problem: `${t.name}.${c.name} can now hold ${codes}, and nothing says what ${added.length > 1 ? "they mean" : "it means"}.`,
          wrongAnswer: `A question that counts by ${c.name} leaves these rows out, or puts them under a made-up name.`,
          fix: "",
          advice: [`Add this to the comment on ${t.name}.${c.name}: ${added.map((v) => `${v} = <meaning>`).join(", ")}.`],
        });
      }
    }
  }
  return done(findings);
}

export { MAX_CHARS };
