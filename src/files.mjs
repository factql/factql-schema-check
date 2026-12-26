/** Which files hold the schema, in which order they run, and which we can't read. */

/** Migrations written in code: running them is the only way to know what they do, and we never run anything. */
const CODE = /\.(rb|py|js|cjs|mjs|ts|php|go|java|kt|cs|exs?|prisma|xml|ya?ml)$/i;
const SQL = /\.sql$/i;
/** Files that undo a migration: x.down.sql, down.sql, Flyway's U2__x.sql. */
const UNDO = /(^|[._-])down\.sql$|^U\d[\d._]*__.*\.sql$/i;

const nameOf = (path) => path.split("/").pop();
export const isCode = (path) => CODE.test(path) && nameOf(path) !== "__init__.py";

/** Whether `path` is SQL that runs forward. A file named in the settings counts whatever it is called. */
export const isSchema = (path, named) => (named ? !isCode(path) : SQL.test(path) && !UNDO.test(nameOf(path)));

/** Cuts the undo half: goose, dbmate, sql-migrate and Play keep both in one file. */
export function forwardOnly(sql) {
  let undo = false;
  return sql
    .split("\n")
    .map((line) => {
      const mark = /^\s*(?:--|#)\s*(?:-{3}\s*)?(?:\+goose\s+|\+migrate\s+|migrate:|!)(up|down)s?\b/i.exec(line);
      if (mark) undo = mark[1].toLowerCase() === "down";
      return undo ? "" : line;
    })
    .join("\n");
}

/** V2 before V10, V1 before V1.1, 0002 before 0010; Flyway's repeatable R__ files last. */
function order(path) {
  const name = nameOf(path);
  const dir = path.slice(0, -name.length);
  const flyway = /^V(\d[\d._]*?)__/i.exec(name);
  const parts = flyway ? flyway[1].split(/[._]/) : (path.match(/\d+|\D+/g) ?? []);
  return { repeat: /^R__/i.test(name), dir: flyway ? dir : "", parts, path };
}

export function byRunOrder(a, b) {
  const x = order(a);
  const y = order(b);
  if (x.repeat !== y.repeat) return x.repeat ? 1 : -1;
  if (x.dir !== y.dir) return x.dir < y.dir ? -1 : 1;
  for (let i = 0; i < Math.min(x.parts.length, y.parts.length); i++) {
    const [p, q] = [x.parts[i], y.parts[i]];
    if (p === q) continue;
    if (/^\d/.test(p) && /^\d/.test(q) && BigInt(p) !== BigInt(q)) return BigInt(p) < BigInt(q) ? -1 : 1;
    if (p !== q) return p < q ? -1 : 1;
  }
  return x.parts.length - y.parts.length || (x.path < y.path ? -1 : 1);
}
