/**
 * Fullscreen image lightbox: shared by read-image strips, expanded tool previews,
 * user-attached images, and images clicked inside inline HTML renders.
 */

import { useEffect, useState } from "react";
import { Icon } from "../icons";
import { cx } from "../util";
import { layers } from "./common";

export interface LightboxImage {
  src: string;
  name: string;
}

interface LightboxState {
  images: LightboxImage[];
  index: number;
}

let showLightbox: ((state: LightboxState) => void) | null = null;

export function openLightbox(images: LightboxImage[], index = 0) {
  if (!images.length || !showLightbox) return;
  showLightbox({ images, index: Math.max(0, Math.min(index, images.length - 1)) });
}

export function LightboxHost() {
  const [state, setState] = useState<LightboxState | null>(null);
  const [zoomed, setZoomed] = useState(false);

  useEffect(() => {
    showLightbox = (next) => {
      setZoomed(false);
      setState(next);
    };
    return () => {
      showLightbox = null;
    };
  }, []);

  useEffect(() => {
    if (!state) return;
    layers.modals++;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setState(null);
      } else if (e.key === "ArrowLeft" && state.images.length > 1) {
        e.preventDefault();
        setZoomed(false);
        setState((s) => (s ? { ...s, index: (s.index - 1 + s.images.length) % s.images.length } : null));
      } else if (e.key === "ArrowRight" && state.images.length > 1) {
        e.preventDefault();
        setZoomed(false);
        setState((s) => (s ? { ...s, index: (s.index + 1) % s.images.length } : null));
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      layers.modals--;
      window.removeEventListener("keydown", onKey, true);
    };
  }, [state]);

  if (!state) return null;
  const cur = state.images[state.index] ?? state.images[0];
  const multi = state.images.length > 1;
  const step = (delta: number) => {
    setZoomed(false);
    setState((s) => (s ? { ...s, index: (s.index + delta + s.images.length) % s.images.length } : null));
  };

  return (
    <div className="lightbox-bg" role="dialog" aria-modal="true" aria-label={cur.name} onClick={(e) => e.target === e.currentTarget && setState(null)}>
      <div className="lightbox-bar">
        <span className="lightbox-name" title={cur.name}>{cur.name}</span>
        {multi && (
          <span className="lightbox-count mono">
            {state.index + 1} / {state.images.length}
          </span>
        )}
        <button className="lightbox-close" type="button" title="Close (Esc)" aria-label="Close" onClick={() => setState(null)}>
          <Icon name="x" />
        </button>
      </div>
      <div className={cx("lightbox-stage", zoomed && "zoomed")} onClick={(e) => e.target === e.currentTarget && setState(null)}>
        {multi && (
          <button
            className="lightbox-nav prev"
            type="button"
            title="Previous image (←)"
            aria-label="Previous image"
            onClick={(e) => {
              e.stopPropagation();
              step(-1);
            }}
          >
            <Icon name="chevleft" />
          </button>
        )}
        <img
          className={cx("lightbox-img", zoomed && "zoomed")}
          src={cur.src}
          alt={cur.name}
          onClick={(e) => {
            e.stopPropagation();
            setZoomed((z) => !z);
          }}
        />
        {multi && (
          <button
            className="lightbox-nav next"
            type="button"
            title="Next image (→)"
            aria-label="Next image"
            onClick={(e) => {
              e.stopPropagation();
              step(1);
            }}
          >
            <Icon name="chev" />
          </button>
        )}
      </div>
    </div>
  );
}
