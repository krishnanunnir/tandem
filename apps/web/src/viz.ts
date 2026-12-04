/** Fills in what markdown() leaves for the DOM: local images and mermaid diagrams. */

import { pcall } from "./actions";
import { openLightbox } from "./components/Lightbox";

let mermaid: Promise<typeof import("mermaid").default> | null = null;
let seq = 0;

export function hydrateViz(root: HTMLElement, theme: string) {
  for (const img of root.querySelectorAll<HTMLImageElement>("img[data-local-src]:not([src])")) {
    const path = img.dataset.localSrc!;
    img.src = "data:,"; // marks it as started
    pcall<{ dataUrl: string }>("files.read", { path, image: true })
      .then((r) => {
        img.src = r.dataUrl;
        img.style.cursor = "zoom-in";
        img.addEventListener("click", () => openLightbox([{ src: r.dataUrl, name: img.alt || path }], 0));
      })
      .catch(() => img.replaceWith(Object.assign(document.createElement("code"), { textContent: path, title: "Image not readable" })));
  }
  const boxes = [...root.querySelectorAll<HTMLElement>("[data-mermaid]")].filter((b) => b.dataset.theme !== theme);
  if (!boxes.length) return;
  mermaid ??= import("mermaid").then((m) => m.default);
  mermaid.then(async (m) => {
    m.initialize({ startOnLoad: false, securityLevel: "strict", theme: theme === "dark" ? "dark" : "default" });
    for (const box of boxes) {
      box.dataset.theme = theme;
      const code = box.querySelector("pre")?.textContent ?? "";
      // parse first: render() leaves an error diagram in <body> on bad input.
      if (!(await m.parse(code, { suppressErrors: true }))) continue;
      try {
        box.querySelector(".viz-out")!.innerHTML = (await m.render(`mmd-${++seq}`, code)).svg;
        box.querySelector("details")!.open = false;
      } catch {
        // the source stays open as the fallback
      }
    }
  });
}
