import { describe, expect, it } from "vitest";
import { markdownToTelegramHtml } from "../src/core/telegram/format.js";
import { splitMarkdown } from "../src/core/telegram/split.js";

describe("splitMarkdown", () => {
  it("returns short text as one chunk and nothing for empty text", () => {
    expect(splitMarkdown("hello")).toEqual(["hello"]);
    expect(splitMarkdown("  \n ")).toEqual([]);
  });

  it("splits at paragraph boundaries", () => {
    const paragraphs = Array.from({ length: 10 }, (_, i) => `${i} ${"word ".repeat(30).trim()}`);
    const chunks = splitMarkdown(paragraphs.join("\n\n"), 400);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(400);
      // Every chunk is made of whole paragraphs.
      for (const part of chunk.split("\n\n")) expect(paragraphs).toContain(part);
    }
    expect(chunks.join("\n\n")).toBe(paragraphs.join("\n\n"));
  });

  it("falls back to line, then word, then hard cuts", () => {
    const lines = splitMarkdown(Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n"), 100);
    expect(lines.every((chunk) => chunk.length <= 100 && !chunk.startsWith("\n"))).toBe(true);

    const words = splitMarkdown("word ".repeat(100), 60);
    expect(words.every((chunk) => chunk.length <= 60 && /^(word ?)+$/.test(chunk))).toBe(true);

    const solid = splitMarkdown("x".repeat(250), 100);
    expect(solid.join("")).toBe("x".repeat(250));
    expect(solid.every((chunk) => chunk.length <= 100)).toBe(true);
  });

  it("never exceeds Telegram's limit with the default size", () => {
    const chunks = splitMarkdown("Абзац текста. ".repeat(2000));
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.length <= 4096)).toBe(true);
  });

  it("closes and reopens a code block that is cut in two", () => {
    const code = Array.from({ length: 120 }, (_, i) => `const v${i} = ${i};`).join("\n");
    const chunks = splitMarkdown(`Intro\n\n\`\`\`ts\n${code}\n\`\`\`\n\nOutro`, 500);
    expect(chunks.length).toBeGreaterThan(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(500);
      expect((chunk.match(/^```/gm) ?? []).length % 2, chunk).toBe(0);
    }
    expect(chunks[1]?.startsWith("```ts\n")).toBe(true);
    // No code line is lost or duplicated.
    const seen = chunks.join("\n").match(/const v\d+ = \d+;/g) ?? [];
    expect(seen).toEqual(code.split("\n"));
    // And each chunk converts to HTML with its code inside <pre>.
    expect(markdownToTelegramHtml(chunks[1] ?? "")).toMatch(/^<pre><code class="language-ts">/);
  });

  it("does not cut through a surrogate pair", () => {
    const chunks = splitMarkdown("😀".repeat(100), 51);
    expect(chunks.join("")).toBe("😀".repeat(100));
    for (const chunk of chunks) expect(chunk).not.toMatch(/^[\udc00-\udfff]|[\ud800-\udbff]$/);
  });
});
