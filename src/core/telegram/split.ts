import { LIMITS } from "../../config/limits.js";

const FENCE = /^\s*```\s*([\w+#.-]*)/;

/** Language of the code fence left open at the end of `text` ("" if none given), or null. */
function openFence(text: string): string | null {
  let open: string | null = null;
  for (const line of text.split("\n")) {
    const match = FENCE.exec(line);
    if (!match) continue;
    open = open === null ? (match[1] ?? "") : null;
  }
  return open;
}

function findCut(text: string, budget: number): number {
  const floor = Math.floor(budget * 0.3);
  for (const separator of ["\n\n", "\n", " "]) {
    const at = text.lastIndexOf(separator, budget);
    if (at > floor) return at;
  }
  // No boundary: hard cut, but never through a surrogate pair.
  const code = text.charCodeAt(budget - 1);
  return code >= 0xd800 && code <= 0xdbff ? budget - 1 : budget;
}

/**
 * Splits Markdown into chunks that each fit one Telegram message, preferring
 * paragraph boundaries. A code block cut in two is closed and reopened so every
 * chunk formats on its own.
 */
export function splitMarkdown(markdown: string, limit: number = LIMITS.splitChars): string[] {
  const chunks: string[] = [];
  let rest = markdown.trim();
  while (rest.length > limit) {
    const cut = findCut(rest, limit - 4); // room for a closing fence
    let head = rest.slice(0, cut).trimEnd();
    rest = rest.slice(cut).replace(/^[ \t]*\n+/, "").replace(/^ +(?=\S)/, "");
    const fence = openFence(head);
    if (fence !== null) {
      head += "\n```";
      rest = `\`\`\`${fence}\n${rest}`;
    }
    if (head) chunks.push(head);
  }
  if (rest.trim()) chunks.push(rest);
  return chunks;
}
