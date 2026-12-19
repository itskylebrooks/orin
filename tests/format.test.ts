import { describe, expect, it } from "vitest";
import { markdownToTelegramHtml as html } from "../src/core/telegram/format.js";

describe("markdownToTelegramHtml", () => {
  it("escapes HTML in plain text", () => {
    expect(html("a < b && c > d")).toBe("a &lt; b &amp;&amp; c &gt; d");
  });

  it("converts bold, italic and strikethrough", () => {
    expect(html("**bold** and *italic* and _also_ and ~~gone~~")).toBe("<b>bold</b> and <i>italic</i> and <i>also</i> and <s>gone</s>");
  });

  it("nests bold and italic", () => {
    expect(html("***both***")).toBe("<b><i>both</i></b>");
  });

  it("leaves snake_case, arithmetic and stray markers alone", () => {
    expect(html("my_var_name and 2 * 3 * 4 and a_b")).toBe("my_var_name and 2 * 3 * 4 and a_b");
  });

  it("converts inline code without formatting inside it", () => {
    expect(html("use `a < **b**` here")).toBe("use <code>a &lt; **b**</code> here");
  });

  it("converts fenced code with a language", () => {
    expect(html("```ts\nconst a = 1 < 2;\n```")).toBe('<pre><code class="language-ts">const a = 1 &lt; 2;</code></pre>');
  });

  it("converts fenced code without a language and keeps Markdown inside literal", () => {
    expect(html("```\n**not bold**\n# not heading\n```")).toBe("<pre>**not bold**\n# not heading</pre>");
  });

  it("treats an unclosed fence as code to the end (partial stream)", () => {
    expect(html("text\n```py\nprint(1)")).toBe('text\n<pre><code class="language-py">print(1)</code></pre>');
  });

  it("converts links and protects the URL from emphasis rules", () => {
    expect(html("[the _docs_](https://example.com/a_b_c?x=1&y=2)")).toBe('<a href="https://example.com/a_b_c?x=1&amp;y=2">the <i>docs</i></a>');
  });

  it("does not turn non-http links into anchors", () => {
    expect(html("[x](javascript:alert(1))")).toBe("[x](javascript:alert(1))");
  });

  it("renders headings as bold lines", () => {
    expect(html("## Title **here**")).toBe("<b>Title here</b>");
  });

  it("renders lists as plain text", () => {
    expect(html("- one\n* two\n  - nested\n1. first")).toBe("• one\n• two\n  • nested\n1. first");
  });

  it("groups quoted lines into one blockquote", () => {
    expect(html("> a\n> **b**\nafter")).toBe("<blockquote>a\n<b>b</b></blockquote>\nafter");
  });

  it("renders a table as preformatted text", () => {
    expect(html("| a | b |\n|---|---|\n| 1 | 2 |")).toBe("<pre>| a | b |\n|---|---|\n| 1 | 2 |</pre>");
  });

  it("renders a horizontal rule", () => {
    expect(html("a\n\n---\n\nb")).toBe("a\n\n———\n\nb");
  });

  it("handles Cyrillic text", () => {
    expect(html("**Привет**, _мир_")).toBe("<b>Привет</b>, <i>мир</i>");
  });

  it("always produces balanced tags", () => {
    const samples = ["**a *b** c*", "*a **b* c**", "`a` **b `c` d**", "# `code` heading", "> quote with [link](https://e.com) **x**"];
    for (const sample of samples) {
      const out = html(sample);
      const stack: string[] = [];
      for (const match of out.matchAll(/<(\/?)([a-z]+)[^>]*>/g)) {
        if (match[1]) stack.pop();
        else stack.push(match[2] ?? "");
      }
      expect(stack, sample).toEqual([]);
    }
  });
});
