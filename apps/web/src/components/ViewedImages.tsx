/**
 * Inline image previews for files the agent opened via `read`:
 * - ViewedImagesStrip: wrapped thumbnail strip shown directly beneath a collapsed
 *   Activity run or ToolsRow (mirrors T3 Code's ViewedImagesTimelineRow).
 * - ReadImagePreview: larger preview shown inside an expanded `read` ToolRow.
 * Both share an in-memory cache over `files.read({ path, image: true })` and
 * open Tandem's fullscreen Lightbox on click.
 */

import { memo, useEffect, useState } from "react";
import { pcall } from "../actions";
import { Icon } from "../icons";
import { openLightbox, type LightboxImage } from "./Lightbox";

const MAX_CACHE = 120;
const imageCache = new Map<string, string>();
const inflight = new Map<string, Promise<string | null>>();

function remember(key: string, dataUrl: string) {
  imageCache.delete(key);
  imageCache.set(key, dataUrl);
  if (imageCache.size > MAX_CACHE) {
    const oldest = imageCache.keys().next().value;
    if (oldest !== undefined) imageCache.delete(oldest);
  }
}

function loadReadImage(path: string): Promise<string | null> {
  const cached = imageCache.get(path);
  if (cached) return Promise.resolve(cached);
  const existing = inflight.get(path);
  if (existing) return existing;
  const p = pcall<{ dataUrl: string }>("files.read", { path, image: true })
    .then((r) => {
      if (r?.dataUrl) {
        remember(path, r.dataUrl);
        return r.dataUrl;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => inflight.delete(path));
  inflight.set(path, p);
  return p;
}

function fileName(p: string): string {
  const clean = p.replace(/\\/g, "/");
  return clean.slice(clean.lastIndexOf("/") + 1) || p;
}

function useLoadedImages(paths: string[]) {
  const key = paths.join("\0");
  const [urls, setUrls] = useState<Record<string, string | null>>(() => {
    const init: Record<string, string | null> = {};
    for (const p of paths) {
      const c = imageCache.get(p);
      if (c) init[p] = c;
    }
    return init;
  });

  useEffect(() => {
    let alive = true;
    for (const p of paths) {
      const cached = imageCache.get(p);
      if (cached) {
        setUrls((prev) => (prev[p] === cached ? prev : { ...prev, [p]: cached }));
        continue;
      }
      void loadReadImage(p).then((url) => {
        if (!alive) return;
        setUrls((prev) => (prev[p] === url ? prev : { ...prev, [p]: url }));
      });
    }
    return () => {
      alive = false;
    };
  }, [key]);

  return urls;
}

export const ViewedImagesStrip = memo(function ViewedImagesStrip({ paths }: { paths: string[] }) {
  const urls = useLoadedImages(paths);
  if (!paths.length) return null;

  const openAt = (targetPath: string) => {
    const gallery: LightboxImage[] = [];
    let index = 0;
    for (const p of paths) {
      const src = urls[p];
      if (!src) continue;
      if (p === targetPath) index = gallery.length;
      gallery.push({ src, name: fileName(p) });
    }
    if (gallery.length) openLightbox(gallery, index);
  };

  return (
    <div className="viewed-imgs turn" role="group" aria-label="Viewed images">
      {paths.map((p) => {
        const src = urls[p];
        const name = fileName(p);
        if (src === null) {
          return (
            <div key={p} className="viewed-img-miss" title={p}>
              <Icon name="image" />
              <span>{name}</span>
            </div>
          );
        }
        if (!src) {
          return <div key={p} className="viewed-img-skel" aria-label={`Loading ${name}`} />;
        }
        return (
          <button key={p} type="button" className="viewed-img-btn" title={`View ${name}`} onClick={() => openAt(p)}>
            <img src={src} alt={name} loading="lazy" />
            <span className="viewed-img-cap">{name}</span>
          </button>
        );
      })}
    </div>
  );
});

export const ReadImagePreview = memo(function ReadImagePreview({ path }: { path: string }) {
  const [src, setSrc] = useState<string | null | undefined>(() => imageCache.get(path));
  const name = fileName(path);

  useEffect(() => {
    let alive = true;
    const cached = imageCache.get(path);
    if (cached) {
      setSrc(cached);
      return;
    }
    void loadReadImage(path).then((url) => {
      if (alive) setSrc(url);
    });
    return () => {
      alive = false;
    };
  }, [path]);

  if (src === null) {
    return (
      <div className="tool-img-miss">
        <Icon name="image" />
        <span>Image unavailable ({name})</span>
      </div>
    );
  }
  if (!src) {
    return <div className="tool-img-skel" aria-label={`Loading ${name}`} />;
  }
  return (
    <div className="tool-img-wrap">
      <button type="button" className="tool-img-btn" title={`Open ${name}`} onClick={() => openLightbox([{ src, name }], 0)}>
        <img src={src} alt={name} loading="lazy" />
      </button>
    </div>
  );
});
