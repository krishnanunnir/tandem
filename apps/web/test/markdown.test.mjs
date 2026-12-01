import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";

// markdown.ts imports extensionless modules and .tsx icons, so bundle it first.
const out = await build({ entryPoints: [new URL("../src/markdown.ts", import.meta.url).pathname], bundle: true, format: "esm", platform: "node", write: false, jsx: "automatic", logLevel: "silent" });
const { markdown, highlight } = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));

const hrefs = (html) => [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);

test("emphasis never runs inside URLs, attributes or link targets (#16)", () => {
  assert.deepEqual(hrefs(markdown("https://github.com/a/b/blob/main/pkg/__init__.py")), ["https://github.com/a/b/blob/main/pkg/__init__.py"]);
  assert.deepEqual(hrefs(markdown("[init](https://x.com/pkg/__init__.py)")), ["https://x.com/pkg/__init__.py"]);
  assert.deepEqual(hrefs(markdown("https://x.com/~~a~~")), ["https://x.com/~~a~~"]);
  assert.match(markdown("![shot](docs/__x__.png)"), /data-local-src="docs\/__x__\.png"/);
  const paren = markdown("(https://x.com/foo_(bar))");
  assert.deepEqual(hrefs(paren), ["https://x.com/foo_(bar)"]);
  assert.match(paren, /target="_blank"/);
  assert.doesNotMatch(paren, /<em>/);
  assert.deepEqual(hrefs(markdown("https://x.com/foo_(bar)")), ["https://x.com/foo_(bar)"]);
  const nested = markdown("[see (https://a.com)](https://b.com)");
  assert.deepEqual(hrefs(nested), ["https://b.com"]);
  assert.equal(nested.match(/<a /g).length, 1);
});

test("emphasis, links and code still render", () => {
  const html = markdown("**bold** _it_ ~~gone~~ `__x__` [**docs**](https://d.io). See https://e.io/x.");
  assert.match(html, /<strong>bold<\/strong> <em>it<\/em> <del>gone<\/del> <code>__x__<\/code>/);
  assert.match(html, /<a href="https:\/\/d\.io" [^>]*><strong>docs<\/strong><\/a>\./);
  assert.match(html, /<a href="https:\/\/e\.io\/x" [^>]*>https:\/\/e\.io\/x<\/a>\./);
});

test("highlighting stays linear on unclosed /* comments (#21)", () => {
  const code = "const p = a/*b;\n".repeat(8000); // ~128 KB
  const t = performance.now();
  highlight(code, "ts");
  assert.ok(performance.now() - t < 50, "unclosed comments must not be quadratic");
  assert.match(highlight("x /* open\ny", "ts"), /<span class="tk-com">\/\* open\ny<\/span>/);
  assert.match(highlight("a /* c */ b", "ts"), /<span class="tk-com">\/\* c \*\/<\/span> b/);
  assert.match(highlight("<!-- open", "html"), /tk-com/);
});
