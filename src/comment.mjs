/**
 * Writes the comment. Every name, comment and code in it was typed by whoever
 * opened the pull request, so none of it may act as Markdown, HTML, a mention
 * or a link.
 */
export const MARKER = "<!-- factql-schema-check -->";
const ABOUT = "https://github.com/factql/factql-schema-check";
const MAX_SHOWN = 10;
/** GitHub refuses a comment over 65,536 characters; the notes at the end need some of them. */
const MAX_LENGTH = 40_000;

/** Control, invisible and right-to-left characters: they can make text look like something it is not. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/gu;
const ZERO = "&#8203;";

function clean(s, max) {
  const flat = String(s).replace(/\s+/g, " ").replace(HIDDEN, "").trim();
  const chars = [...flat];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : flat;
}

/** Plain text in Markdown: every sign becomes a code. The zero-width space stops @name, #12 and GH-12 becoming links. */
export function text(s, max = 600) {
  return clean(s, max)
    .replace(/[^\p{L}\p{M}\p{N} ,;“”…]/gu, (c) => `&#${c.codePointAt(0)};${"@#".includes(c) ? ZERO : ""}`)
    .replace(/\bGH&#45;(?=\d)/gi, (m) => m + ZERO);
}

/** SQL to copy, in a fence that nothing inside can close. Null when it holds anything we would have to change. */
export function sqlBlock(sql) {
  if (!sql || sql.length > 1500 || sql.replace(/\n/g, "").match(HIDDEN)) return null;
  const longest = Math.max(2, ...(sql.match(/`+/g) ?? []).map((m) => m.length));
  const fence = "`".repeat(longest + 1);
  return `${fence}sql\n${sql}\n${fence}`;
}

/** One kind of problem: every place it was found, then one example of what goes wrong. */
function section(found) {
  const [first] = found;
  const lines = found.length === 1 ? [`**${text(first.title)}.** ${text(first.problem)}`] : [`**${text(first.title)}.**`, "", ...found.map((f) => `- ${text(f.problem)}`)];
  lines.push("", text(first.wrongAnswer));
  const sql = [...new Set(found.map((f) => f.fix).filter(Boolean))].join("\n");
  const block = sqlBlock(sql);
  const advice = new Set(found.flatMap((f) => f.advice));
  if (sql && !block) advice.add("The statement is long or has unusual characters, so it is not shown here.");
  if (block || advice.size) {
    lines.push("", "<details><summary>Suggested fix</summary>", "", ...(block ? [block, ""] : []), ...[...advice].map((a) => `- ${text(a)}`), "", "</details>");
  }
  return lines.join("\n");
}

/** The comment for all the schemas checked, or null when there is nothing to say. */
export function render(results, { fails = false } = {}) {
  const findings = results.flatMap((r) => r.findings);
  const unread = results.flatMap((r) => r.unread);
  if (!findings.length && !unread.length) return null;
  const n = findings.length;
  const out = [MARKER];
  if (n) out.push(`### This change could make questions about your data harder to answer, or answered wrong (${n} ${n === 1 ? "thing" : "things"} to look at)`);
  else out.push("### Part of this schema change could not be checked");

  const kinds = Map.groupBy(findings.slice(0, MAX_SHOWN), (f) => f.title);
  let length = 0;
  let shown = 0;
  for (const found of kinds.values()) {
    const block = section(found);
    if (length + block.length > MAX_LENGTH) break;
    length += block.length;
    shown += found.length;
    out.push(block);
  }
  if (n > shown) out.push(`**And ${n - shown} more.** Settle these first, then push again to see the rest.`);
  if (unread.length) {
    const all = [...new Set(unread.map((u) => `- ${text(u.name, 200)}: ${text(u.reason, 200)}`))];
    const rows = all.slice(0, 10);
    if (all.length > 10) rows.push(`- and ${all.length - 10} more`);
    out.push(`**Not checked**\n\n${rows.join("\n")}`);
  }
  out.push(
    `<sub>Only what this pull request changed. ${fails && n ? "This repository is set to fail the check until these are settled." : "Advice only: it does not block the merge."} A comment on a column in the database settles most of these. <a href="${ABOUT}">About this check</a></sub>`,
  );
  return out.join("\n\n");
}
