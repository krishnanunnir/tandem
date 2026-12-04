/** A small, safe markdown renderer (escape first, then structure) + code highlighting. */

import { esc } from "./util";
import { iconHtml } from "./icons";

const KW = new Set(
  (
    "if else elif for while do return function def class const let var import from export default new try catch except finally " +
    "raise throw async await yield with as in of is not and or None null undefined true false True False self this lambda pass break continue " +
    "switch case static public private protected interface type enum struct fn impl use mod pub mut match package func go defer select chan"
  ).split(" "),
);
const HASH_COMMENT = new Set(["py", "python", "sh", "bash", "shell", "zsh", "yaml", "yml", "toml", "rb", "ruby", "r", "perl", "dockerfile", "makefile", "conf", "ini"]);
const EXT_LANG: Record<string, string> = {
  ts: "ts", tsx: "ts", js: "js", jsx: "js", mjs: "js", cjs: "js", py: "py", rs: "rust", go: "go", sh: "sh", bash: "sh", zsh: "sh",
  yml: "yaml", yaml: "yaml", toml: "toml", rb: "rb", json: "json", css: "css", html: "html", c: "c", h: "c", cpp: "cpp", java: "java",
  kt: "kotlin", swift: "swift", md: "md", txt: "text",
};

export function langForPath(path: string) {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (/(^|\/)(Dockerfile|Makefile)$/i.test(path)) return "sh";
  return EXT_LANG[ext] ?? "";
}

const TOKEN_TAIL =
  "|(\"(?:\\\\.|[^\"\\\\\\n])*\"|'(?:\\\\.|[^'\\\\\\n])*'|`(?:\\\\.|[^`\\\\])*`)" +
  "|\\b(\\d+(?:\\.\\d+)?)\\b" +
  "|\\b([A-Za-z_][\\w]*)(?=\\s*\\()" +
  "|\\b([A-Za-z_]\\w*)\\b";
// Precompiled once: an unclosed /* or <!-- runs to the end of input, so highlighting stays O(n).
const RX_HASH = new RegExp("(#.*$)" + TOKEN_TAIL, "gm");
const RX_SLASH = new RegExp("(\\/\\/.*$|\\/\\*[\\s\\S]*?(?:\\*\\/|$(?![\\s\\S]))|<!--[\\s\\S]*?(?:-->|$(?![\\s\\S])))" + TOKEN_TAIL, "gm");

export function highlight(code: string, lang?: string) {
  lang = (lang || "").toLowerCase();
  if (["", "text", "txt", "plain", "diff", "md", "markdown"].includes(lang)) return esc(code);
  if (code.length > 200_000) return esc(code);
  const rx = HASH_COMMENT.has(lang) ? RX_HASH : RX_SLASH;
  rx.lastIndex = 0;
  let out = "";
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = rx.exec(code))) {
    out += esc(code.slice(last, m.index));
    if (m[1]) out += `<span class="tk-com">${esc(m[1])}</span>`;
    else if (m[2]) out += `<span class="tk-str">${esc(m[2])}</span>`;
    else if (m[3]) out += `<span class="tk-num">${esc(m[3])}</span>`;
    else if (m[4]) out += KW.has(m[4]) ? `<span class="tk-kw">${esc(m[4])}</span>` : `<span class="tk-fn">${esc(m[4])}</span>`;
    else if (m[5]) out += KW.has(m[5]) ? `<span class="tk-kw">${esc(m[5])}</span>` : esc(m[5]);
    last = rx.lastIndex;
    if (m[0].length === 0) rx.lastIndex++;
  }
  return out + esc(code.slice(last));
}

const LINK_ATTRS = 'target="_blank" rel="noopener noreferrer"';
// A URL may hold balanced parentheses (Wikipedia-style foo_(bar)); an unbalanced ")" ends it.
const URL_CHAR = String.raw`(?:[^\s<()]|\([^\s<()]*\))`;
const AUTOLINK = new RegExp(String.raw`(^|[\s(])(https?:\/\/${URL_CHAR}+)`, "g");
const MD_LINK = new RegExp(String.raw`\[([^\]]+)\]\(((?:https?:\/\/|mailto:|\/|#)${URL_CHAR}*)\)`, "g");

function emphasis(s: string) {
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>").replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<em>$2</em>").replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, "$1<em>$2</em>");
  return s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
}

function inline(text: string) {
  const codes: string[] = [];
  let s = text.replace(/`([^`\n]+)`/g, (_, c) => {
    codes.push(c);
    return `\u0000${codes.length - 1}\u0000`;
  });
  s = esc(s);
  // Links and images are stashed like inline code, so emphasis never runs inside a URL or an attribute.
  const links: string[] = [];
  const stash = (html: string) => (links.push(html), `\u0001${links.length - 1}\u0001`);
  // Local paths load through files.read in viz.ts; remote images stay links (the desktop CSP blocks them anyway).
  s = s.replace(/!\[([^\]]*)\]\(((?![a-z][\w+.-]*:)[^\s()]+\.(?:png|jpe?g|gif|webp|svg))\)/gi, (_, a, u) => stash(`<img class="md-img" data-local-src="${u}" alt="${a}">`));
  s = s.replace(MD_LINK, (_, t, u) => stash(`<a href="${u}" ${LINK_ATTRS}>${emphasis(t)}</a>`)); // link text is never autolinked
  s = s.replace(AUTOLINK, (_, p, u: string) => {
    const tail = u.match(/(?:[.,;:!?'"]|&quot;|&#39;)+$/)?.[0] ?? "";
    const url = u.slice(0, u.length - tail.length);
    return `${p}${stash(`<a href="${url}" ${LINK_ATTRS}>${url}</a>`)}${tail}`;
  });
  s = emphasis(s).replace(/\u0001(\d+)\u0001/g, (_, i) => links[+i]);
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[+i])}</code>`);
}

const COPY = iconHtml("copy");
export function codeBlockHtml(code: string, lang: string) {
  return (
    `<div class="codeblock"><div class="cb-head"><span>${esc(lang || "code")}</span>` +
    `<button class="copy-btn" data-copy-code>${COPY}Copy</button></div>` +
    `<pre><code>${highlight(code, lang)}</code></pre></div>`
  );
}

/** Rendered as an <img>, so scripts, handlers and external loads inside the SVG never run. */
function svgBlockHtml(code: string) {
  const svg = /\sxmlns=/.test(code) ? code : code.replace(/<svg\b/, '<svg xmlns="http://www.w3.org/2000/svg"');
  const img = /<\/svg>/.test(code) ? `<img class="viz-img" alt="SVG image" src="data:image/svg+xml;charset=utf-8,${esc(encodeURIComponent(svg))}">` : "";
  return `<div class="viz">${img}<details class="viz-src"${img ? "" : " open"}><summary>Source</summary>${codeBlockHtml(code, "svg")}</details></div>`;
}

/** viz.ts renders the diagram and closes the source; a parse error leaves the source open. */
function mermaidBlockHtml(code: string) {
  return `<div class="viz" data-mermaid><div class="viz-out"></div><details class="viz-src" open><summary>Source</summary>${codeBlockHtml(code, "mermaid")}</details></div>`;
}

export function markdown(src: string): string {
  const lines = String(src || "").replace(/\r\n?/g, "\n").split("\n");
  let html = "";
  let i = 0;
  const isBlockStart = (l: string) => /^(\s*<svg\b|```|~~~|#{1,6}\s|>\s?|\s*([-*+]|\d+[.)])\s+|\s*(---|\*\*\*|___)\s*$|\|)/.test(l);
  while (i < lines.length) {
    const line = lines[i];
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^\s*(```|~~~)\s*([\w+#.-]*)/))) {
      const fence = m[1];
      const lang = m[2];
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) buf.push(lines[i++]);
      i++;
      const code = buf.join("\n");
      const l = lang.toLowerCase();
      html += l === "svg" ? svgBlockHtml(code) : l === "mermaid" ? mermaidBlockHtml(code) : codeBlockHtml(code, lang);
      continue;
    }
    if (/^\s*<svg\b/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && (buf.push(lines[i++]), !/<\/svg>/.test(buf[buf.length - 1])));
      html += svgBlockHtml(buf.join("\n"));
      continue;
    }
    if (!line.trim()) {
      i++;
      continue;
    }
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      const n = Math.min(m[1].length, 4);
      html += `<h${n}>${inline(m[2])}</h${n}>`;
      i++;
      continue;
    }
    if (/^\s*(---|\*\*\*|___)\s*$/.test(line)) {
      html += "<hr>";
      i++;
      continue;
    }
    if (/^>\s?/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ""));
      html += `<blockquote>${markdown(buf.join("\n"))}</blockquote>`;
      continue;
    }
    if (/^\|.*\|\s*$/.test(line) && i + 1 < lines.length && /^\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const row = (l: string) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
      const head = row(line);
      i += 2;
      const body: string[][] = [];
      while (i < lines.length && /^\|.*\|\s*$/.test(lines[i])) body.push(row(lines[i++]));
      html +=
        '<div class="table-wrap"><table><thead><tr>' + head.map((c) => `<th>${inline(c)}</th>`).join("") + "</tr></thead><tbody>" +
        body.map((r) => "<tr>" + r.map((c) => `<td>${inline(c)}</td>`).join("") + "</tr>").join("") + "</tbody></table></div>";
      continue;
    }
    if ((m = line.match(/^(\s*)([-*+]|\d+[.)])\s+/))) {
      const ordered = /\d/.test(m[2]);
      const start = ordered ? parseInt(m[2], 10) : 1;
      const baseIndent = m[1].length;
      const items: string[][] = [];
      while (i < lines.length) {
        const lm = lines[i].match(/^(\s*)([-*+]|\d+[.)])\s+(.*)$/);
        if (lm && lm[1].length <= baseIndent + 1) {
          items.push([lm[3]]);
          i++;
          continue;
        }
        if (items.length && lines[i].trim() && /^\s+/.test(lines[i])) {
          items[items.length - 1].push(lines[i].replace(/^\s{1,4}/, ""));
          i++;
          continue;
        }
        if (items.length && !lines[i].trim() && i + 1 < lines.length && /^(\s*)([-*+]|\d+[.)])\s+/.test(lines[i + 1])) {
          i++;
          continue;
        }
        break;
      }
      const tag = ordered ? "ol" : "ul";
      html +=
        `<${tag}${ordered && start !== 1 ? ` start="${start}"` : ""}>` +
        items
          .map((parts) => {
            const [first, ...rest] = parts;
            const task = first.match(/^\[([ xX])\]\s+(.*)$/);
            const head = task ? `${task[1] === " " ? "☐" : "☑"} ${inline(task[2])}` : inline(first);
            return `<li>${head}${rest.length ? markdown(rest.join("\n")) : ""}</li>`;
          })
          .join("") +
        `</${tag}>`;
      continue;
    }
    const buf = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) buf.push(lines[i++]);
    html += `<p>${buf.map(inline).join("<br>")}</p>`;
  }
  return html;
}
