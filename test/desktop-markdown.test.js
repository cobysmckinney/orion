import test from "node:test";
import assert from "node:assert/strict";

// A minimal DOM, just enough for src/desktop/markdown.js, serialized to HTML
// so the streaming view can be compared with a full render.
class FakeNode {
  constructor() { this.parent = null; this.childNodes = []; }
  append(...nodes) {
    for (const node of nodes) {
      const moved = node instanceof FakeFragment ? [...node.childNodes] : [node];
      if (node instanceof FakeFragment) node.childNodes = [];
      for (const child of moved) {
        child.remove();
        child.parent = this;
        this.childNodes.push(child);
      }
    }
  }
  replaceChildren(...nodes) {
    for (const child of [...this.childNodes]) child.remove();
    this.append(...nodes);
  }
  remove() {
    if (!this.parent) return;
    const siblings = this.parent.childNodes;
    siblings.splice(siblings.lastIndexOf(this), 1);
    this.parent = null;
  }
  get html() { return this.childNodes.map((child) => child.html).join(""); }
}
class FakeFragment extends FakeNode {}
class FakeElement extends FakeNode {
  constructor(tag) { super(); this.tagName = tag.toUpperCase(); this.attributes = []; }
  set textContent(text) { this.replaceChildren(new FakeText(text)); }
  setAttribute(name, value) { this.attributes.push([name, String(value)]); }
  getAttribute(name) { return this.attributes.findLast(([key]) => key === name)?.[1] ?? null; }
  get html() {
    const tag = this.tagName.toLowerCase();
    const attributes = this.attributes.map(([name, value]) => ` ${name}="${value}"`).join("");
    return `<${tag}${attributes}>${super.html}</${tag}>`;
  }
}
class FakeText extends FakeNode {
  constructor(text) { super(); this.text = String(text); }
  get html() { return this.text.replace(/&/g, "&amp;").replace(/</g, "&lt;"); }
}
globalThis.document = {
  createDocumentFragment: () => new FakeFragment(),
  createElement: (tag) => new FakeElement(tag),
  createTextNode: (text) => new FakeText(text),
};

const { renderMarkdown, createMarkdownView, renderedMarkdown, safeLinkUrl } =await import("../src/desktop/markdown.js");

function fullRender(text) {
  const target = new FakeElement("div");
  renderMarkdown(target, text);
  return target.html;
}

const BLOCKS = [
  "Plain paragraph with **bold**, *em* and `code`.", "Second line of the same paragraph.",
  "# Heading", "### Deep *heading*", "- first item", "- second item", "1. numbered", "2. numbered again",
  "* star item", "```js", "const x = 1;", "", "```", "  ```", "", "", "> quote-like line", "tail without newline",
  "| Name | Count |", "| --- | ---: |", "| a | 1 |", "See [docs](https://example.com/a) or https://example.org/x.", "[bad](javascript:alert(1))",
];

function randomText(seed) {
  let state = seed;
  const next = (n) => (state = (state * 1103515245 + 12345) % 2147483648) % n;
  const lines = Array.from({ length: 4 + next(30) }, () => BLOCKS[next(BLOCKS.length)]);
  return { text: lines.join("\n"), next };
}

test("the streaming Markdown view matches a full render at every step", () => {
  let steps = 0;
  for (let seed = 1; seed <= 400; seed++) {
    const { text, next } = randomText(seed);
    const target = new FakeElement("div");
    const view = createMarkdownView(target);
    for (let end = 0; end < text.length;) {
      end = Math.min(text.length, end + 1 + next(12));
      view.update(text.slice(0, end));
      assert.equal(target.html, fullRender(text.slice(0, end)), `seed ${seed}, ${end} characters`);
      steps++;
    }
  }
  assert(steps > 10_000);
});

test("quotes use the rendered heading, exact link occurrence, escaped cells and code, without markup or control labels", () => {
  const text = [
    "## **Options**", "", "1. [Source](https://one.example)", "2. [Source](https://two.example)",
    "See [a.example](https://b.example) and [plain](file:///tmp).", "",
    "| Name | Price |", "| --- | --- |", "| A \\| B | *2* | hidden |", "| C |",
    "```text", "/stop @Inbox report.pdf", "", "format **this**", "```",
  ].join("\r\n");
  const visible = renderedMarkdown(text);
  assert.equal(visible, "Options\nSource\nSource\nSee a.example (https://b.example) and plain.\nName\tPrice\nA | B\t2\nC\t\n/stop @Inbox report.pdf\n\nformat **this**");
  assert.equal(visible.lastIndexOf("Source"), "Options\nSource\n".length);
});

test("reference positions survive streamed blocks, CRLF, emphasis and escaped table cells", () => {
  const source = [
    "# One @Review", "", "~~~~text", "@Review", "~~~", "```", "@Review", "~~~~", "",
    "- **Ask @Review now**", "  | Name | Who |", "  | --- | --- |",
    "  | a \\| b @Review |@Review|", "", "After @Review",
  ].join("\r\n");
  const target = new FakeElement("div");
  const seen = new Set();
  const view = createMarkdownView(target, {
    inline(line, offset) {
      assert.equal(source.slice(offset, offset + line.length), line);
      return (node, text, from) => {
        assert.equal(source.slice(offset + from, offset + from + text.length), text);
        for (const match of text.matchAll(/@Review/g)) seen.add(offset + from + match.index);
      };
    },
  });
  for (let end = 1; end <= source.length; end++) view.update(source.slice(0, end));
  const positions = [...source.matchAll(/@Review/g)].map(match => match.index);
  assert.deepEqual([...seen], [positions[0], ...positions.slice(3)], "only text outside the full fence reaches the renderer");
  assert.equal(target.html, fullRender(source));
  assert.match(target.html, /<td>a \| b @Review<\/td><td>@Review<\/td>/);
});

test("the streaming view recovers when the text is replaced rather than extended", () => {
  const target = new FakeElement("div");
  const view = createMarkdownView(target);
  view.update("first paragraph\n\nsecond");
  view.update("different\n\ncontent");
  assert.equal(target.html, fullRender("different\n\ncontent"));
});

test("streaming a long code block appends to the open fence instead of re-rendering it", () => {
  const original = document.createTextNode;
  let created = 0;
  document.createTextNode = (text) => { created++; return original(text); };
  try {
    const lines = Array.from({ length: 2000 }, (_, index) => index % 7 ? `line ${index}` : "");
    const text = `Intro\n\`\`\`js\n${lines.join("\n")}\n\`\`\`\nAfter`;
    const target = new FakeElement("div");
    const view = createMarkdownView(target);
    for (let end = 0; end < text.length;) {
      end = Math.min(text.length, end + 9);
      view.update(text.slice(0, end));
    }
    assert.equal(target.html, fullRender(text));
    // Linear: a few nodes per update, not one per code line per update.
    assert.ok(created < 10 * Math.ceil(text.length / 9), `${created} text nodes created`);
  } finally { document.createTextNode = original; }
});

test("links: only http(s) and mailto become links; other targets stay text", () => {
  assert.equal(fullRender("See [docs](https://example.com/a) and https://example.org/b."),
    '<div><p>See <a href="https://example.com/a" rel="noopener noreferrer" title="Opens example.com">docs</a> and <a href="https://example.org/b" rel="noopener noreferrer" title="Opens example.org">https://example.org/b</a>.</p></div>');
  assert.equal(fullRender("[x](javascript:alert(1)) [y](file:///etc/passwd) [m](mailto:me@example.com)"),
    '<div><p>x y <a href="mailto:me@example.com" rel="noopener noreferrer" title="Email to me@example.com">m</a></p></div>');
  assert.equal(fullRender("[wiki](https://en.example.org/wiki/Foo_(bar))"),
    '<div><p><a href="https://en.example.org/wiki/Foo_(bar)" rel="noopener noreferrer" title="Opens en.example.org">wiki</a></p></div>');
  assert.equal(safeLinkUrl("https://ok.example/path?q=1"), "https://ok.example/path?q=1");
  for (const bad of ["javascript:alert(1)", "data:text/html,x", "https://a b", 'https://x"onclick=1', "//evil.example"]) assert.equal(safeLinkUrl(bad), null, bad);
});

test("numbered steps keep their numbers, lone asterisks stay text, and CRLF text has the same blocks", () => {
  assert.equal(fullRender("1. A\n\n2. B\n\n3. C"), '<div><ol><li>A</li></ol><ol start="2"><li>B</li></ol><ol start="3"><li>C</li></ol></div>');
  assert.equal(fullRender("1. A\n2. B"), "<div><ol><li>A</li><li>B</li></ol></div>");
  assert.equal(fullRender("Matches *.js and *.ts files"), "<div><p>Matches *.js and *.ts files</p></div>");
  assert.equal(fullRender("2 * 3 * 4 = 24"), "<div><p>2 * 3 * 4 = 24</p></div>");
  assert.equal(fullRender("an *emphasised* and **strong** word"), "<div><p>an <em>emphasised</em> and <strong>strong</strong> word</p></div>");
  assert.equal(fullRender("See https://en.example.org/wiki/Foo_(bar)."),
    '<div><p>See <a href="https://en.example.org/wiki/Foo_(bar)" rel="noopener noreferrer" title="Opens en.example.org">https://en.example.org/wiki/Foo_(bar)</a>.</p></div>');
  assert.equal(fullRender("(see https://example.com/a)"),
    '<div><p>(see <a href="https://example.com/a" rel="noopener noreferrer" title="Opens example.com">https://example.com/a</a>)</p></div>');
  assert.equal(fullRender("# Title\r\n\r\n- one\r\n- two\r\n"), fullRender("# Title\n\n- one\n- two\n"));
  const streamed = new FakeElement("div");
  const view = createMarkdownView(streamed);
  const text = "1. A\r\n\r\n2. B\r\n```\r\ncode\r\n```\r\n";
  for (let length = 1; length <= text.length; length++) view.update(text.slice(0, length));
  assert.equal(streamed.html, fullRender(text));
});

test("pipe tables render with a header, body rows and alignment; text inside stays text", () => {
  const table = ["| A | B |", "| :--- | ---: |", "| **x** | <b>2</b> |", String.raw`| y \| z | 3 |`].join("\n");
  assert.equal(fullRender(table),
    '<div><div><table><thead><tr><th align="left">A</th><th align="right">B</th></tr></thead>' +
    '<tbody><tr><td align="left"><strong>x</strong></td><td align="right">&lt;b>2&lt;/b></td></tr><tr><td align="left">y | z</td><td align="right">3</td></tr></tbody></table></div></div>');
  assert.equal(fullRender("| not a table |\nplain"), "<div><p>| not a table |\nplain</p></div>");
});

test("streaming a table creates a bounded number of elements per row", () => {
  const original = document.createElement;
  let created = 0;
  document.createElement = (tag) => { created++; return original(tag); };
  const target = new FakeElement("div");
  const view = createMarkdownView(target);
  const rows = 400;
  let text = "| Name | Count | Unit |\n| :--- | ---: | :---: |\n";
  try {
    for (let index = 0; index < rows; index++) {
      text += `| Item ${index} | ${index} | kg |\n`;
      view.update(text);
    }
  } finally { document.createElement = original; }
  assert.equal(target.html, fullRender(text));
  assert.ok(created < 10 * rows, `${created} elements created for ${rows} rows`);
});

test("an unfinished table row can become a paragraph and a row again without replacing earlier rows", () => {
  const target = new FakeElement("div");
  const view = createMarkdownView(target);
  let text = "Intro\r\n| Name | Count |\r\n| :--- | ---: |\r\n| first | 1 |\r\n";
  view.update(text);
  const firstRow = () => target.childNodes[1].childNodes[0].childNodes[1].childNodes[0];
  const original = firstRow();
  assert.equal(original.tagName, "TR");
  for (const part of ["| a |", " b", " |", "\r", "\n| c | 3 |\n", "After\n", "another line"]) {
    text += part;
    view.update(text);
    assert.equal(target.html, fullRender(text), JSON.stringify(part));
    assert.equal(firstRow(), original);
  }
  const replaced = text.replace("first", "other");
  view.update(replaced);
  assert.equal(target.html, fullRender(replaced));
  assert.doesNotMatch(target.html, /first/);
});

test("a line of unclosed brackets renders in linear time, and ordinary links still render", () => {
  // Each took seconds when the link label could run to the end of the line.
  for (const line of ["[a ".repeat(40_000), "[".repeat(80_000), `${"[x".repeat(20_000)}](https://example.test/)`]) {
    const started = performance.now();
    fullRender(line);
    assert.ok(performance.now() - started < 1_500, `${line.slice(0, 6)}… took ${Math.round(performance.now() - started)} ms`);
  }
  assert.match(fullRender("See [the docs](https://example.test/docs) and [more (2)](https://example.test/a_(b))."),
    /<a href="https:\/\/example\.test\/docs"[^>]*>the docs<\/a> and <a href="https:\/\/example\.test\/a_\(b\)"[^>]*>more \(2\)<\/a>/);
});
