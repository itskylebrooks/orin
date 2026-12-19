import { describe, expect, it } from "vitest";
import { toRichMarkdown } from "../src/core/telegram/rich.js";

describe("toRichMarkdown", () => {
  it("keeps single line breaks, as in a poem, but not inside tables, code or formulas", () => {
    expect(toRichMarkdown("**Title**\nline one\nline two\n\nnext")).toBe("**Title**  \nline one  \nline two\n\nnext");
    const untouched = "Table:\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```\na\nb\n```\n\n$$\nx\ny\n$$";
    expect(toRichMarkdown(untouched)).toBe(untouched);
  });

  it("puts a blank line before a table that follows text directly, so Telegram sees the table", () => {
    expect(toRichMarkdown("Table:\n| a | b |\n|---|---|\n| 1 | 2 |")).toBe("Table:\n\n| a | b |\n|---|---|\n| 1 | 2 |");
  });

  it("leaves ordinary Markdown, tables and formulas alone", () => {
    const text = "## Title\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nArea $\\pi r^2$, costs $5 and $10, a < b.\n\n$$x<y$$";
    expect(toRichMarkdown(text)).toBe(text);
  });

  it("escapes things that look like HTML tags in prose, so their words are not dropped", () => {
    expect(toRichMarkdown("Wrap it in a <div> and add </div>, or <br/>.")).toBe("Wrap it in a &lt;div> and add &lt;/div>, or &lt;br/>.");
  });

  it("keeps tags inside inline code, code blocks and formulas", () => {
    const text = "Use `<div>` here.\n\n```html\n<div>x</div>\n```\n\n$a<b$\n\n$$\n<x\n$$";
    expect(toRichMarkdown(text)).toBe(text);
  });

  it("treats an unclosed code block, as in a half-written draft, as code to the end", () => {
    expect(toRichMarkdown("Code:\n```\n<div>")).toBe("Code:\n```\n<div>");
  });
});
