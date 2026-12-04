/**
 * Inline HTML renders: lets the agent publish self-contained HTML visuals
 * (charts, diagrams, tables, UI mockups, image collages) rendered inside an
 * opaque-origin sandboxed iframe in the transcript.
 */

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import { ApiError, registerMethod } from "../api.ts";
import { writeFileAtomic } from "../fsutil.ts";
import { isInside, realResolve } from "../guard.ts";
import { HARNESS_DIR } from "../host.ts";
import type { Host } from "../host.ts";
import { IMAGE_MIME, readImage } from "./workspace.ts";

export const HTML_RENDER_TOOL_NAME = "html_render";
export const HTML_RENDER_MIN_HEIGHT = 80;
export const HTML_RENDER_MAX_HEIGHT = 2000;
export const HTML_RENDER_DEFAULT_HEIGHT = 360;

const MIB = 1024 * 1024;
const MAX_HTML_FILE_BYTES = 5 * MIB;
const MAX_PAGE_BYTES = 12 * MIB;
const HTML_FILE_EXT = /\.html?$/i;
const HTML_DOC_START = /^\s*<(?:!doctype\s+html|html)[\s>]/i;
const RENDER_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;

/** Isolated CSP for sandboxed HTML render frames (separate from the host app's strict CSP). */
export const HTML_RENDER_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: https:",
  "font-src data: https:",
  "media-src data:",
  "connect-src 'none'",
  "object-src 'none'",
  "frame-ancestors 'self'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

export function rendersDir(): string {
  return path.join(HARNESS_DIR, "renders");
}

export function clampHtmlRenderHeight(height: unknown): number {
  const n = typeof height === "number" && Number.isFinite(height) ? height : HTML_RENDER_DEFAULT_HEIGHT;
  return Math.min(HTML_RENDER_MAX_HEIGHT, Math.max(HTML_RENDER_MIN_HEIGHT, Math.round(n)));
}

// Viewport height units inside auto-sizing frames cause infinite growth loops.
const HTML_CSS_SOURCE =
  /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<script(?=[\s/>])((?:=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)|[^>])*)(?:>|$)([\s\S]*?)(?:<\/script\s*>|$)|<style(?=[\s/>])[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|<[a-z]((?:=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)|[^>])*)/gi;
const TAG_STYLE =
  /\sstyle\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))|=\s*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^\s>]*)/gi;
const SCRIPT_STYLE =
  /<!--[\s\S]*?(?:-->|$)|<style(?=[\s/>])[^>]*(?:>|$)([\s\S]*?)(?:<\/style\s*>|$)|(?:\s|\.)style(?:\.[a-zA-Z]+)?\s*=\s*(?:"([^"]*)(?:"|$)|'([^']*)(?:'|$)|([^\s>]+))/gi;
const VIEWPORT_HEIGHT_UNIT =
  /(?<![\w.+/\\-])[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?[sld]?v(?:h|b|max)(?![\w-])/i;
const CSS_VIEWPORT_HEIGHT_UNIT = new RegExp(
  String.raw`\\[\s\S]|url\((?!\s*["'])[^)]*\)?|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\(?:\r\n|[\s\S])|[^"\\\r\n\f])*"?|'(?:\\(?:\r\n|[\s\S])|[^'\\\r\n\f])*'?|(${VIEWPORT_HEIGHT_UNIT.source})`,
  "gi",
);

function findInCss(css: string): string | undefined {
  for (const [, found] of css.matchAll(CSS_VIEWPORT_HEIGHT_UNIT)) {
    if (found !== undefined) return found;
  }
  return undefined;
}

function findViewportHeight(source: string, pattern: RegExp): string | undefined {
  for (const [, ...captures] of source.matchAll(pattern)) {
    for (const css of captures) {
      const found = css === undefined ? undefined : VIEWPORT_HEIGHT_UNIT.exec(css)?.[0];
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

export function findViewportHeightUnit(html: string): string | undefined {
  for (const [, scriptTag, script, sheet, tag] of html.matchAll(HTML_CSS_SOURCE)) {
    const found =
      script !== undefined
        ? findViewportHeight(scriptTag ?? "", TAG_STYLE) ?? findViewportHeight(script, SCRIPT_STYLE)
        : tag !== undefined
          ? findViewportHeight(tag, TAG_STYLE)
          : findInCss(sheet ?? "");
    if (found !== undefined) return found;
  }
  return undefined;
}

const IMG_TAG_RE = /<img\b([^>]*)>/gi;
const SRC_ATTR_RE = /(\bsrc\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

function decodeAttr(s: string): string {
  return s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
}

/** Inline local workspace images referenced by <img src="..."> as data: URIs so they work inside opaque-origin frames. */
export function inlineLocalImages(html: string, resolveImg: (rawSrc: string) => string | null): string {
  return html.replace(IMG_TAG_RE, (full, attrs: string) => {
    const m = SRC_ATTR_RE.exec(attrs);
    if (!m) return full;
    const raw = decodeAttr(m[2] ?? m[3] ?? m[4] ?? "").trim();
    if (!raw || /^(?:https?:|data:|blob:|#|\/\/)/i.test(raw)) return full;
    const dataUrl = resolveImg(raw);
    if (!dataUrl) return full;
    const replaced = attrs.replace(SRC_ATTR_RE, `$1"${dataUrl}"`);
    return `<img${replaced}>`;
  });
}

const BOOTSTRAP_STYLE = `<style data-tandem-base>
*, *::before, *::after { box-sizing: border-box; }
html { background: transparent !important; color-scheme: light dark; }
body {
  margin: 0;
  padding: 6px;
  background: transparent !important;
  color: var(--foreground, #141413);
  font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif);
  font-size: 13.5px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
  overflow-x: auto;
}
img { max-width: 100%; height: auto; }
img[src]:not(a img) { cursor: zoom-in; }
</style>`;

const BOOTSTRAP_SCRIPT = `<script data-tandem-bootstrap>(function(){
  function applyTheme(t){
    if(!t||typeof t!=="object")return;
    var root=document.documentElement;
    if(t.appearance==="dark"||t.appearance==="light"){
      root.style.colorScheme=t.appearance;
      root.dataset.theme=t.appearance;
    }
    var vars=t.vars;
    if(vars&&typeof vars==="object"){
      for(var k in vars){
        if(k.indexOf("--")===0&&typeof vars[k]==="string")root.style.setProperty(k,vars[k]);
      }
    }
  }
  try{
    var h=location.hash||"";
    var m=/(?:^|[#&])tandem-theme=([^&]+)/.exec(h);
    if(m)applyTheme(JSON.parse(decodeURIComponent(m[1])));
  }catch(_){}

  var lastH=0,raf=0;
  function measure(){
    raf=0;
    var b=document.body;
    if(!b)return;
    var r=b.getBoundingClientRect();
    var h=Math.ceil(Math.max(b.scrollHeight,b.offsetHeight,r.height));
    if(h>0&&Math.abs(h-lastH)>=2){
      lastH=h;
      try{window.parent.postMessage({type:"tandem:size",height:h},"*");}catch(_){}
    }
  }
  function schedule(){if(!raf)raf=requestAnimationFrame(measure);}

  window.addEventListener("message",function(ev){
    var d=ev.data;
    if(!d||typeof d!=="object")return;
    if(d.type==="tandem:theme"){applyTheme(d);schedule();}
    else if(d.type==="tandem:measure"){lastH=0;schedule();}
  });

  function start(){
    schedule();
    if(typeof ResizeObserver==="function"){
      var ro=new ResizeObserver(schedule);
      if(document.documentElement)ro.observe(document.documentElement);
      if(document.body)ro.observe(document.body);
    }
    if(document.fonts&&document.fonts.ready)document.fonts.ready.then(schedule);
  }
  if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",start);
  else start();
  window.addEventListener("load",schedule);

  document.addEventListener("click",function(ev){
    var target=ev.target;
    if(!(target instanceof Element))return;
    var link=target.closest("a[href]");
    if(link){
      var href=link.getAttribute("href")||"";
      if(/^https?:\\/\\//i.test(href)){
        ev.preventDefault();
        try{window.parent.postMessage({type:"tandem:open-link",url:href},"*");}catch(_){}
      }
      return;
    }
    var img=target.closest("img[src]");
    if(img){
      var src=img.currentSrc||img.getAttribute("src")||"";
      if(!src||!/^(?:https?:\\/\\/|data:image\\/)/i.test(src))return;
      var all=Array.prototype.slice.call(document.querySelectorAll("img[src]")).filter(function(el){
        if(el.closest("a[href]"))return false;
        var s=el.currentSrc||el.getAttribute("src")||"";
        return /^(?:https?:\\/\\/|data:image\\/)/i.test(s);
      });
      var idx=all.indexOf(img);
      if(idx<0)return;
      ev.preventDefault();
      var imgs=all.map(function(el){return{src:el.currentSrc||el.getAttribute("src")||"",name:(el.getAttribute("alt")||"Image").trim()||"Image"};});
      try{window.parent.postMessage({type:"tandem:open-image",images:imgs,index:idx},"*");}catch(_){}
    }
  },true);
})();</script>`;

export function injectHtmlRenderBootstrap(rawHtml: string): string {
  const injection = `${BOOTSTRAP_STYLE}\n${BOOTSTRAP_SCRIPT}\n`;
  if (/<head\b[^>]*>/i.test(rawHtml)) {
    return rawHtml.replace(/<head\b[^>]*>/i, (m) => `${m}\n${injection}`);
  }
  if (/<html\b[^>]*>/i.test(rawHtml)) {
    return rawHtml.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head><meta charset="utf-8">\n${injection}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">\n${injection}</head><body>${rawHtml}</body></html>`;
}

export function prepareHtmlRender(rawHtml: string, resolveImg: (rawSrc: string) => string | null): string {
  const vh = findViewportHeightUnit(rawHtml);
  if (vh) {
    throw new Error(
      `The page uses a viewport height unit (${vh}). The frame grows to fit content, so viewport height units cause a resize loop. Let content set the height or use fixed pixel heights.`,
    );
  }
  const inlined = inlineLocalImages(rawHtml, resolveImg);
  const prepared = injectHtmlRenderBootstrap(inlined);
  const bytes = Buffer.byteLength(prepared, "utf8");
  if (bytes > MAX_PAGE_BYTES) {
    throw new Error(`Rendered HTML is ${(bytes / MIB).toFixed(1)} MiB (max ${(MAX_PAGE_BYTES / MIB).toFixed(0)} MiB). Use smaller images.`);
  }
  return prepared;
}

export function saveHtmlRender(preparedHtml: string, dir = rendersDir()): string {
  const id = randomBytes(12).toString("base64url");
  fs.mkdirSync(dir, { recursive: true });
  writeFileAtomic(path.join(dir, `${id}.html`), preparedHtml);
  return id;
}

export function readHtmlRender(id: unknown, dir = rendersDir()): string {
  if (typeof id !== "string" || !RENDER_ID_RE.test(id)) {
    throw new ApiError("bad_request", "invalid render id");
  }
  const file = path.join(dir, `${id}.html`);
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e: any) {
    throw new ApiError(e?.code === "ENOENT" ? "not_found" : "bad_request", e?.code === "ENOENT" ? "render not found" : String(e?.message ?? e));
  }
}

export function registerHtmlRender() {
  registerMethod("htmlRender.read", async (p) => {
    const html = readHtmlRender(p.id);
    return { html };
  });
}

function resolveLocalImageForHost(h: Host, rawSrc: string): string | null {
  try {
    const decoded = rawSrc.startsWith("file://") ? decodeURIComponent(new URL(rawSrc).pathname) : decodeURIComponent(rawSrc.split(/[?#]/, 1)[0]);
    const ext = path.extname(decoded).slice(1).toLowerCase();
    if (!IMAGE_MIME[ext]) return null;
    return readImage(h, decoded).dataUrl;
  } catch {
    return null;
  }
}

export function htmlRenderTool(h: Host) {
  return {
    name: HTML_RENDER_TOOL_NAME,
    label: "Render visual",
    description:
      "Render a self-contained HTML visual (chart, diagram, comparison table, UI mockup, or image gallery) inline in the chat transcript above your reply. " +
      "Pass inline `html` (with inline <style> and <script>) or a local `.html` `path`. " +
      "Theme CSS variables are injected automatically on `:root` for both light and dark modes: " +
      "--background, --foreground, --muted, --muted-foreground, --card, --card-foreground, --popover, --secondary, --border, --ring, " +
      "--primary, --primary-foreground, --accent, --accent-foreground, --destructive, --destructive-foreground, --warning, --success, --info, " +
      "--code-background, --chart-1 through --chart-6, --radius, --font-sans, --font-mono. " +
      "Use these variables instead of hardcoded colors. Leave html and body transparent (no outer page background or outer frame card). " +
      "Do not use vh/dvh/svh/lvh/vb/vmax units or `height: 100%` on html/body — the frame auto-resizes to fit content. " +
      "Local <img src> paths inside the workspace are inlined automatically.",
    promptSnippet: "html_render: render an interactive HTML chart, diagram, mockup, or visual inline in the chat",
    parameters: Type.Object({
      title: Type.String({ description: "Short title for the visual (e.g. 'Architecture diagram' or 'UI options')" }),
      html: Type.Optional(Type.String({ description: "Self-contained HTML string with inline <style> and <script>." })),
      path: Type.Optional(Type.String({ description: "Path to a local .html file instead of passing inline html." })),
      height: Type.Optional(Type.Number({ description: "Estimated initial height in CSS pixels (80–2000). Frame auto-resizes to fit content." })),
    }),
    async execute(_id: string, params: any) {
      const err = (text: string) => ({ content: [{ type: "text", text }], details: {}, isError: true });
      const title = String(params.title ?? "").trim().slice(0, 160) || "Visual";
      const hasHtml = typeof params.html === "string" && params.html.trim().length > 0;
      const hasPath = typeof params.path === "string" && params.path.trim().length > 0;
      if (hasHtml === hasPath) {
        return err("Pass exactly one of `html` or `path`.");
      }
      let raw = "";
      if (hasPath) {
        const abs = realResolve(h.cwd, params.path.trim());
        if (!isInside(h.guard.root, abs) && !h.guard.allowsOutside(abs)) {
          return err(`Path is outside the project: ${params.path}`);
        }
        if (!HTML_FILE_EXT.test(abs)) {
          return err("`path` must point to a .html or .htm file.");
        }
        let st: fs.Stats;
        try {
          st = fs.statSync(abs);
        } catch {
          return err(`File not found: ${params.path}`);
        }
        if (!st.isFile() || st.size > MAX_HTML_FILE_BYTES) {
          return err(`HTML file must be a regular file up to ${MAX_HTML_FILE_BYTES / MIB} MiB.`);
        }
        raw = fs.readFileSync(abs, "utf8");
        if (!HTML_DOC_START.test(raw)) {
          return err("HTML file must start with <!doctype html> or <html>.");
        }
      } else {
        raw = params.html;
      }
      const height = clampHtmlRenderHeight(params.height);
      try {
        const prepared = prepareHtmlRender(raw, (src) => resolveLocalImageForHost(h, src));
        const renderId = saveHtmlRender(prepared);
        return {
          content: [{ type: "text", text: `Rendered "${title}" inline in the thread. Do not restate its full contents in your reply.` }],
          details: {
            htmlRenderId: renderId,
            htmlRenderTitle: title,
            htmlRenderHeight: height,
          },
        };
      } catch (e: any) {
        return err(String(e?.message ?? e));
      }
    },
  };
}
