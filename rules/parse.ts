/**
 * Reads pasted `CREATE TABLE` text (Postgres or MySQL) into tables and columns.
 *
 * Runs in the browser for the public /schema-checker/ page. It understands what
 * `pg_dump --schema-only` and `mysqldump --no-data` write, where keys and
 * comments arrive in later ALTER TABLE / COMMENT ON statements, and a run of
 * migrations, where later files drop, rename and retype. It is not a full SQL
 * parser: a table it cannot read goes in `unread` with the reason, and is never
 * guessed at.
 *
 * factql-schema-check (the pull request check) carries a copy of this file and
 * of rules.ts. Change them here, then run its build, so the two always agree.
 */

export type Dialect = "postgres" | "mysql";

export interface Ident {
  name: string;
  quoted: boolean;
}

export interface ForeignKey {
  columns: string[];
  /** Table named in REFERENCES, as written (may carry a schema). */
  refTable: string;
}

export interface Column extends Ident {
  /** Lowercased type as written, e.g. `character varying(20)`. */
  type: string;
  /** Allowed values from an ENUM or a CHECK, when the schema states them. */
  values: string[];
  comment: string;
  /**
   * The definition without keys or comment: what MySQL's MODIFY COLUMN must
   * repeat. Null when the text is not plain enough to copy into a statement.
   */
  definition: string | null;
}

export interface Table {
  schema: Ident | null;
  ident: Ident;
  /** `schema.name` or `name`, for display. */
  name: string;
  columns: Column[];
  primaryKey: string[];
  unique: string[][];
  foreignKeys: ForeignKey[];
  comment: string;
  /** MyISAM accepts a foreign key and ignores it. */
  ignoresForeignKeys: boolean;
}

export interface Unread {
  name: string;
  reason: string;
  /** Which input it is in, when several files were given. */
  file?: number;
}

/** A name that a later statement took away. */
export interface Change {
  action: "drop" | "rename";
  table: string;
  /** Null when it is the table itself. */
  column: string | null;
  to: string | null;
  /** False when the table's CREATE TABLE was not in the text. */
  known: boolean;
}

export interface ParsedSchema {
  dialect: Dialect;
  tables: Table[];
  unread: Unread[];
  /** Drops and renames, in the order they ran. */
  changes: Change[];
  /** Statements that change a table but were not applied, so the result may be incomplete. */
  skipped: Unread[];
  /** Set when nothing can be scored; the message to show the visitor. */
  error: string | null;
}

/** Definitions of thousands of tables fit in this; a dump that carries its rows does not. */
export const MAX_CHARS = 3_000_000;

type Kind = "word" | "quoted" | "string" | "punct";
interface Token {
  kind: Kind;
  /** Lowercased for words, unescaped for strings and quoted names. */
  text: string;
  start: number;
  end: number;
  /** Where the next token starts: the text between them is spaces and comments. */
  next: number;
}

const WORD = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*/y;
const NUMBER = /\d+(?:\.\d+)?/y;
const DOLLAR = /\$(?:[A-Za-z_]\w*)?\$/y;
/** Backslash escapes that are not just the next character (MySQL strings, Postgres E'…'). */
const ESCAPES = new Map([["n", "\n"], ["r", "\r"], ["t", "\t"], ["b", "\b"], ["0", ""], ["Z", ""], ["%", "\\%"], ["_", "\\_"]]);
/** A table that starts a line or a statement: used to name the ones a stray quote swallowed. */
const HIDDEN_TABLE = /(?:^|;)[ \t]*create\s+(?:(?:temporary|temp|unlogged)\s+)?table\s+(?:if\s+not\s+exists\s+)?([^\s(;]+)/gim;

/** A control character other than tab and line ends: pasted at a prompt, ^U erases the line before it. */
export const CONTROL = /[^\P{Cc}\t\n\r]/u;

/**
 * Whether a definition, exactly as pasted, may go into a statement we offer to
 * copy: words, numbers, plain 'strings', and one level of (brackets). MySQL's
 * reading of the rest depends on its settings and version, and a difference
 * from ours would run as SQL, so nothing else is allowed and nothing is
 * interpreted. Comments count as text: `/*!80003 SRID 4326 *\/` is an option.
 */
function isPlain(raw: string): boolean {
  if (/["#$;`\\]|--|\/\*/.test(raw) || CONTROL.test(raw)) return false;
  const bare = raw.replace(/'[^']*'/g, "0").replace(/\([ \t\r\n\d.,-]*\)/g, " ");
  return /^[A-Za-z\d_ \t\r\n.-]*$/.test(bare);
}

/** Drops the parts of a dump that are not SQL statements: row data, psql commands, trigger bodies. */
function stripDumpNoise(sql: string): string {
  return sql
    .replace(/^COPY\s[^;\n]*\sFROM\s+stdin;[^\n]*\n[\s\S]*?^\\\.\s*$/gim, "")
    .replace(/^DELIMITER\s+(?!;\s*$)\S+[\s\S]*?(?:^DELIMITER\s+;\s*$|$(?![\s\S]))/gim, "")
    .replace(/^\\[^\n]*$/gm, "");
}

function tokenize(sql: string, mysql: boolean): { tokens: Token[]; unread: Unread[] } {
  // MySQL reads "x" as a string, unless the dump uses "x" for names (ANSI_QUOTES).
  const doubleQuoteIsString = mysql && sql.includes("`");
  const out: Omit<Token, "next">[] = [];
  const unread: Unread[] = [];
  const n = sql.length;
  let i = 0;

  /**
   * One missing quote mark turns the tables after it into text. Name them, so
   * they are never left out in silence.
   */
  let line = 1;
  let counted = 0; // how far `line` has got: reports come in order, so nothing is counted twice
  const report = (from: number, end: number, what: string, closed: boolean) => {
    const hidden = [...sql.slice(from, end).matchAll(HIDDEN_TABLE)].map((m) => m[1].replace(/["`]/g, ""));
    if (closed && !hidden.length) return;
    for (let at = sql.indexOf("\n", counted); at >= 0 && at < from; at = sql.indexOf("\n", at + 1)) {
      line += 1;
      counted = at + 1;
    }
    const why = closed ? `opened on line ${line}` : `opened on line ${line} and never closed`;
    if (hidden.length) hidden.forEach((name) => unread.push({ name, reason: `it is inside a ${what} ${why}` }));
    else unread.push({ name: `line ${line} to the end`, reason: `a ${what} is ${why}` });
  };

  /** Reads to the closing quote; a doubled quote is one literal quote. */
  const readQuoted = (from: number, quote: string, backslash: boolean): { text: string; end: number } => {
    let text = "";
    let j = from + 1;
    while (j < n) {
      const c = sql[j];
      if (backslash && c === "\\" && j + 1 < n) {
        text += ESCAPES.get(sql[j + 1]) ?? sql[j + 1];
        j += 2;
      } else if (c === quote) {
        if (sql[j + 1] !== quote) {
          report(from, j + 1, "quote", true);
          return { text, end: j + 1 };
        }
        text += quote;
        j += 2;
      } else {
        text += c;
        j += 1;
      }
    }
    report(from, n, "quote", false);
    return { text, end: n };
  };

  while (i < n) {
    const c = sql[i];
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (c === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    // MySQL's `# comment`; in Postgres `#` is only ever an operator (`#>`, `#-`).
    if (c === "#" && (mysql || !/[>\-#=]/.test(sql[i + 1] ?? ""))) {
      const nl = sql.indexOf("\n", i);
      i = nl < 0 ? n : nl + 1;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      const close = sql.indexOf("*/", i + 2);
      if (close < 0) report(i, n, "comment", false);
      i = close < 0 ? n : close + 2;
      continue;
    }
    if (c === "'") {
      const prev = out[out.length - 1];
      const escapeString = !!prev && prev.end === i && prev.text === "e";
      const { text, end } = readQuoted(i, "'", mysql || escapeString);
      out.push({ kind: "string", text, start: i, end });
      i = end;
      continue;
    }
    if (c === '"' && doubleQuoteIsString) {
      const { text, end } = readQuoted(i, c, true);
      out.push({ kind: "string", text, start: i, end });
      i = end;
      continue;
    }
    if (c === '"' || c === "`") {
      const { text, end } = readQuoted(i, c, false);
      out.push({ kind: "quoted", text, start: i, end });
      i = end;
      continue;
    }
    if (c === "$") {
      DOLLAR.lastIndex = i;
      const tag = DOLLAR.exec(sql)?.[0];
      if (tag) {
        const close = sql.indexOf(tag, i + tag.length);
        if (close < 0) report(i, n, `${tag} quote`, false);
        const end = close < 0 ? n : close + tag.length;
        out.push({ kind: "string", text: "", start: i, end });
        i = end;
        continue;
      }
    }
    WORD.lastIndex = i;
    const word = WORD.exec(sql)?.[0];
    if (word) {
      out.push({ kind: "word", text: word.toLowerCase(), start: i, end: i + word.length });
      i += word.length;
      continue;
    }
    NUMBER.lastIndex = i;
    const num = NUMBER.exec(sql)?.[0];
    const text = num ?? c;
    out.push({ kind: "punct", text, start: i, end: i + text.length });
    i += text.length;
  }
  return { tokens: out.map((t, at) => ({ ...t, next: out[at + 1]?.start ?? n })), unread };
}

const isWord = (t: Token | undefined, ...words: string[]) => t?.kind === "word" && words.includes(t.text);
const isPunct = (t: Token | undefined, p: string) => t?.kind === "punct" && t.text === p;
const isName = (t: Token | undefined) => t?.kind === "word" || t?.kind === "quoted";

/** Splits on `;`, and before a new CREATE / ALTER TABLE / COMMENT ON when the `;` was left out. */
function statements(tokens: Token[]): Token[][] {
  const out: Token[][] = [];
  let cur: Token[] = [];
  let depth = 0;
  const flush = () => {
    if (cur.length) out.push(cur);
    cur = [];
    depth = 0;
  };
  tokens.forEach((t, i) => {
    if (isPunct(t, ";")) return flush();
    const next = tokens[i + 1];
    const starts =
      (isWord(t, "create") && isWord(next, "table", "type", "temporary", "temp", "unlogged", "index", "unique", "view")) ||
      (isWord(t, "alter") && isWord(next, "table")) ||
      (isWord(t, "comment") && isWord(next, "on"));
    if (starts && cur.length && (depth <= 0 || isWord(t, "create"))) flush();
    if (isPunct(t, "(")) depth += 1;
    if (isPunct(t, ")")) depth -= 1;
    cur.push(t);
  });
  flush();
  return out;
}

/** Index just past the bracket that closes the one at `open`, or -1. */
function closeOf(tokens: Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (isPunct(tokens[i], "(")) depth += 1;
    else if (isPunct(tokens[i], ")") && --depth === 0) return i + 1;
  }
  return -1;
}

function splitCommas(tokens: Token[]): Token[][] {
  const out: Token[][] = [[]];
  let depth = 0;
  for (const t of tokens) {
    if (isPunct(t, "(") || isPunct(t, "[")) depth += 1;
    if (isPunct(t, ")") || isPunct(t, "]")) depth -= 1;
    if (depth === 0 && isPunct(t, ",")) out.push([]);
    else out[out.length - 1].push(t);
  }
  return out.filter((p) => p.length > 0);
}

/** `ADD COLUMN a int AFTER b`: where the column goes is not part of its definition. */
function withoutPlace(item: Token[]): Token[] {
  if (item.length > 2 && isWord(item[item.length - 1], "first")) return item.slice(0, -1);
  if (item.length > 3 && isWord(item[item.length - 2], "after")) return item.slice(0, -2);
  return item;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const TABLE_CONSTRAINT = ["constraint", "unique", "check"];
const TYPE_END = new Set([
  "not", "null", "default", "primary", "unique", "references", "check", "constraint", "collate", "comment",
  "auto_increment", "generated", "as", "on", "key", "storage", "compression", "invisible", "visible", "virtual", "stored", "charset",
]);

class Reader {
  tables = new Map<string, Table>();
  unread: Unread[] = [];
  /** Partition → its parent. The same rows, so not tables a question is about. */
  partitions = new Map<string, string>();
  enums = new Map<string, string[]>();
  created = 0;
  changes: Change[] = [];
  skipped: Unread[] = [];
  /** How to take back a key or a CHECK that a migration drops by name. */
  private named: { table: Table; name: string; undo: () => void }[] = [];
  private sql = "";

  /** A dotted name at `i`; returns its parts and the index after it. */
  private nameAt(ts: Token[], i: number): { parts: Ident[]; next: number } | null {
    const parts: Ident[] = [];
    let j = i;
    while (isName(ts[j])) {
      const t = ts[j];
      parts.push({ name: t.kind === "word" ? this.sql.slice(t.start, t.end) : t.text, quoted: t.kind === "quoted" });
      j += 1;
      if (!isPunct(ts[j], ".")) break;
      j += 1;
    }
    return parts.length ? { parts, next: j } : null;
  }

  private nameList(ts: Token[], open: number): string[] {
    const end = closeOf(ts, open);
    if (!isPunct(ts[open], "(") || end < 0) return [];
    return splitCommas(ts.slice(open + 1, end - 1))
      .map((p) => this.nameAt(p, 0)?.parts[0].name ?? "")
      .filter(Boolean);
  }

  find(name: string): Table | undefined {
    const key = name.toLowerCase();
    const exact = this.tables.get(key);
    if (exact) return exact;
    const last = key.split(".").pop();
    const hits = [...this.tables.values()].filter((t) => t.ident.name.toLowerCase() === last);
    return hits.length === 1 || !key.includes(".") ? hits[0] : undefined;
  }

  read(ts: Token[], sql: string): void {
    this.sql = sql;
    if (isWord(ts[0], "do", "call", "execute")) {
      this.skipped.push({ name: `${ts[0].text.toUpperCase()} statement`, reason: "it runs code, and this check never runs anything" });
    } else if (isWord(ts[0], "drop")) this.drop(ts);
    else if (isWord(ts[0], "rename") && isWord(ts[1], "table")) this.renameTables(ts);
    else if (isWord(ts[0], "alter") && isWord(ts[1], "type")) this.alterType(ts);
    else if (isWord(ts[0], "create")) {
      const at = ts.findIndex((t, i) => i < 5 && t.kind === "word" && ["table", "type", "index"].includes(t.text));
      if (isWord(ts[at], "table")) this.createTable(ts, at + 1);
      else if (isWord(ts[at], "type")) this.createType(ts, at + 1);
      else if (isWord(ts[at], "index") && isWord(ts[1], "unique")) this.uniqueIndex(ts);
    } else if (isWord(ts[0], "alter") && isWord(ts[1], "table")) this.alterTable(ts);
    else if (isWord(ts[0], "comment") && isWord(ts[1], "on")) this.commentOn(ts);
  }

  private createType(ts: Token[], i: number): void {
    const name = this.nameAt(ts, i);
    if (!name || !isWord(ts[name.next], "as") || !isWord(ts[name.next + 1], "enum")) return;
    const values = ts.slice(name.next).filter((t) => t.kind === "string").map((t) => t.text);
    this.enums.set(name.parts[name.parts.length - 1].name.toLowerCase(), values);
  }

  private uniqueIndex(ts: Token[]): void {
    const on = ts.findIndex((t) => isWord(t, "on"));
    const name = this.nameAt(ts, isWord(ts[on + 1], "only") ? on + 2 : on + 1);
    // A partial index (WHERE ...) does not make the column unique.
    if (on < 0 || !name || ts.some((t) => isWord(t, "where"))) return;
    const open = ts.findIndex((t, i) => i >= name.next && isPunct(t, "("));
    const table = this.find(this.dotted(name));
    if (open > 0 && table) this.addUnique(table, this.nameList(ts, open), this.nameAt(ts, on - 1)?.parts[0].name);
  }

  private createTable(ts: Token[], start: number): void {
    let i = start;
    const ifNew = isWord(ts[i], "if");
    if (ifNew) i += 3; // IF NOT EXISTS
    this.created += 1;
    const named = this.nameAt(ts, i);
    if (!named) {
      this.unread.push({ name: "(no name)", reason: "the table name is missing" });
      return;
    }
    const parts = named.parts;
    const ident = parts[parts.length - 1];
    const schema = parts.length > 1 ? parts[parts.length - 2] : null;
    const name = schema ? `${schema.name}.${ident.name}` : ident.name;
    const fail = (reason: string) => void this.unread.push({ name, reason });

    const open = named.next;
    if (isWord(ts[open], "partition")) {
      this.partitions.set(name.toLowerCase(), "");
      return;
    }
    if (isWord(ts[open], "as", "select", "like", "of")) return fail("it copies its columns from somewhere else, so there is no column list to read");
    if (!isPunct(ts[open], "(")) return fail("there is no column list after the table name");
    const close = closeOf(ts, open);
    if (close < 0) return fail("a bracket is opened and never closed");

    const table: Table = { schema, ident, name, columns: [], primaryKey: [], unique: [], foreignKeys: [], comment: "", ignoresForeignKeys: false };
    for (const item of splitCommas(ts.slice(open + 1, close - 1))) {
      if (this.isConstraint(item)) this.constraint(table, item);
      else if (isWord(item[0], "like")) return fail("it copies its columns from another table (LIKE)");
      else {
        const why = this.column(table, item);
        if (why) return fail(why);
      }
    }
    if (!table.columns.length) return fail("it has no columns");

    // MySQL table options: ENGINE=..., COMMENT='...'
    for (let j = close; j < ts.length; j++) {
      if (isWord(ts[j], "myisam")) table.ignoresForeignKeys = true;
      if (isWord(ts[j], "comment")) table.comment = (isPunct(ts[j + 1], "=") ? ts[j + 2] : ts[j + 1])?.text.trim() ?? "";
    }
    const twin = this.tables.get(name.toLowerCase());
    if (twin && ifNew) return;
    if (twin && twin.name !== name) return fail(`its name differs from ${twin.name} only in capital letters`);
    this.tables.set(name.toLowerCase(), table);
  }

  private isConstraint(item: Token[]): boolean {
    const [a, b, c] = item;
    if (isWord(a, ...TABLE_CONSTRAINT)) return true;
    if (isWord(a, "primary", "foreign") && isWord(b, "key")) return true;
    if (isWord(a, "period") && isWord(b, "for")) return true;
    // Postgres allows columns called exclude, fulltext and spatial (Pagila has one).
    if (isWord(a, "exclude")) return isWord(b, "using") || isPunct(b, "(");
    if (isWord(a, "fulltext", "spatial")) return isWord(b, "key", "index") || isPunct(b, "(") || isPunct(c, "(");
    // `KEY idx (col)` is an index; `key varchar(20)` is a column called key.
    if (isWord(a, "key", "index")) {
      if (isPunct(b, "(")) return true;
      return isName(b) && (isWord(c, "using") || (isPunct(c, "(") && (isName(item[3]) || isPunct(item[3], "("))));
    }
    return false;
  }

  private dotted(named: { parts: Ident[] }): string {
    return named.parts.map((p) => p.name).join(".");
  }

  /** Remembers a constraint under its own name, or the one the database gives it. */
  private remember(table: Table, name: string, undo: () => void): void {
    this.named.push({ table, name: name.toLowerCase(), undo });
  }

  private addUnique(table: Table, columns: string[], name?: string): void {
    table.unique.push(columns);
    const undo = () => void (table.unique = table.unique.filter((u) => u !== columns));
    this.remember(table, name ?? `${table.ident.name}_${columns.join("_")}_key`, undo);
    if (!name && columns.length) this.remember(table, columns[0], undo); // MySQL's default
  }

  private addKey(table: Table, columns: string[], name?: string): void {
    table.primaryKey = columns;
    this.remember(table, name ?? `${table.ident.name}_pkey`, () => void (table.primaryKey = []));
  }

  private addLink(table: Table, columns: string[], refTable: string, name?: string): void {
    const link = { columns, refTable };
    table.foreignKeys.push(link);
    this.remember(table, name ?? `${table.ident.name}_${columns.join("_")}_fkey`, () => void (table.foreignKeys = table.foreignKeys.filter((f) => f !== link)));
  }

  /** Takes back what `name` added; without a table (DROP INDEX x), wherever it is. */
  private forget(name: string, table?: Table): void {
    this.named = this.named.filter((n) => {
      if (!same(n.name, name) || (table && n.table !== table)) return true;
      n.undo();
      return false;
    });
  }

  private constraint(table: Table, item: Token[]): void {
    const own = isWord(item[0], "constraint") && !isWord(item[1], "primary", "unique", "foreign", "check") ? this.nameAt(item, 1)?.parts[0].name : undefined;
    for (let i = 0; i < item.length; i++) {
      if (isWord(item[i], "primary") && isWord(item[i + 1], "key")) {
        const open = item.findIndex((t, j) => j > i && isPunct(t, "("));
        if (open > 0) this.addKey(table, this.nameList(item, open), own);
        return;
      }
      if (isWord(item[i], "unique")) {
        const open = item.findIndex((t, j) => j > i && isPunct(t, "("));
        // MySQL: UNIQUE KEY name (col)
        const index = open > 0 && !isPunct(item[open - 1], ")") && isName(item[open - 1]) && !isWord(item[open - 1], "unique", "key", "index", "distinct") ? this.nameAt(item, open - 1)?.parts[0].name : undefined;
        if (open > 0) this.addUnique(table, this.nameList(item, open), own ?? index);
        return;
      }
      if (isWord(item[i], "foreign") && isWord(item[i + 1], "key")) {
        const open = item.findIndex((t, j) => j > i && isPunct(t, "("));
        const ref = item.findIndex((t) => isWord(t, "references"));
        const target = ref > 0 ? this.nameAt(item, ref + 1) : null;
        if (open > 0 && target) this.addLink(table, this.nameList(item, open), this.dotted(target), own);
        return;
      }
      if (isWord(item[i], "check")) return this.check(table, item.slice(i + 1), own);
    }
  }

  /** `CHECK (status IN ('a','b'))` states the allowed values, when it is about one column. */
  private check(table: Table, body: Token[], name?: string): void {
    const values = body.filter((t) => t.kind === "string").map((t) => t.text);
    const lists = body.some((t) => isWord(t, "in", "any"));
    const named = table.columns.filter((c) => body.some((t) => isName(t) && t.text.toLowerCase() === c.name.toLowerCase()));
    if (!lists || !values.length || named.length !== 1 || named[0].values.length) return;
    const [column] = named;
    column.values = [...new Set(values)];
    this.remember(table, name ?? `${table.ident.name}_${column.name}_check`, () => void (column.values = []));
  }

  /** Reads one column definition into `table`; returns the reason when it cannot. */
  private column(table: Table, item: Token[]): string | null {
    const named = this.nameAt(item, 0);
    if (!named || named.parts.length !== 1) return `the line starting "${this.sql.slice(item[0].start, item[0].end)}" is not a column we can read`;
    const { name, quoted } = named.parts[0];

    let end = 1;
    let depth = 0;
    for (; end < item.length; end++) {
      const t = item[end];
      if (isPunct(t, "(")) depth += 1;
      else if (isPunct(t, ")")) depth -= 1;
      else if (depth === 0 && t.kind === "word" && TYPE_END.has(t.text)) break;
      else if (depth === 0 && isWord(t, "character") && isWord(item[end + 1], "set")) break;
    }
    const typeTokens = item.slice(1, end);
    if (!isName(typeTokens[0])) return `column "${name}" has no type`;
    const type = this.typeText(typeTokens);
    const col: Column = {
      name,
      quoted,
      type,
      values: isWord(typeTokens[0], "enum", "set") ? typeTokens.filter((t) => t.kind === "string").map((t) => t.text) : [],
      comment: "",
      definition: null,
    };
    table.columns.push(col);

    // What is left are column constraints. Keep the ones MODIFY COLUMN must repeat.
    const keep: Token[] = [...typeTokens];
    let own: string | undefined;
    for (let i = end; i < item.length; i++) {
      const t = item[i];
      if (isWord(t, "constraint")) {
        i += 1;
        own = this.nameAt(item, i)?.parts[0].name;
      } else if (isWord(t, "primary")) {
        this.addKey(table, [name], own);
        i += 1;
      } else if (isWord(t, "unique")) {
        this.addUnique(table, [name], own);
        if (isWord(item[i + 1], "key")) i += 1;
      } else if (isWord(t, "key")) {
        this.addKey(table, [name]); // MySQL's short form: `id int KEY`
      } else if (isWord(t, "comment")) {
        col.comment = item[i + 1]?.text.trim() ?? "";
        i += 1;
      } else if (isWord(t, "references")) {
        const target = this.nameAt(item, i + 1);
        if (target) this.addLink(table, [name], this.dotted(target), own);
        break;
      } else if (isWord(t, "check")) {
        const close = closeOf(item, i + 1);
        this.check(table, item.slice(i + 1, close < 0 ? undefined : close), own);
        if (close < 0) break;
        i = close - 1;
      } else if (isPunct(t, "(")) {
        const close = closeOf(item, i);
        keep.push(...item.slice(i, close < 0 ? undefined : close));
        if (close < 0) break;
        i = close - 1;
      } else keep.push(t);
    }
    if (isPlain(this.sql.slice(item[0].end, item[item.length - 1].next))) {
      col.definition = keep.map((t, at) => (at && t.start > keep[at - 1].end ? " " : "") + this.sql.slice(t.start, t.end)).join("");
    }
    return null;
  }

  private typeText(ts: Token[]): string {
    // `st [3] [ ]` is stored as `st[3][]`, so a list type reads the same however it was spaced.
    return this.sql.slice(ts[0].start, ts[ts.length - 1].end).toLowerCase().replace(/\s+/g, " ").replace(/ ?\[ ?(\d*) ?\]/g, "[$1]");
  }

  private alterTable(ts: Token[]): void {
    let i = 2;
    if (isWord(ts[i], "if")) i += 2; // IF EXISTS
    if (isWord(ts[i], "only")) i += 1;
    const named = this.nameAt(ts, i);
    if (!named) return;
    const written = this.dotted(named);
    const table = this.find(written);
    for (const action of splitCommas(ts.slice(named.next))) {
      if (isWord(action[0], "attach") && isWord(action[1], "partition")) {
        const part = this.nameAt(action, 2);
        const partName = part?.parts.map((p) => p.name).join(".") ?? "";
        this.partitions.set((this.find(partName)?.name ?? partName).toLowerCase(), table?.name ?? "");
        continue;
      }
      if (isWord(action[0], "drop") && this.dropAction(table, written, action)) continue;
      if (isWord(action[0], "rename") && this.renameAction(table, written, action)) continue;
      if (!table) {
        const changes = isWord(action[0], "add", "drop", "rename", "alter", "modify", "change");
        if (changes && !this.partitions.has(written.toLowerCase()) && !this.skipped.some((s) => s.name === written)) {
          this.skipped.push({ name: written, reason: "it is changed here, but its CREATE TABLE is not in this text" });
        }
        continue;
      }
      if (isWord(action[0], "alter")) this.retype(table, action);
      if (isWord(action[0], "set") && isWord(action[1], "schema")) {
        const schema = this.nameAt(action, 2)?.parts[0];
        if (schema) this.renameTable(table, table.ident, schema);
      }
      // MySQL's way to comment, and what our own fixes use.
      if (isWord(action[0], "comment")) table.comment = action.find((t) => t.kind === "string")?.text.trim() ?? "";
      if (isWord(action[0], "modify", "change")) this.redefine(table, action);
      if (!isWord(action[0], "add")) continue;
      let body = action.slice(1);
      if (this.isConstraint(body)) {
        this.constraint(table, body);
        continue;
      }
      if (isWord(body[0], "column")) body = body.slice(1);
      if (isWord(body[0], "if")) body = body.slice(3); // IF NOT EXISTS
      const adds = isName(body[0]) && isName(body[1]) ? this.nameAt(body, 0)!.parts[0].name : null;
      // ADD COLUMN IF NOT EXISTS on one that is there changes nothing.
      if (adds && !table.columns.some((c) => same(c.name, adds))) this.column(table, withoutPlace(body));
    }
  }

  /** `DROP COLUMN x`, or a key or CHECK by name. False when it is neither. */
  private dropAction(table: Table | undefined, written: string, action: Token[]): boolean {
    let at = 1;
    if (isWord(action[at], "column")) at += 1;
    else if (isWord(action[at], "primary") && isWord(action[at + 1], "key")) {
      if (table) table.primaryKey = [];
      return true;
    } else if (isWord(action[at], "constraint", "index", "key", "foreign", "check", "partition") && (isName(action[at + 1]) && !isWord(action[at + 1], "cascade", "restrict"))) {
      at += isWord(action[at], "foreign") ? 2 : 1;
      if (isWord(action[at], "if")) at += 2; // IF EXISTS
      const name = this.nameAt(action, at)?.parts[0].name;
      if (table && name) this.forget(name, table);
      return true;
    }
    if (isWord(action[at], "if")) at += 2; // IF EXISTS
    const name = this.nameAt(action, at)?.parts[0].name;
    if (!name) return false;
    const column = table?.columns.find((c) => same(c.name, name));
    if (table && !column) return true;
    this.changes.push({ action: "drop", table: table?.name ?? written, column: column?.name ?? name, to: null, known: !!table });
    if (!table) return true;
    const uses = (names: string[]) => names.some((n) => same(n, name));
    table.columns = table.columns.filter((c) => c !== column);
    if (uses(table.primaryKey)) table.primaryKey = [];
    table.unique = table.unique.filter((u) => !uses(u));
    table.foreignKeys = table.foreignKeys.filter((f) => !uses(f.columns));
    return true;
  }

  /** `RENAME [COLUMN] a TO b`, `RENAME [TO | AS] t`. Renamed keys and indexes don't matter here. */
  private renameAction(table: Table | undefined, written: string, action: Token[]): boolean {
    if (isWord(action[1], "constraint", "index", "key") && isWord(action[3], "to")) return true;
    if (isWord(action[1], "to", "as") || action.length === 2) {
      const to = this.nameAt(action, isWord(action[1], "to", "as") ? 2 : 1);
      if (!to) return false;
      if (table) this.renameTable(table, to.parts[to.parts.length - 1], to.parts.length > 1 ? to.parts[to.parts.length - 2] : table.schema);
      else this.changes.push({ action: "rename", table: written, column: null, to: this.dotted(to), known: false });
      return true;
    }
    const at = isWord(action[1], "column") ? 2 : 1;
    const from = this.nameAt(action, at);
    const to = from && isWord(action[from.next], "to") ? this.nameAt(action, from.next + 1) : null;
    if (!from || !to) return false;
    if (table) this.renameColumn(table, from.parts[0].name, to.parts[0]);
    else this.changes.push({ action: "rename", table: written, column: from.parts[0].name, to: to.parts[0].name, known: false });
    return true;
  }

  private renameColumn(table: Table, from: string, to: Ident): void {
    const column = table.columns.find((c) => same(c.name, from));
    if (!column || column.name === to.name) return;
    this.changes.push({ action: "rename", table: table.name, column: column.name, to: to.name, known: true });
    for (const names of [table.primaryKey, ...table.unique, ...table.foreignKeys.map((f) => f.columns)]) {
      names.forEach((n, i) => {
        if (same(n, from)) names[i] = to.name;
      });
    }
    column.name = to.name;
    column.quoted = to.quoted;
  }

  /** Every foreign key that points at `table`. */
  private linksTo(table: Table): { from: Table; link: ForeignKey }[] {
    return [...this.tables.values()].flatMap((from) => from.foreignKeys.filter((f) => this.find(f.refTable) === table).map((link) => ({ from, link })));
  }

  private renameTable(table: Table, ident: Ident, schema: Ident | null): void {
    const name = schema ? `${schema.name}.${ident.name}` : ident.name;
    if (name === table.name) return;
    this.changes.push({ action: "rename", table: table.name, column: null, to: name, known: true });
    this.linksTo(table).forEach(({ link }) => (link.refTable = name));
    this.tables.delete(table.name.toLowerCase());
    Object.assign(table, { ident, schema, name });
    this.tables.set(name.toLowerCase(), table);
  }

  /** MySQL: `RENAME TABLE a TO b, c TO d`. */
  private renameTables(ts: Token[]): void {
    for (const pair of splitCommas(ts.slice(2))) {
      const from = this.nameAt(pair, 0);
      if (from) this.renameAction(this.find(this.dotted(from)), this.dotted(from), [ts[0], ...pair.slice(from.next)]);
    }
  }

  /** `DROP TABLE a, b` and `DROP INDEX x [ON t]`; other drops hold no columns. */
  private drop(ts: Token[]): void {
    let at = isWord(ts[1], "temporary") ? 2 : 1;
    const what = ts[at]?.text;
    at += isWord(ts[at + 1], "concurrently") ? 2 : 1;
    const ifExists = isWord(ts[at], "if");
    if (ifExists) at += 2;
    if (what === "index") {
      const name = this.nameAt(ts, at);
      const on = name && isWord(ts[name.next], "on") ? this.nameAt(ts, name.next + 1) : null;
      if (name) this.forget(name.parts[name.parts.length - 1].name, on ? this.find(this.dotted(on)) : undefined);
    }
    if (what !== "table") return;
    for (const item of splitCommas(ts.slice(at))) {
      const named = this.nameAt(item, 0);
      if (!named) continue;
      const table = this.find(this.dotted(named));
      // A dump drops each table, if it exists, before it creates it.
      if (!table && ifExists) continue;
      this.changes.push({ action: "drop", table: table?.name ?? this.dotted(named), column: null, to: null, known: !!table });
      if (!table) continue;
      for (const { from, link } of this.linksTo(table)) from.foreignKeys = from.foreignKeys.filter((f) => f !== link);
      this.tables.delete(table.name.toLowerCase());
    }
  }

  /** `ALTER TYPE t ADD VALUE 'x'`, `RENAME VALUE 'a' TO 'b'`, `RENAME TO u`. */
  private alterType(ts: Token[]): void {
    const named = this.nameAt(ts, 2);
    const key = named?.parts[named.parts.length - 1].name.toLowerCase() ?? "";
    const values = this.enums.get(key);
    if (!named || !values) return;
    const rest = ts.slice(named.next);
    const [first, second] = rest.filter((t) => t.kind === "string").map((t) => t.text);
    if (isWord(rest[0], "add") && first !== undefined && !values.includes(first)) this.enums.set(key, [...values, first]);
    if (!isWord(rest[0], "rename")) return;
    if (isWord(rest[1], "value")) this.enums.set(key, values.map((v) => (v === first ? second : v)));
    const to = isWord(rest[1], "to") ? this.nameAt(rest, 2)?.parts[0].name : undefined;
    if (!to) return;
    this.enums.delete(key);
    this.enums.set(to.toLowerCase(), values);
    // Only the type's own name changes: `public.st[]` becomes `public.state[]`.
    for (const t of this.tables.values()) for (const c of t.columns) if (bareType(c) === key) c.type = c.type.replace(/[^".[\]]+(?="?(\[\d*\])*$)/, () => to.toLowerCase());
  }

  /** `ALTER [COLUMN] c [SET DATA] TYPE t [USING …]`. */
  private retype(table: Table, action: Token[]): void {
    const named = this.nameAt(action, isWord(action[1], "column") ? 2 : 1);
    if (!named) return;
    const at = isWord(action[named.next], "set") && isWord(action[named.next + 1], "data") ? named.next + 2 : named.next;
    const column = table.columns.find((c) => same(c.name, named.parts[0].name));
    if (!column || !isWord(action[at], "type")) return;
    const end = action.findIndex((t, i) => i > at && isWord(t, "using", "collate"));
    const type = action.slice(at + 1, end < 0 ? undefined : end);
    if (!type.length) return;
    column.type = this.typeText(type);
    column.definition = null;
  }

  /** `MODIFY [COLUMN] name …` or `CHANGE [COLUMN] old new …`: the new definition replaces the old. */
  private redefine(table: Table, action: Token[]): void {
    const at = isWord(action[1], "column") ? 2 : 1;
    let old = this.nameAt(action, at)?.parts[0].name ?? "";
    const to = isWord(action[0], "change") ? this.nameAt(action, at + 1)?.parts[0] : undefined;
    if (to) {
      this.renameColumn(table, old, to);
      old = to.name;
    }
    const i = table.columns.findIndex((c) => same(c.name, old));
    if (i < 0 || this.column(table, withoutPlace(action.slice(isWord(action[0], "change") ? at + 1 : at)))) return;
    table.columns[i] = table.columns.pop()!;
  }

  private commentOn(ts: Token[]): void {
    const what = ts[2]?.text;
    if (what !== "table" && what !== "column") return;
    const named = this.nameAt(ts, 3);
    if (!named || !isWord(ts[named.next], "is")) return;
    const text = ts.slice(named.next + 1).find((t) => t.kind === "string")?.text.trim() ?? "";
    const parts = named.parts.map((p) => p.name);
    if (what === "table") {
      const table = this.find(parts.join("."));
      if (table) table.comment = text;
      return;
    }
    const column = parts.pop()?.toLowerCase();
    const col = this.find(parts.join("."))?.columns.find((c) => c.name.toLowerCase() === column);
    if (col) col.comment = text;
  }
}

/** `public."status"` and `status[]` both name the type `status`. */
const bareType = (c: Column) => c.type.replace(/"|\[\d*\]/g, "").split(".").pop() ?? "";

const MYSQL_SIGNS = [/`/, /\bENGINE\s*=/i, /\bAUTO_INCREMENT\b/i, /\bUNSIGNED\b/i, /\b(TINY|MEDIUM)INT\b/i, /\bENUM\s*\(\s*'/i, /\bDATETIME\b/i, /\bCOMMENT\s+'/i];
const POSTGRES_SIGNS = [/\bAS\s+ENUM\b/i, /\bCOMMENT\s+ON\b/i, /\bSERIAL\b/i, /\bTIMESTAMPTZ\b/i, /\bJSONB\b/i, /::/, /\bWITH(OUT)?\s+TIME\s+ZONE\b/i, /\bCHARACTER\s+VARYING\b/i, /\bGENERATED\s+\w+(\s+\w+)?\s+AS\s+IDENTITY\b/i];

export function detectDialect(sql: string): Dialect {
  const hits = (signs: RegExp[]) => signs.filter((r) => r.test(sql)).length;
  return hits(MYSQL_SIGNS) > hits(POSTGRES_SIGNS) ? "mysql" : "postgres";
}

/** Databases we do not read. Matched on the text with strings and comments removed. */
const OTHER_ENGINES: [string, RegExp][] = [
  ["SQL Server", /\[ ?[A-Za-z_]\w* ?\] ?(\.|\(|\[|int\b|\w*char\b)|\bidentity \( ?\d|\bnvarchar\b|\buniqueidentifier\b/i],
  ["Oracle", /\bvarchar2\b|\bnumber \( ?\d/i],
  ["SQLite", /\bautoincrement\b/i],
  ["BigQuery", /\bstruct <|\bint64\b/i],
];

/** Reads one text, or several files in the order they run. A quote left open in one file never swallows the next. */
export function parseSchema(input: string | string[], dialect: Dialect | "auto" = "auto"): ParsedSchema {
  const texts = typeof input === "string" ? [input] : input;
  const reader = new Reader();
  const fail = (error: string): ParsedSchema => ({
    dialect: dialect === "auto" ? "postgres" : dialect,
    tables: [],
    unread: reader.unread,
    changes: reader.changes,
    skipped: reader.skipped,
    error,
  });
  if (!texts.some((t) => t.trim())) return fail("Paste your CREATE TABLE statements first, or load the sample.");
  if (texts.reduce((n, t) => n + t.length, 0) > MAX_CHARS) {
    return fail("That is over 3 MB, so it probably includes the rows. Export the definitions only: pg_dump --schema-only, or mysqldump --no-data.");
  }

  const files = texts.map((t) => stripDumpNoise(t.replace(/\r\n?/g, "\n")));
  const kind = dialect === "auto" ? detectDialect(files.join("\n")) : dialect;
  const read = files.map((sql) => ({ sql, ...tokenize(sql, kind === "mysql") }));

  const bare = read.flatMap((f) => f.tokens.map((t) => (t.kind === "string" ? "''" : t.kind === "quoted" ? '"q"' : t.text))).join(" ");
  const other = OTHER_ENGINES.find(([, sign]) => sign.test(bare));
  if (other) {
    reader.unread = read.flatMap((f) => f.unread);
    return fail(`This looks like ${other[0]}. The checker reads Postgres and MySQL for now, so we have not scored it.`);
  }

  read.forEach(({ sql, tokens, unread }, file) => {
    const before = [reader.unread.length, reader.skipped.length];
    reader.unread.push(...unread);
    statements(tokens).forEach((s) => reader.read(s, sql));
    if (typeof input === "string") return;
    [...reader.unread.slice(before[0]), ...reader.skipped.slice(before[1])].forEach((u) => (u.file = file));
  });
  if (!reader.created) {
    return fail("We could not find a CREATE TABLE statement in that text, so there is nothing to score. Paste the table definitions, not a query or a list of names.");
  }

  // pg_dump declares a partitioned table's keys on each partition (Pagila's payment).
  for (const [part, parent] of reader.partitions) {
    const from = reader.tables.get(part);
    const to = reader.tables.get(parent.toLowerCase());
    if (!from || !to) continue;
    if (!to.primaryKey.length) to.primaryKey = from.primaryKey;
    if (!to.foreignKeys.length) to.foreignKeys = from.foreignKeys;
  }
  const tables = [...reader.tables.entries()].filter(([key]) => !reader.partitions.has(key)).map(([, t]) => t);
  for (const t of tables) {
    for (const c of t.columns) {
      if (!c.values.length) c.values = reader.enums.get(bareType(c)) ?? [];
    }
  }
  if (!tables.length) return fail("We found CREATE TABLE but could not read any of the tables, so we have not given a score.");
  return { dialect: kind, tables, unread: reader.unread, changes: reader.changes, skipped: reader.skipped, error: null };
}
