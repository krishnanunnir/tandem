import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import {
  clampHtmlRenderHeight,
  findViewportHeightUnit,
  injectHtmlRenderBootstrap,
  inlineLocalImages,
  prepareHtmlRender,
  readHtmlRender,
  saveHtmlRender,
} from "../src/features/html_render.ts";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tandem-html-render-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("findViewportHeightUnit rejects vh/dvh/vmax in styles while ignoring comments, strings, and data URLs", () => {
  assert.equal(findViewportHeightUnit("<style>body { min-height: 100vh; }</style>"), "100vh");
  assert.equal(findViewportHeightUnit('<div style="height: 50dvh">hi</div>'), "50dvh");
  assert.equal(findViewportHeightUnit('<script>el.style = "height: 100svh";</script>'), "100svh");
  assert.equal(findViewportHeightUnit('<style>/* 100vh */ .a::after { content: "100vh"; } .b { height: 240px; }</style>'), undefined);
  assert.equal(findViewportHeightUnit('<img src="data:image/png;base64,abc100vhdef"><p>100vh in prose</p>'), undefined);
});

test("inlineLocalImages replaces local image paths and keeps remote/data URIs untouched", () => {
  const html = '<img src="shot.png" alt="a"><img src="https://example.com/a.png"><img src="data:image/png;base64,AAA">';
  const out = inlineLocalImages(html, (src) => (src === "shot.png" ? "data:image/png;base64,LOCAL" : null));
  assert.match(out, /src="data:image\/png;base64,LOCAL"/);
  assert.match(out, /src="https:\/\/example\.com\/a\.png"/);
  assert.match(out, /src="data:image\/png;base64,AAA"/);
});

test("injectHtmlRenderBootstrap injects base styles and postMessage bridge", () => {
  const out = injectHtmlRenderBootstrap("<!doctype html><html><head><title>Chart</title></head><body><p>Hi</p></body></html>");
  assert.match(out, /data-tandem-base/);
  assert.match(out, /data-tandem-bootstrap/);
  assert.match(out, /tandem:size/);
  assert.match(out, /tandem:theme/);
  assert.match(out, /tandem:open-image/);
});

test("prepareHtmlRender, saveHtmlRender, and readHtmlRender round-trip and reject traversal ids", () => {
  const prepared = prepareHtmlRender("<div style='padding:12px'>Hello</div>", () => null);
  const id = saveHtmlRender(prepared, tmp);
  assert.equal(readHtmlRender(id, tmp), prepared);
  assert.throws(() => readHtmlRender("../etc/passwd", tmp));
  assert.throws(() => readHtmlRender("missing_id_1234", tmp));
  assert.equal(clampHtmlRenderHeight(10), 80);
  assert.equal(clampHtmlRenderHeight(9999), 2000);
});
