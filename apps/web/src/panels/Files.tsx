import { useEffect, useMemo, useState } from "react";
import { Icon } from "../icons";
import { pcall } from "../actions";
import type { ProjectView } from "../store";
import { highlight, langForPath } from "../markdown";
import { CopyButton } from "../components/common";
import { composer } from "../components/composerApi";
import { cx } from "../util";

interface Entry {
  name: string;
  path: string;
  dir: boolean;
}

function sortEntries(list: Entry[]) {
  return [...list].sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
}

function Tree({ dir, depth, open, toggle, sel, onSel, lister }: { dir: string; depth: number; open: Set<string>; toggle: (p: string) => void; sel: string | null; onSel: (p: string) => void; lister: (dir: string) => Promise<Entry[]> }) {
  const [items, setItems] = useState<Entry[] | null>(null);
  useEffect(() => {
    let off = false;
    lister(dir).then((r) => !off && setItems(r), () => !off && setItems([]));
    return () => {
      off = true;
    };
  }, [dir, lister]);
  if (!items) return <div className="ft-row muted" style={{ paddingLeft: 10 + depth * 14 }}>…</div>;
  if (!items.length && depth === 0) return <div className="wp-empty">Empty folder</div>;
  return (
    <>
      {items.map((e) => (
        <div key={e.path}>
          <button className={cx("ft-row", sel === e.path && "on")} style={{ paddingLeft: 8 + depth * 14 }} onClick={() => (e.dir ? toggle(e.path) : onSel(e.path))} title={e.path}>
            {e.dir ? <Icon name="chev" className={cx("chev", open.has(e.path) && "open")} /> : <span className="chev-sp" />}
            <Icon name={e.dir ? "folder" : "file"} className="ft-ic" />
            <span className="ft-name">{e.name}</span>
          </button>
          {e.dir && open.has(e.path) && <Tree dir={e.path} depth={depth + 1} open={open} toggle={toggle} sel={sel} onSel={onSel} lister={lister} />}
        </div>
      ))}
    </>
  );
}

export function CodeView({ text, path }: { text: string; path: string }) {
  const html = useMemo(() => highlight(text, langForPath(path)), [text, path]);
  const n = useMemo(() => text.split("\n").length, [text]);
  const gutter = useMemo(() => Array.from({ length: n }, (_, i) => i + 1).join("\n"), [n]);
  return (
    <div className="code-view">
      <pre className="gutter" aria-hidden>
        {gutter}
      </pre>
      <pre className="code">
        <code dangerouslySetInnerHTML={{ __html: html }} />
      </pre>
    </div>
  );
}

export default function Files({ view }: { view: ProjectView }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [sel, setSel] = useState<string | null>(null);
  const [file, setFile] = useState<{ text: string; truncated?: boolean; binary?: boolean; size?: number } | null>(null);
  const [key, setKey] = useState(0);

  const lister = useMemo(() => {
    return async (dir: string) => {
      const r = await pcall<Entry[]>("files.list", dir ? { dir } : {}).catch(() => []);
      return sortEntries(Array.isArray(r) ? r : []);
    };
  }, [view.id, key]);

  useEffect(() => {
    setOpen(new Set());
    setSel(null);
    setFile(null);
  }, [view.id]);

  useEffect(() => {
    if (!sel) return setFile(null);
    let off = false;
    setFile(null);
    pcall("files.read", { path: sel })
      .then((r) => !off && setFile(r))
      .catch((e) => {
        if (off) return;
        setFile({ text: "", binary: false, size: 0, truncated: false, error: e.message } as any);
      });
    return () => {
      off = true;
    };
  }, [view.id, sel]);

  return (
    <div className={cx("files", sel && "has-sel")}>
      <div className="wp-head">
        <span className="faint small">{view.state?.project ?? ""}</span>
        <div className="grow" />
        <button className="icon-btn sm" title="Refresh" onClick={() => setKey((k) => k + 1)}>
          <Icon name="refresh" />
        </button>
      </div>
      <div className="ft">
        <Tree key={key} dir="" depth={0} open={open} toggle={(p) => setOpen((s) => { const n = new Set(s); n.has(p) ? n.delete(p) : n.add(p); return n; })} sel={sel} onSel={setSel} lister={lister} />
      </div>
      {sel && (
        <div className="fv tool-out">
          <div className="lbl">
            <span className="fv-path">{"\u200e" + sel + "\u200e"}</span>
            <span className="fv-acts">
              <button
                className="copy-btn"
                title="Mention in message"
                onClick={() => {
                  const ref = "@" + (/\s/.test(sel) ? `"${sel}"` : sel) + " ";
                  composer.set((composer.get() ? composer.get() + " " : "") + ref);
                  composer.focus();
                }}
              >
                @ Mention
              </button>
              {file?.text && <CopyButton text={file.text} />}
              <button className="icon-btn xs" onClick={() => setSel(null)} title="Close preview" aria-label="Close preview">
                <Icon name="x" />
              </button>
            </span>
          </div>
          {!file ? (
            <div className="wp-empty">Loading…</div>
          ) : (file as any).error ? (
            <div className="wp-empty">{(file as any).error}</div>
          ) : file.binary ? (
            <div className="wp-empty">Binary file{file.size ? ` · ${(file.size / 1024).toFixed(1)} KB` : ""}</div>
          ) : (
            <>
              <CodeView text={file.text} path={sel} />
              {file.truncated && <div className="wp-empty small">Preview truncated</div>}
            </>
          )}
        </div>
      )}
    </div>
  );
}
