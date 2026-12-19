/**
 * Converts the Markdown Claude writes into the HTML subset Telegram accepts.
 * Anything Telegram has no entity for (headings, lists, tables) becomes plain text.
 */

const SLOT = "\u0000";

export function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const FENCE_OPEN = /^\s*```\s*([\w+#.-]*)\s*$/;
const FENCE_CLOSE = /^\s*```\s*$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;

export function markdownToTelegramHtml(markdown: string): string {
  const slots: string[] = [];
  const stash = (html: string): string => {
    slots.push(html);
    return `${SLOT}${slots.length - 1}${SLOT}`;
  };

  const source = markdown.replace(/\r\n?/g, "\n").replaceAll(SLOT, "");
  const lines = source.split("\n");
  const kept: string[] = [];

  // Pass 1: lift out blocks whose contents must not be formatted.
  for (let i = 0; i < lines.length; ) {
    const line = lines[i] ?? "";
    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      // An unclosed fence (a partial answer mid-stream) runs to the end.
      while (i < lines.length && !FENCE_CLOSE.test(lines[i] ?? "")) body.push(lines[i++] ?? "");
      i++;
      const code = escapeHtml(body.join("\n"));
      const lang = fence[1];
      kept.push(stash(lang ? `<pre><code class="language-${escapeHtml(lang)}">${code}</code></pre>` : `<pre>${code}</pre>`));
      continue;
    }
    if (TABLE_ROW.test(line) && TABLE_ROW.test(lines[i + 1] ?? "")) {
      const rows: string[] = [];
      while (i < lines.length && TABLE_ROW.test(lines[i] ?? "")) rows.push(lines[i++] ?? "");
      kept.push(stash(`<pre>${escapeHtml(rows.join("\n"))}</pre>`));
      continue;
    }
    kept.push(line);
    i++;
  }

  let text = kept.join("\n");
  text = text.replace(/`([^`\n]+)`/g, (_m, code: string) => stash(`<code>${escapeHtml(code)}</code>`));
  text = escapeHtml(text);

  // Links: the opening tag is stashed so emphasis rules cannot touch the URL.
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
    return `${stash(`<a href="${url.replace(/"/g, "&quot;")}">`)}${label}</a>`;
  });

  // Pass 2: line-level constructs.
  const out: string[] = [];
  let quote: string[] | null = null;
  const flushQuote = () => {
    if (quote) out.push(`<blockquote>${quote.join("\n")}</blockquote>`);
    quote = null;
  };
  for (const raw of text.split("\n")) {
    const quoted = /^\s*&gt;\s?(.*)$/.exec(raw);
    if (quoted) {
      (quote ??= []).push(inline(quoted[1] ?? ""));
      continue;
    }
    flushQuote();
    const heading = /^\s*#{1,6}\s+(.+?)\s*#*\s*$/.exec(raw);
    if (heading) {
      out.push(`<b>${inline((heading[1] ?? "").replace(/\*\*|__/g, ""))}</b>`);
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(raw)) {
      out.push("———");
    } else {
      out.push(inline(raw.replace(/^(\s*)[-*+]\s+/, "$1• ")));
    }
  }
  flushQuote();

  return out.join("\n").replace(/\u0000(\d+)\u0000/g, (_m, index: string) => slots[Number(index)] ?? "");
}

function inline(text: string): string {
  return text
    .replace(/\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*/g, "<b><i>$1</i></b>")
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "<b>$1</b>")
    .replace(/(?<![_\w])__(?=\S)(.+?)(?<=\S)__(?![_\w])/g, "<b>$1</b>")
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "<s>$1</s>")
    .replace(/(?<![*\w])\*(?=[^\s*])([^*\n]+?)(?<=[^\s*])\*(?![*\w])/g, "<i>$1</i>")
    .replace(/(?<![_\w])_(?=[^\s_])([^_\n]+?)(?<=[^\s_])_(?![_\w])/g, "<i>$1</i>");
}
