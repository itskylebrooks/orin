/**
 * Prepares the Markdown Claude writes for Telegram's rich messages, which
 * accept GitHub-flavoured Markdown with tables, headings, nested lists and
 * $LaTeX$ as it is.
 *
 * Two things need care. Single line breaks are kept, as people expect in a
 * chat. And rich Markdown also accepts HTML, and Telegram drops
 * tags it does not support together with their contents, so prose such as
 * "put it in a <div>" would lose words. Outside code and formulas, anything
 * that looks like the start of a tag is escaped so it shows as written.
 */

const FENCE = /^\s*(`{3,}|~{3,})/;
const TAG_START = /<(?=[A-Za-z/!?])/g;
// Inline code, display formulas and inline formulas are passed through untouched.
const PROTECTED = /(`+)[^`]*?\1|\$\$.+?\$\$|\$[^\s$][^$\n]*?\$/g;

function escapeTags(line: string): string {
  let out = "";
  let last = 0;
  for (const match of line.matchAll(PROTECTED)) {
    out += line.slice(last, match.index).replace(TAG_START, "&lt;") + match[0];
    last = match.index + match[0].length;
  }
  return out + line.slice(last).replace(TAG_START, "&lt;");
}

/** Lines that start a block of their own, where a kept line break has no place. */
const isTableRow = (line: string | undefined) => line !== undefined && (line.trimStart().startsWith("|") || FENCE.test(line) || line.trim() === "$$");

export function toRichMarkdown(markdown: string): string {
  let fence: string | null = null;
  let mathBlock = false;
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  return lines
    .map((line, index) => {
      const marker = FENCE.exec(line)?.[1];
      if (fence) {
        if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = null;
        return line;
      }
      if (marker) {
        fence = marker;
        return line;
      }
      if (line.trim() === "$$") {
        mathBlock = !mathBlock;
        return line;
      }
      if (mathBlock) return line;
      // Markdown joins lines that are one line break apart, which would run a
      // poem or an address together. Two trailing spaces keep the break.
      const next = lines[index + 1];
      // Telegram only sees a table when a blank line comes before it.
      const previous = lines[index - 1];
      const startsTable = line.trimStart().startsWith("|") && /^\s*\|?\s*:?-{2,}/.test(next ?? "") && previous !== undefined && previous.trim() !== "" && !previous.trimStart().startsWith("|");
      if (startsTable) return `\n${escapeTags(line)}`;
      const keepBreak = line.trim() !== "" && next !== undefined && next.trim() !== "" && !isTableRow(line) && !isTableRow(next);
      return escapeTags(keepBreak ? `${line.trimEnd()}  ` : line);
    })
    .join("\n");
}
