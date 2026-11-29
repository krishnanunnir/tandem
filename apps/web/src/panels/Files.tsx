import { useEffect, useMemo, useState } from "react";
import { Icon } from "../icons";
import { pcall } from "../actions";
import type { ProjectView } from "../store";
import { isUnavailable } from "../transport";
import { highlight, langForPath } from "../markdown";
import { Empty, CopyButton } from "../components/common";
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

/** Build a one-level listing from a flat path list (fallback when files.list is missing). */
function fromFlat(paths: string[], dir: string): Entry[] {
  const prefix = dir ? dir.replace(/\/$/, "") + "/" : "";
  const seen = new Map<string, Entry>();
  for (const p of paths) {
    if (!p.startsWith(prefix)) continue;
    const rest = p.slice(prefix.length);
    const [head, ...tail] = rest.split("/");
    if (!head) continue;
    const path = prefix + head;
    if (!seen.has(path)) seen.set(path, { name: head, path, dir: tail.length > 0 });
  }
  return sortEntries([...seen.values()]);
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
  const [mode, setMode] = useState<"list" | "flat" | "none">("list");
  const [flat, setFlat] = useState<string[]>([]);
  const [readable, setReadable] = useState(true);
  const [key, setKey] = useState(0);

  const lister = useMemo(() => {
    if (mode === "flat") return async (dir: string) => fromFlat(flat, dir);
    return async (dir: string) => {
      try {
        const r = await pcall<Entry[]>("files.list", dir ? { dir } : {});
        return sortEntries(Array.isArray(r) ? r : []);
      } catch (e) {
        if (isUnavailable(e)) {
          const all = await pcall<string[]>("files.search", { query: "" }).catch(() => [] as string[]);
          setFlat(all);
          setMode(all.length ? "flat" : "none");
        }
        return [];
      }
    };
  }, [mode, flat, view.id, key]);

  useEffect(() => {
    if (!sel) return setFile(null);
    let off = false;
    setFile(null);
    pcall("files.read", { path: sel })
      .then((r) => !off && setFile(r))
      .catch((e) => {
        if (off) return;
        if (isUnavailable(e)) setReadable(false);
        setFile({ text: "", binary: false, size: 0, truncated: false, ...(isUnavailable(e) ? {} : { error: e.message }) } as any);
      });
    return () => {
      off = true;
    };
  }, [sel]);

  if (mode === "none") return <Empty icon="files" title="File browsing isn't available">This backend doesn't expose project files yet.</Empty>;

  return (
    <div className={cx("files", sel && "has-sel")}>
      <div className="wp-head">
        <span className="faint small">{view.state?.project ?? ""}</span>
        {mode === "flat" && <span className="faint small"> · partial list</span>}
        <div className="grow" />
        <button className="icon-btn sm" title="Refresh" onClick={() => setKey((k) => k + 1)}>
          <Icon name="refresh" />
        </button>
      </div>
      <div className="ft">
        <Tree key={key + mode} dir="" depth={0} open={open} toggle={(p) => setOpen((s) => { const n = new Set(s); n.has(p) ? n.delete(p) : n.add(p); return n; })} sel={sel} onSel={setSel} lister={lister} />
      </div>
      {sel && (
        <div className="fv tool-out">
          <div className="lbl">
            <span className="fv-path">{"\u200e" + sel + "\u200e"}</span>
            <span className="fv-acts">
              <button className="copy-btn" title="Mention in message" onClick={() => (composer.set((composer.get() ? composer.get() + " " : "") + "@" + sel + " "), composer.focus())}>
                @ Mention
              </button>
              {file?.text && <CopyButton text={file.text} />}
              <button className="icon-btn xs" onClick={() => setSel(null)} title="Close preview">
                <Icon name="x" />
              </button>
            </span>
          </div>
          {!file ? (
            <div className="wp-empty">Loading…</div>
          ) : !readable ? (
            <div className="wp-empty">File preview isn't available in this backend.</div>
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
