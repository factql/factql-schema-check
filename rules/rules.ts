/**
 * The rules behind /schema-checker/: what in a schema makes an AI pick the wrong
 * table, column or meaning. No model is involved, only the names, types, keys
 * and comments in the pasted text.
 *
 * A comment on the column (or table) in question silences a rule: we can see
 * that it is there, not whether it is right.
 */
import { CONTROL, parseSchema, type Column, type Dialect, type Ident, type ParsedSchema, type Table } from "./parse";

export type RuleId =
  | "lookalike-tables"
  | "unexplained-codes"
  | "missing-key"
  | "missing-link"
  | "soft-delete"
  | "several-dates"
  | "several-amounts"
  | "one-name-many-meanings"
  | "unclear-names"
  | "money-no-currency"
  | "no-comments";

export interface Rule {
  title: string;
  /** Points a table loses, once, however many of its columns have the problem. */
  points: number;
  why: string;
}

/** In the order findings are shown: the costliest first. */
export const RULES: Record<RuleId, Rule> = {
  "lookalike-tables": {
    title: "Tables that look like duplicates",
    points: 20,
    why: "With orders and orders_old side by side, AI has to guess which one is current.",
  },
  "unexplained-codes": {
    title: "Codes with no explanation",
    points: 15,
    why: "If status holds 1, 2 and 3, nothing in the schema says which one means paid.",
  },
  "missing-key": {
    title: "No primary key",
    points: 15,
    why: "Without a key, AI can't tell what one row stands for, so counts can include duplicates.",
  },
  "missing-link": {
    title: "Links that are not declared",
    points: 15,
    why: "Without a foreign key, AI guesses how two tables join. A wrong join multiplies or drops rows.",
  },
  "soft-delete": {
    title: "Deleted rows still in the table",
    points: 15,
    why: "Every count includes deleted rows unless something says to leave them out.",
  },
  "several-dates": {
    title: "Several dates, no default",
    points: 10,
    why: "“Orders last month” gives a different number for each date column it could use.",
  },
  "several-amounts": {
    title: "Several amounts, no default",
    points: 10,
    why: "“Revenue” could add up subtotal, total or net, and only one is right.",
  },
  "one-name-many-meanings": {
    title: "One name, several meanings",
    points: 10,
    why: "When the same column name holds different things, AI carries the meaning from one table to the next.",
  },
  "unclear-names": {
    title: "Unclear or shortened names",
    points: 10,
    why: "A name like inv_dt or attr3 can be read more than one way.",
  },
  "no-comments": {
    title: "Tables with no description",
    points: 10,
    why: "One line saying what a row is settles most of the questions above.",
  },
  "money-no-currency": {
    title: "Money without a currency",
    points: 5,
    why: "Amounts in different currencies, or in cents, get added up as if they were the same.",
  },
};

export interface Finding {
  rule: RuleId;
  where: { table: string; column?: string }[];
  /** What we saw, in one sentence. */
  problem: string;
  /** A question someone could ask, and how the answer goes wrong. */
  wrongAnswer: string;
  /** SQL to paste. `<…>` marks what only the owner knows. Empty when it is all in `advice`. */
  fix: string;
  /** The same in words, for changes we can't write as a safe statement. */
  advice: string[];
}

export interface Report {
  dialect: Dialect;
  score: number;
  band: "Clear" | "Some traps" | "Easy to misread";
  tables: number;
  columns: number;
  findings: Finding[];
  unread: ParsedSchema["unread"];
}

export type CheckResult = { ok: true; report: Report } | { ok: false; error: string; unread: ParsedSchema["unread"] };

// ── Names ────────────────────────────────────────────────────────────────

/** `orderItemID` and `order_item_id` both give ["order", "item", "id"]. */
export function words(name: string): string[] {
  return name
    .replace(/([a-z\d])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .filter(Boolean);
}

export function singular(w: string): string {
  if (/(ss|us|is)$/.test(w) || w.length < 4) return w;
  if (/ies$/.test(w)) return `${w.slice(0, -3)}y`;
  if (/(sses|shes|ches|xes|zes|statuses)$/.test(w)) return w.slice(0, -2);
  return w.replace(/s$/, "");
}

/**
 * Names without a house prefix. MediaWiki starts every column of a table with
 * its initials (rc_timestamp, rc_bot) and WordPress starts every table with
 * wp_: noise to a reader, not an unclear name.
 */
const withoutPrefix = new WeakMap<object, string>();
const plain = (x: Table | Column) => withoutPrefix.get(x) ?? ("ident" in x ? x.ident.name : x.name);

function dropSharedPrefix(items: { item: Table | Column; name: string }[]): void {
  const counts = new Map<string, number>();
  const split = items.map(({ item, name }) => ({ item, ws: words(name) })).filter((x) => x.ws.length > 1 && x.ws[0].length < 6);
  split.forEach(({ ws }) => counts.set(ws[0], (counts.get(ws[0]) ?? 0) + 1));
  const [prefix, n] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
  if (n < 3 || n < items.length * 0.7) return;
  for (const { item, ws } of split) if (ws[0] === prefix) withoutPrefix.set(item, ws.slice(1).join("_"));
}

/**
 * order_lines(order_id, order_line, order_sku): there `order` is no house prefix
 * on the id, it is another table. Run after both prefixes are dropped.
 */
function keepLinkNames(tables: Table[]): void {
  const names = new Set(tables.map((t) => base(plain(t))));
  for (const t of tables) for (const c of t.columns) {
    const stem = /^(.+)_id$/.exec(base(c.name))?.[1];
    if (stem && (linked(t, c) || (names.has(stem) && stem !== base(plain(t))))) withoutPrefix.delete(c);
  }
}

/** Adds to a map of lists. */
function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const at = map.get(key);
  if (at) at.push(value);
  else map.set(key, [value]);
}

const base = (name: string) => words(name).map(singular).join("_");
const has = (name: string, set: Set<string>) => words(name).some((w) => set.has(w));
const setOf = (s: string) => new Set(s.split(/\s+/));
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const human = (name: string) => words(name).join(" ");
/** `order_status` reads as "order statuses". */
const plural = (w: string) => (/(s|x|ch|sh)$/.test(w) ? `${w}es` : /[^aeiou]y$/.test(w) ? `${w.slice(0, -1)}ies` : `${w}s`);
const things = (t: Table) => words(plain(t)).map((w, i, all) => (i === all.length - 1 ? plural(singular(w)) : w)).join(" ");

function list(items: string[], joiner = "and", max = 4): string {
  const shown = items.length > max ? [...items.slice(0, max - 1), `${items.length - max + 1} more`] : items;
  return shown.length < 2 ? (shown[0] ?? "") : `${shown.slice(0, -1).join(", ")} ${joiner} ${shown[shown.length - 1]}`;
}

// ── Types ────────────────────────────────────────────────────────────────

/** Not `interval` or `int4range`, which only start the same way. */
const WHOLE = /^(small|big|tiny|medium)?(int(eger|\d)?|serial\d?)\b/;
type Family = "number" | "text" | "date" | "bool" | "uuid" | "json" | "other";

export function family(c: Column): Family {
  const t = c.type;
  if (c.values.length && !/int/.test(t)) return "text";
  if (/^(bool|tinyint ?\( ?1 ?\)|bit(\( ?1 ?\))?$)/.test(t)) return "bool";
  if (WHOLE.test(t) || /^(numeric|decimal|dec\b|real|float|double|money|number)/.test(t)) return "number";
  if (/^(date|time|year)/.test(t)) return "date";
  if (/^uuid/.test(t)) return "uuid";
  if (/^json/.test(t)) return "json";
  if (/char|text|^citext|^string/.test(t)) return "text";
  return "other";
}
const isWhole = (c: Column) => WHOLE.test(c.type);

// ── Fixes ────────────────────────────────────────────────────────────────

/** A backslash is only an ordinary character in some settings; E'…' reads the same in all of them. */
const sqlString = (s: string) => (s.includes("\\") ? "E" : "") + `'${s.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;

function ident(i: Ident, d: Dialect): string {
  if (!i.quoted) return i.name;
  return d === "mysql" ? `\`${i.name.replace(/`/g, "``")}\`` : `"${i.name.replace(/"/g, '""')}"`;
}
/** A change to make: the statement, or null when only words are safe. */
interface Step {
  sql: string | null;
  words: string;
}

/**
 * What a statement may carry. MySQL's settings change what a backslash and a
 * quote mean, and a MySQL schema can be made to look like Postgres, so names
 * are plain for both. Postgres text can have a backslash, thanks to E'…'.
 */
const canRun = (d: Dialect, names: (Ident | null)[], text = "") =>
  !CONTROL.test(text) && (d === "postgres" || !text.includes("\\")) && names.every((n) => !n || (/^[\p{L}\p{M}\p{N}_ -]+$/u.test(n.name) && !n.name.includes("--")));

const tableRef = (t: Table, d: Dialect) => (t.schema ? `${ident(t.schema, d)}.` : "") + ident(t.ident, d);

/** Text to add to the comment of a table, or of one of its columns. */
interface Note {
  t: Table;
  c?: Column;
  text: string;
}
const commentTable = (t: Table, text: string): Note => ({ t, text });
const commentColumn = (t: Table, c: Column, text: string): Note => ({ t, c, text });

/** A finding before its fix is written out: ready steps, or notes to go in a comment. */
type Draft = Omit<Finding, "fix" | "advice"> & { fix: (Step | Note)[] };

function commentSql({ t, c }: Note, text: string, d: Dialect): string | null {
  if (c) {
    if (!canRun(d, [t.schema, t.ident, c], text) || (d === "mysql" && c.definition === null)) return null;
    // MySQL has no COMMENT ON: MODIFY must repeat the whole definition or it is lost.
    return d === "mysql"
      ? `ALTER TABLE ${tableRef(t, d)} MODIFY COLUMN ${ident(c, d)} ${c.definition} COMMENT ${sqlString(text)};`
      : `COMMENT ON COLUMN ${tableRef(t, d)}.${ident(c, d)} IS ${sqlString(text)};`;
  }
  const full = t.comment ? `${t.comment.replace(/\.?$/, ".")} ${text}` : text;
  if (!canRun(d, [t.schema, t.ident], full)) return null;
  return d === "mysql" ? `ALTER TABLE ${tableRef(t, d)} COMMENT = ${sqlString(full)};` : `COMMENT ON TABLE ${tableRef(t, d)} IS ${sqlString(full)};`;
}

/**
 * Writes out every fix. A new comment replaces the old one, so all the notes
 * about one table or column go into one statement, repeated under each finding
 * it settles: pasting the fixes in any order never loses one.
 */
function writeFixes(drafts: Draft[], d: Dialect): Finding[] {
  const notes = new Map<Table | Column, Set<string>>();
  // "One row per …" opens a table's comment, so that rule goes first.
  for (const draft of [...drafts].sort((x, y) => Number(y.rule === "no-comments") - Number(x.rule === "no-comments"))) {
    for (const n of draft.fix) {
      if ("words" in n) continue;
      const key = n.c ?? n.t;
      notes.set(key, (notes.get(key) ?? new Set()).add(n.text));
    }
  }
  const step = (n: Step | Note): Step => {
    if ("words" in n) return n;
    const text = [...(notes.get(n.c ?? n.t) ?? [])].join(" ");
    return { sql: commentSql(n, text, d), words: `Add this to the comment on ${n.t.name}${n.c ? `.${n.c.name}` : ""}: ${text}` };
  };
  return drafts.map((draft) => {
    const steps = draft.fix.map(step);
    return {
      ...draft,
      fix: steps.flatMap((x) => x.sql ?? []).join("\n"),
      advice: steps.filter((x) => x.sql === null).map((x) => x.words),
    };
  });
}

// ── Rules ────────────────────────────────────────────────────────────────

const col = (t: Table, name: string) => t.columns.find((c) => c.name.toLowerCase() === name.toLowerCase());
const uncommented = (cs: Column[]) => cs.filter((c) => !c.comment);
const linked = (t: Table, c: Column) => t.foreignKeys.some((f) => f.columns.some((n) => n.toLowerCase() === c.name.toLowerCase()));
const mentions = (text: string, c: Column) => text.toLowerCase().includes(c.name.toLowerCase());

const COPY_WORDS = setOf("old new bak backup copy tmp temp legacy archive archived deprecated staging stg final orig original test current latest prev previous snapshot");
/** The name without the parts that mark a copy: `orders_old_2023` → `order`. */
const copyBase = (name: string) => {
  const kept = words(name).filter((w) => !COPY_WORDS.has(w) && !/^(v?\d+|\d+q\d|q\d)$/.test(w));
  return kept.map((w) => singular(w.replace(/\d+$/, ""))).join("_");
};
/** Columns so common that sharing them says nothing about two tables being copies. */
const EVERYWHERE = setOf("id uuid gid created updated modified deleted at on by date last update timestamp version name title description comment type status position sort order parent language note notes");

function lookalikes(tables: Table[]): Draft[] {
  const groups = new Map<string, Table[]>();
  for (const t of tables) {
    const key = copyBase(t.ident.name);
    if (key) push(groups, key, t);
  }
  const out: Draft[] = [];
  const seen = new Set<Table>();
  const add = (group: Table[], problem: string) => {
    if (group.every((t) => t.comment)) return;
    group.forEach((t) => seen.add(t));
    out.push({
      rule: "lookalike-tables",
      where: group.map((t) => ({ table: t.name })),
      problem,
      wrongAnswer: `“How many ${things(group[0])} do we have?” could count ${list(group.map((t) => t.name), "or")}, or add them together and count the same rows twice.`,
      fix: group
        .filter((t) => !t.comment)
        .map((t) => commentTable(t, `<Current, or an old copy? If old: Do not use. Use <table> instead.>`)),
    });
  };
  for (const group of groups.values()) {
    if (group.length > 1) add(group, `${list(group.map((t) => t.name))} share a name, and nothing says which one to use.`);
  }

  // Nearly the same columns under another name. Tables that share a word
  // (area_alias, artist_alias) are one shape used for different things, and so
  // is a shape three or more tables have; orders and orders_history are not.
  const shape = (t: Table) => new Set(t.columns.map((c) => base(plain(c))).filter((n) => !n.split("_").every((w) => EVERYWHERE.has(w))));
  const stem = (t: Table) => words(plain(t)).map(singular).filter((w) => !/^(hist|history|log)$/.test(w));
  const shapes = tables.map((t) => ({ t, cols: shape(t), stem: stem(t) })).filter((s) => s.cols.size >= 4);
  // Comparing every pair froze the tab on thousands of tables. Two that share 80%
  // of their columns must share one of the rarest 20% (plus one) of each.
  const uses = new Map<string, number>();
  for (const { cols } of shapes) for (const c of cols) uses.set(c, (uses.get(c) ?? 0) + 1);
  const rarest = (cols: Set<string>) =>
    [...cols].sort((x, y) => uses.get(x)! - uses.get(y)! || (x < y ? -1 : 1)).slice(0, Math.floor(cols.size * 0.2) + 1);
  const byColumn = new Map<string, typeof shapes>();
  for (const s of shapes) for (const c of rarest(s.cols)) push(byColumn, c, s);
  shapes.forEach((a) => {
    if (seen.has(a.t)) return;
    const twins: typeof shapes = [];
    const tried = new Set([a]);
    // ponytail: a rare column shared by over 200 tables is a house style, so only the first 200 are compared.
    for (const b of rarest(a.cols).flatMap((c) => byColumn.get(c)!.slice(0, 200))) {
      if (tried.has(b) || seen.has(b.t)) continue;
      tried.add(b);
      const both = [...a.cols].filter((c) => b.cols.has(c)).length;
      if (both / (a.cols.size + b.cols.size - both) >= 0.8) twins.push(b);
      if (twins.length > 1) return;
    }
    if (twins.length !== 1) return;
    const other = twins[0];
    if (a.stem.join() !== other.stem.join() && a.stem.some((w) => other.stem.includes(w))) return;
    add([a.t, other.t], `${a.t.name} and ${other.t.name} have almost the same columns under different names.`);
  });
  return out;
}

const CODE_WORDS = setOf("status state type kind stage phase priority severity tier flag mode role category class reason code cd sts stat typ");
/** Codes whose meaning is public (ISO, postal, HTTP…), or that are not categories at all. */
const KNOWN_CODES = setOf("country currency language lang locale zip postal post area region state province iso airport swift iban bic mime content media http html color colour bar qr sku product discount promo coupon voucher access auth verification invite referral source error exit file object data blood");

/** `reorder_level` is a quantity; `access_level` is a code. */
const CODED_LEVEL = setOf("access risk threat security permission visibility membership support education skill");
const LIFECYCLE = setOf("status state stage phase flag sts stat");

function codes(t: Table, tableNames: Set<string>): Draft[] {
  const isAddress = t.columns.some((c) => has(c.name, setOf("city zip postal zipcode postcode country")));
  return uncommented(t.columns).flatMap((c) => {
    const ws = words(plain(c));
    const last = ws[ws.length - 1];
    const before = ws.slice(0, -1);
    if (last === "level" ? !before.some((w) => CODED_LEVEL.has(w)) : !CODE_WORDS.has(last)) return [];
    if (linked(t, c) || t.primaryKey.includes(c.name) || before.some((w) => KNOWN_CODES.has(w))) return [];
    // `code` alone is usually an identifier; `status_code` is a code.
    if (["code", "cd"].includes(last) && !before.some((w) => CODE_WORDS.has(w))) return [];
    if (last === "state" && isAddress) return [];
    // artist.area_type holding an id of the area_type table is a link, not a code.
    if (tableNames.has(base(plain(c)))) return [];
    // Rails-style commentable_type + commentable_id names a table, not a code.
    if (last === "type" && before.length && col(t, c.name.replace(/type$/i, (m) => (m === "Type" ? "Id" : "id")))) return [];
    const fam = family(c);
    if (fam !== "number" && (fam !== "text" || last === "reason")) return [];
    // Values the schema spells out in words explain themselves; 'A' and '1' do not.
    if (c.values.length && !c.values.some((v) => v.length < 3)) return [];

    const shown = c.values.slice(0, 6);
    const label = ws.join(" ");
    const isNumber = fam === "number";
    const problem = c.values.length
      ? `${t.name}.${c.name} holds ${list(shown.map((v) => `'${v}'`), "or", 6)}, and nothing says what they mean.`
      : isNumber
        ? `${t.name}.${c.name} is a number, and nothing says what each number means.`
        : `${t.name}.${c.name} is text, and nothing lists the values it can hold.`;
    const wrongAnswer = LIFECYCLE.has(last)
      ? isNumber || c.values.length
        ? `“How many ${things(t)} are active?” makes AI guess which ${label} value means active. A wrong guess still returns a number.`
        : `“How many ${things(t)} are active?” may look for 'active' when the data says 'A' or 'Active', and the answer comes back as 0.`
      : isNumber || c.values.length
        ? `“Show ${things(t)} by ${label}” comes back as bare codes, or AI makes up a name for each one.`
        : `“Show ${things(t)} of one ${label}” makes AI guess how that value is spelled. A wrong spelling returns no rows.`;
    const meanings = (shown.length ? shown : isNumber ? ["1", "2"] : ["<value>", "<value>"]).map((v) => `${v} = <meaning>`).join(", ");
    return [{
      rule: "unexplained-codes" as const,
      where: [{ table: t.name, column: c.name }],
      problem,
      wrongAnswer,
      fix: [commentColumn(t, c, `${capital(label)}: ${meanings}.`)],
    }];
  });
}

function missingKeys(tables: Table[], d: Dialect): Draft[] {
  const keyless = tables.filter((t) => !t.primaryKey.length && !t.unique.length);
  const fix = (t: Table): Step => {
    const own = t.columns.find((c) => base(plain(c)) === "id") ?? t.columns.find((c) => base(plain(c)) === `${base(plain(t))}_id`);
    const links = t.columns.filter((c) => /_id$/.test(base(c.name)));
    const key = own ? [own] : links.length > 1 && links.length >= t.columns.length - 1 ? links : [];
    const unknown = "<the columns that are unique for each row>";
    return {
      sql: canRun(d, [t.schema, t.ident, ...key]) ? `ALTER TABLE ${tableRef(t, d)} ADD PRIMARY KEY (${key.map((c) => ident(c, d)).join(", ") || unknown});` : null,
      words: `Add a primary key to ${t.name} on ${key.map((c) => c.name).join(", ") || unknown}.`,
    };
  };
  const wrongAnswer = (t: Table) => `“How many ${things(t)} are there?” counts every row, so a row loaded twice is counted twice.`;
  // Some projects keep every key in a second file (MusicBrainz does).
  if (keyless.length > 2 && keyless.length === tables.length) {
    return [{
      rule: "missing-key",
      where: keyless.map((t) => ({ table: t.name })),
      problem: `None of the ${tables.length} tables has a primary key here. If your keys are in another file, paste that in too and check again.`,
      wrongAnswer: wrongAnswer(keyless[0]),
      fix: keyless.map((t) => fix(t)),
    }];
  }
  return keyless.map((t) => ({
    rule: "missing-key",
    where: [{ table: t.name }],
    problem: `${t.name} has no primary key and no unique column, so nothing stops the same row being there twice.`,
    wrongAnswer: wrongAnswer(t),
    fix: [fix(t)],
  }));
}

/** Another system's id (stripe_customer_id) is not a link to our own table. */
const OTHER_SYSTEMS = setOf("external ext remote stripe sentry github gitlab bitbucket google facebook twitter apple microsoft azure aws jira slack shopify paypal salesforce hubspot zendesk twilio intercom segment okta auth0 square xero quickbooks");

function missingLinks(tables: Table[], d: Dialect): Draft[] {
  const byBase = new Map<string, Table[]>();
  for (const t of tables) push(byBase, base(plain(t)), t);
  const byKey = new Map<string, Table[]>();
  for (const t of tables) {
    if (t.primaryKey.length !== 1) continue;
    push(byKey, base(t.primaryKey[0]), t);
  }
  const only = (ts: Table[] | undefined) => (ts?.length === 1 ? ts[0] : undefined);

  return tables.flatMap((t) =>
    uncommented(t.columns).flatMap((c) => {
      const name = base(plain(c));
      // `area_type integer` beside a table called area_type is a link without the _id;
      // a plural (`cat_pages`) is a count.
      const bareLink = !/(^|_)id$/.test(name) && words(plain(c)).join("_") === name && ["number", "uuid"].includes(family(c)) && byBase.has(name);
      if (!(bareLink || /._id$/.test(name)) || linked(t, c) || has(c.name, OTHER_SYSTEMS)) return [];
      const stem = name.replace(/_id$/, "").split("_");
      // billing_address_id → billing_address, then address.
      let target: Table | undefined;
      for (let i = 0; i < stem.length && !target; i++) target = only(byBase.get(stem.slice(i).join("_")));
      target ??= only(byKey.get(base(c.name)));
      if (!target || target === t || target.primaryKey.length !== 1) return [];
      const pk = col(target, target.primaryKey[0]);
      // An id of another type is another system's id (stripe_customer_id text), not a link.
      if (!pk || family(pk) !== family(c)) return [];
      // MySQL refuses a key between int and int unsigned, and MyISAM ignores keys: say it in a comment there.
      const width = (x: Column) => x.type.replace(/ ?\(.*?\)/, "");
      const canLink = d !== "mysql" || (width(pk) === width(c) && !t.ignoresForeignKeys && !target.ignoresForeignKeys);
      return [{
        rule: "missing-link" as const,
        where: [{ table: t.name, column: c.name }],
        problem: `${t.name}.${c.name} looks like a link to ${target.name}, but no foreign key says so.`,
        wrongAnswer: `“Show ${things(t)} by ${human(plain(target))}” leaves AI to guess the join. The wrong one can repeat rows, and then every total comes out too high.`,
        fix: [
          canLink
            ? {
                sql: canRun(d, [t.schema, t.ident, c, target.schema, target.ident, pk])
                  ? `ALTER TABLE ${tableRef(t, d)} ADD FOREIGN KEY (${ident(c, d)}) REFERENCES ${tableRef(target, d)} (${ident(pk, d)});`
                  : null,
                words: `Add a foreign key from ${t.name}.${c.name} to ${target.name}.${pk.name}.`,
              }
            : commentColumn(t, c, `Links to ${target.name}.${pk.name}.`),
        ],
      }];
    }),
  );
}

const DELETE_NAME = /^(is_|was_)?(soft_)?(deleted|archived|removed|discarded|trashed|voided)(_(at|on|date|time|flag|ts))?$|^(date|time)_(deleted|archived|removed)$|^(delete|deletion|archive)_(flag|date|time|at)$/;

function softDelete(t: Table): Draft[] {
  return uncommented(t.columns)
    .filter((c) => DELETE_NAME.test(words(plain(c)).join("_")) && ["date", "bool", "number"].includes(family(c)) && !mentions(t.comment, c))
    .slice(0, 1)
    .map((c) => ({
      rule: "soft-delete" as const,
      where: [{ table: t.name, column: c.name }],
      problem: `${t.name}.${c.name} marks rows as gone, but they are still in the table.`,
      wrongAnswer: `“How many ${things(t)} do we have?” counts the ones marked in ${c.name} too, so the number is too high.`,
      fix: [commentColumn(t, c, `Set when the row is ${words(c.name).find((w) => /ed$/.test(w)) ?? "deleted"}. Leave these rows out of every count and total unless the question asks for them.`)],
    }));
}

const BOOKKEEPING_DATE = setOf("updated update modified modify changed change edited deleted removed archived synced sync imported loaded login seen birth birthday dob expires expiry expiration expire end until valid from to start reset token last ended revoked verification verified retry next auto process contacted confirm");

function severalDates(t: Table): Draft[] {
  const dates = uncommented(t.columns).filter((c) => family(c) === "date" && !/^(time\b(?!stamp)|year)/.test(c.type) && !has(c.name, BOOKKEEPING_DATE));
  if (dates.length < 2 || dates.some((c) => mentions(t.comment, c))) return [];
  const names = dates.map((c) => c.name);
  const main = dates.find((c) => !has(c.name, setOf("created inserted"))) ?? dates[0];
  return [{
    rule: "several-dates",
    where: names.map((column) => ({ table: t.name, column })),
    problem: `${t.name} has ${dates.length} dates (${list(names)}), and nothing says which one to use by default.`,
    wrongAnswer: `“${capital(things(t))} last month” could use ${list(names, "or")}. Each gives a different number.`,
    fix: [commentTable(t, `For questions about when, use <${main.name}> unless another date is named.`)],
  }];
}

const TOTAL_WORDS = setOf("amount amt total subtotal net gross revenue sales grand turnover paid due");
const PRICE_WORDS = setOf("price");
/** Tax and discount are left out: they are as often a rate (0.15) as an amount. */
const MONEY_WORDS = setOf("amount amt total subtotal revenue sales price cost fee fees balance salary wage payment refund budget spend charge turnover profit");
/** A total or price of something that is not money, or a share of it. */
const NOT_MONEY = setOf("count cnt qty quantity items item number num rows users user points hours minutes seconds days time duration views score size bytes weight units stock pct percent percentage rating id type status code method date at votes likes orders distance capacity seats rooms page pages exchange conversion interest tax_rate name desc description note frequency area by currency text label usage visits sessions uses used edits limit max min login logins attempts");
/** `tax_amount` and `shipping_total` say what they are; `amount` and `total` do not. */
const SAYS_WHICH = setOf("tax discount shipping delivery fee fees refund refunded tip freight insurance deposit commission vat gst handling credit");
/** A whole-number `total` is as often a count, unless the table is about money. */
const MONEY_TABLE = setOf("order orders invoice invoices payment payments transaction transactions refund refunds sale sales purchase purchases subscription subscriptions bill bills charge charges payout payouts expense expenses");
const isMoney = (t: Table, c: Column) =>
  /^money/.test(c.type) ||
  (numeric(c) && has(c.name, MONEY_WORDS) && (!isWhole(c) || !words(plain(c)).every((w) => ["amount", "amt", "total"].includes(w)) || has(t.ident.name, MONEY_TABLE)));
const numeric = (c: Column) => family(c) === "number" && !has(c.name, NOT_MONEY);

function severalAmounts(t: Table): Draft[] {
  const pick = (set: Set<string>) => uncommented(t.columns).filter((c) => numeric(c) && has(c.name, set) && !has(c.name, SAYS_WHICH));
  const totals = pick(TOTAL_WORDS);
  const amounts = totals.length > 1 ? totals : pick(PRICE_WORDS);
  if (amounts.length < 2 || amounts.some((c) => mentions(t.comment, c))) return [];
  const names = amounts.map((c) => c.name);
  const ask = amounts === totals ? `“What was the total for ${things(t)}?”` : `“What is the average price?”`;
  return [{
    rule: "several-amounts",
    where: names.map((column) => ({ table: t.name, column })),
    problem: `${t.name} has ${amounts.length} amounts (${list(names)}), and nothing says how they differ.`,
    wrongAnswer: `${ask} could use ${list(names, "or")}, and the answer won't say it had a choice.`,
    fix: amounts.map((c) => commentColumn(t, c, `<What this includes: before or after tax, discount and shipping>.`)),
  }];
}

const GENERIC_NAME = setOf("id uuid value val data content key name result details meta metadata payload config settings options position sort order body note notes description default version");

function manyMeanings(tables: Table[]): Draft[] {
  const byName = new Map<string, { t: Table; c: Column }[]>();
  for (const t of tables) for (const c of t.columns) {
    const key = words(c.name).join("_");
    if (key && !GENERIC_NAME.has(key)) push(byName, key, { t, c });
  }
  const out: Draft[] = [];
  for (const uses of byName.values()) {
    const kinds = new Map<Family, { t: Table; c: Column }>();
    for (const u of uses) {
      const f = family(u.c);
      if (!u.c.comment && f !== "other" && f !== "json" && !kinds.has(f)) kinds.set(f, u);
    }
    // 0/1 stored as a number in one table and a boolean in another is the same fact.
    if (kinds.has("bool")) kinds.delete("number");
    if (kinds.size < 2) continue;
    const picked = [...kinds.values()];
    const name = picked[0].c.name;
    const isId = /(^|_)id$/.test(words(name).join("_"));
    const described = [...kinds].map(([f, u]) => `${KIND[f]} in ${u.t.name}`);
    out.push({
      rule: "one-name-many-meanings",
      where: picked.map((u) => ({ table: u.t.name, column: u.c.name })),
      problem: `${name} is ${list(described)}.`,
      wrongAnswer: isId
        ? `Joining ${list(picked.map((u) => u.t.name))} on ${name} either fails or matches almost nothing, and a total over that join comes back too low.`
        : `A filter that is right for ${picked[0].t.name}.${name} gets reused on ${picked[1].t.name}.${name}, where it means something else.`,
      fix: picked.map((u) => commentColumn(u.t, u.c, `<What ${name} means in ${u.t.ident.name}>.`)),
    });
  }
  // Key/value tables: one column holds a different fact on every row.
  for (const t of tables) {
    const k = t.columns.find((c) => /(^|_)(key|attribute|attribute_name|field|field_name|option_name|property)$/.test(words(c.name).join("_")) && family(c) === "text");
    const v = t.columns.find((c) => /(^|_)(value|val)$/.test(words(c.name).join("_")) && family(c) === "text");
    if (!k || !v || v.comment || t.comment || t.columns.length > 8) continue;
    out.push({
      rule: "one-name-many-meanings",
      where: [{ table: t.name, column: v.name }],
      problem: `${t.name}.${v.name} holds a different fact on every row, depending on ${k.name}.`,
      wrongAnswer: `A question about any fact kept here finds no column with that name, so AI picks a similar column in another table or guesses a ${k.name}.`,
      fix: [commentColumn(t, v, `Meaning depends on ${k.name}. ${k.name} = <key> holds <fact and unit>; ${k.name} = <key> holds <fact and unit>.`)],
    });
  }
  return out;
}
const KIND: Record<Family, string> = { number: "a number", text: "text", date: "a date", bool: "yes/no", uuid: "a UUID", json: "JSON", other: "another type" };

/** Short forms with two everyday readings. Ones a model reads right (qty, amt, desc) are left out. */
const TWO_READINGS = new Map<string, [string, string]>(Object.entries({
  inv: ["invoice", "inventory"], rev: ["revenue", "revision"], cnt: ["count", "contact"], exp: ["expense", "expiry"],
  st: ["street", "status"], pos: ["position", "point of sale"], cur: ["current", "currency"], curr: ["current", "currency"],
  acc: ["account", "accuracy"], comp: ["company", "compensation"], res: ["result", "reservation"], disc: ["discount", "discontinued"],
  trans: ["transaction", "transfer"], prod: ["product", "production"], rep: ["sales rep", "report"],
  reg: ["region", "registration"], est: ["estimate", "established"], adj: ["adjustment", "adjusted"], con: ["contract", "contact"],
  ord: ["order", "ordinal"], sup: ["supplier", "supervisor"], mod: ["modified", "model"], pr: ["price", "priority"],
  sts: ["status", "statistics"], stat: ["status", "statistic"], ret: ["return", "retention"],
  cons: ["consumption", "consignment"], proc: ["process", "procedure"], op: ["operation", "operator"], sec: ["second", "section"],
  cl: ["class", "client"], ct: ["count", "category"], div: ["division", "dividend"],
}));
/** No vowels, but a model reads them right. */
const KNOWN_SHORT = setOf("mcp llm dsn vpc ml ff lfs cvss cvs dvcs svn txn mkt mpn pk fk url html css http https sql pdf csv xml sms ssn gps vpn dns tcp ssl tls ssh lng lat utc gmt usd gbp hr hrs mb kb gb tb qr npm jwt qty msg img src txt pct tz dt ts nr nbr no num db ip mac ftp rgb cvv cv pwd png jpg jpeg gif svg md mp3 wp cms crm ph fx vs yr mth wk dy hh mm ss min max avg std ctr cpc cpm ltv kpi btc rss gst vat pct hs ms km kg cm lb lbs sq ft gl dx tx rx sso cc bcc my by dob pct prv nxt fk1 dst ttl md5 sha sha1 sha256 crc s3 x y z lft rgt tmp stg cfg ctx cmd str ptr cb fn rpm mph kwh nps sla csr hq pg grp mgr dept brd cntr crt pkg pkgs rcv cdn crc32 cta dpt hls mp4 mpaa nft gtm tcs dns ptz tld www bg fg hd ld dvd cd rds aws gcp sdk ssd hdd cpu gpu ram pc tv sf nsfw ssr spf dkim dmarc smtp imap ldap pgp gpg wbs");
const NUMBERED = /^(col|column|field|fld|attr|attribute|val|value|custom|extra|misc|udf|flex|text|char|param|prop|c|f|x|var|spare|reserved|other|data|ref|user_defined|custom_field)_?\d+$/;

/** Why a name is unclear, and the part to blame (columns sharing it are one finding). */
function unclear(name: string, near: string, vocabulary: Set<string>): { part: string; says: string; two?: [string, string] } | null {
  const ws = words(name);
  if (NUMBERED.test(ws.join("_"))) return { part: "#", says: "a number where the meaning should be" };
  if (name.length === 1 && !/^[xyz]$/i.test(name)) return { part: name, says: "only one letter" };
  const nearWords = words(near);
  for (const w of ws) {
    const two = TWO_READINGS.get(w);
    if (two) {
      // inv_no inside invoices is clear, and so is rev_id where only revisions exist.
      const settled = nearWords.some((n) => n !== w && n.startsWith(w)) || two.filter((x) => vocabulary.has(x)).length === 1;
      if (!settled) return { part: w, says: `“${w}”, which could mean ${two[0]} or ${two[1]}`, two };
    } else if (/^[a-z]{2,7}$/.test(w) && !/[aeiouy]/.test(w) && !KNOWN_SHORT.has(w)) {
      return { part: w, says: `the short form “${w}”, which nothing explains` };
    }
  }
  return null;
}

function unclearNames(t: Table, vocabulary: Set<string>): Draft[] {
  const out: Draft[] = [];
  const why = t.comment ? null : unclear(plain(t), "", vocabulary);
  if (why) {
    out.push({
      rule: "unclear-names",
      where: [{ table: t.name }],
      problem: `The table name ${t.name} has ${why.says}.`,
      wrongAnswer: `AI skips ${t.name} when it is the right table, or uses it for a question it can't answer.`,
      fix: [commentTable(t, `Full name: <what ${plain(t)} stands for>.`)],
    });
  }
  const groups = new Map<string, { why: NonNullable<typeof why>; cols: Column[] }>();
  for (const c of uncommented(t.columns)) {
    const reason = linked(t, c) ? null : unclear(plain(c), plain(t), vocabulary);
    if (!reason) continue;
    const group = groups.get(reason.part) ?? { why: reason, cols: [] };
    group.cols.push(c);
    groups.set(reason.part, group);
  }
  for (const { why: reason, cols } of groups.values()) {
    const names = list(cols.map((c) => c.name));
    out.push({
      rule: "unclear-names",
      where: cols.map((c) => ({ table: t.name, column: c.name })),
      problem: `${cols.length === 1 ? `${t.name}.${names}` : `${t.name}: ${names}`} ${cols.length === 1 ? "has" : "have"} ${reason.says}.`,
      wrongAnswer: reason.two
        ? `A question about ${reason.two[0]} may use ${cols[0].name} when it holds ${reason.two[1]}, or the other way round.`
        : `A question about what ${cols[0].name} holds gets “no such data”, or a guess from a column with a clearer name.`,
      fix: cols.map((c) => commentColumn(t, c, `<What ${c.name} stands for, in full>.`)),
    });
  }
  return out;
}

const CURRENCY_NAME = /currency|(^|_)(usd|eur|gbp|inr|jpy|cad|aud|chf|cny|cents|minor|pence|paise|ccy)(_|$)/;

const askAbout = (c: Column) =>
  has(c.name, PRICE_WORDS) ? `“What is the average ${human(plain(c))}?”` : `“What was the ${/total/i.test(c.name) ? "" : "total "}${human(plain(c))}?”`;

function moneyNoCurrency(tables: Table[]): Draft[] {
  const namesIt = (t: Table) => /currency|\b(usd|eur|gbp|inr|dollars?|euros?|cents|rupees?)\b/i.test(t.comment) || t.columns.some((c) => CURRENCY_NAME.test(words(c.name).join("_")));
  // Bare names first, so a full name wins over the same bare name elsewhere.
  const byName = new Map([...tables.map((t) => [t.ident.name.toLowerCase(), t] as const), ...tables.map((t) => [t.name.toLowerCase(), t] as const)]);
  const find = (name: string) => byName.get(name.toLowerCase()) ?? byName.get(name.toLowerCase().split(".").pop()!);
  return tables.flatMap((t) => {
    const money = uncommented(t.columns).filter((c) => isMoney(t, c));
    // order_items gets its currency from orders.
    if (!money.length || namesIt(t) || t.foreignKeys.some((f) => { const o = find(f.refTable); return !!o && namesIt(o); })) return [];
    const whole = money.filter(isWhole);
    const names = money.map((c) => c.name);
    return [{
      rule: "money-no-currency" as const,
      where: names.map((column) => ({ table: t.name, column })),
      problem: `${t.name} keeps money in ${list(names)}, and nothing gives the currency${whole.length ? ` or says if ${list(whole.map((c) => c.name))} is in cents` : ""}.`,
      wrongAnswer: whole.length
        ? `${askAbout(whole[0])} is 100 times too high if the column is in cents.`
        : `${askAbout(money[0])} mixes different currencies into one number, or shows the wrong symbol.`,
      fix: money.map((c) => commentColumn(t, c, `Amount in <currency, for example USD>${isWhole(c) ? ", in <whole units or cents>" : ""}.`)),
    }];
  });
}

function noComments(tables: Table[]): Draft[] {
  const bare = tables.filter((t) => !t.comment);
  if (!bare.length) return [];
  const all = bare.length === tables.length;
  return [{
    rule: "no-comments",
    where: bare.map((t) => ({ table: t.name })),
    problem: tables.length === 1 ? "The table has no description." : all ? `None of the ${tables.length} tables has a description.` : `${bare.length} of ${tables.length} tables have no description.`,
    wrongAnswer: `“How many ${things(bare[0])} do we have?” counts the rows of ${bare[0].name}. If a row there is something else, the count is wrong and looks right.`,
    fix: bare.map((t) => commentTable(t, `One row per <what one row is>.`)),
  }];
}

// ── Score ────────────────────────────────────────────────────────────────

/** Every table starts at 100 and loses each rule's points once; the score is the average. */
function scoreOf(tables: Table[], findings: Finding[]): number {
  const hits = new Map(tables.map((t) => [t.name, new Set<RuleId>()]));
  for (const f of findings) for (const w of f.where) hits.get(w.table)?.add(f.rule);
  const total = tables.reduce((sum, t) => {
    const lost = [...hits.get(t.name)!].reduce((n, r) => n + RULES[r].points, 0);
    return sum + Math.max(0, 100 - lost);
  }, 0);
  return Math.round(total / tables.length);
}

export function bandOf(score: number): Report["band"] {
  return score >= 90 ? "Clear" : score >= 60 ? "Some traps" : "Easy to misread";
}

export function checkSchema(sql: string, dialect: Dialect | "auto" = "auto"): CheckResult {
  const parsed = parseSchema(sql, dialect);
  return parsed.error === null ? { ok: true, report: reportOn(parsed) } : { ok: false, error: parsed.error, unread: parsed.unread };
}

/** The rules on tables already read. */
export function reportOn(parsed: ParsedSchema): Report {
  const { tables, dialect: d } = parsed;
  dropSharedPrefix(tables.map((item) => ({ item, name: item.ident.name })));
  for (const t of tables) dropSharedPrefix(t.columns.map((item) => ({ item, name: item.name })));
  keepLinkNames(tables);
  const tableNames = new Set(tables.map((t) => base(plain(t))));
  const vocabulary = new Set(tables.flatMap((t) => [t.ident.name, ...t.columns.map((c) => c.name)]).flatMap((n) => words(n).map(singular)));
  const each = (rule: (t: Table) => Draft[]) => tables.flatMap(rule);
  const findings = writeFixes([
    ...lookalikes(tables),
    ...tables.flatMap((t) => codes(t, tableNames)),
    ...missingKeys(tables, d),
    ...missingLinks(tables, d),
    ...each(softDelete),
    ...each(severalDates),
    ...each(severalAmounts),
    ...manyMeanings(tables),
    ...tables.flatMap((t) => unclearNames(t, vocabulary)),
    ...moneyNoCurrency(tables),
    ...noComments(tables),
  ], d);
  const score = scoreOf(tables, findings);
  return {
    dialect: d,
    score,
    band: bandOf(score),
    tables: tables.length,
    columns: tables.reduce((n, t) => n + t.columns.length, 0),
    findings,
    unread: parsed.unread,
  };
}

/** The result as text to share. Leaves out every table and column name unless asked. */
export function summaryText(r: Report, url: string, withNames = false): string {
  const count = (id: RuleId) => r.findings.filter((f) => f.rule === id).reduce((n, f) => n + (id === "no-comments" ? f.where.length : 1), 0);
  const lines = (Object.keys(RULES) as RuleId[]).filter(count).map((id) => {
    const names = withNames
      ? `: ${[...new Set(r.findings.filter((f) => f.rule === id).flatMap((f) => f.where.map((w) => (w.column ? `${w.table}.${w.column}` : w.table))))].join(", ")}`
      : "";
    return `- ${RULES[id].title} (${count(id)})${names}`;
  });
  return [
    `AI schema check: ${r.score}/100, ${r.band.toLowerCase()}`,
    `${r.dialect === "mysql" ? "MySQL" : "Postgres"}, ${r.tables} ${r.tables === 1 ? "table" : "tables"}, ${r.columns} columns`,
    ...(r.unread.length ? [`${r.unread.length} more could not be read and are not in the score`] : []),
    ...(lines.length ? ["", ...lines] : ["", "No problems found."]),
    "",
    `Check yours: ${url}`,
  ].join("\n");
}
