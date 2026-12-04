import { useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "../icons";
import { pcall } from "../actions";
import { toast } from "../store";
import type { ProjectView } from "../store";
import { parsePatch } from "../diff";
import { DiffView } from "../components/Tools";
import { Empty, askConfirm } from "../components/common";
import { cx } from "../util";

interface GitFile {
  path: string;
  index: string;
  worktree: string;
  added?: number;
  removed?: number;
}
interface GitStatus {
  branch: string;
  ahead?: number;
  behind?: number;
  files: GitFile[];
  /** Changed files past the list's cap. */
  more?: number;
}

const LABEL: Record<string, string> = { M: "modified", A: "added", D: "deleted", R: "renamed", C: "copied", U: "conflict", "?": "untracked" };

export default function Changes({ view }: { view: ProjectView }) {
  const [status, setStatus] = useState<GitStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<{ path: string; staged: boolean } | null>(null);
  const [patch, setPatch] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const s = await pcall<GitStatus>("git.status");
      setStatus(s);
      setError(null);
    } catch (e: any) {
      setStatus(null);
      setError(e.message);
    }
  }, [view.id]);

  // Reset selection and draft commit message when switching projects.
  useEffect(() => {
    setSel(null);
    setPatch(null);
    setMsg("");
  }, [view.id]);

  // Refresh when the project, branch, or turn state changes.
  useEffect(() => {
    load();
  }, [load, view.busy, view.sessionsVersion, view.state?.branch]);

  useEffect(() => {
    if (!sel) return setPatch(null);
    let off = false;
    pcall<{ patch: string }>("git.diff", { path: sel.path, staged: sel.staged })
      .then((r) => !off && setPatch(r?.patch ?? ""))
      .catch(() => !off && setPatch(""));
    return () => {
      off = true;
    };
  }, [view.id, sel, status]);

  const run = async (method: string, paths: string[], confirmText?: string) => {
    if (confirmText) {
      const ok = await askConfirm({
        title: "Discard changes?",
        body: confirmText,
        confirmLabel: "Discard",
        tone: "danger",
        icon: "undo",
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      setStatus(await pcall<GitStatus>(method, { paths }));
    } catch (e: any) {
      toast(e.message);
    }
    setBusy(false);
  };

  const lines = useMemo(() => (patch ? parsePatch(patch) : []), [patch]);

  if (error) return <Empty icon="git" title={/not a git repository/i.test(error) ? "Not a git repository" : "Git status unavailable"}>{error}</Empty>;
  if (!status) return <div className="wp-empty">Loading…</div>;

  const staged = status.files.filter((f) => f.index && f.index !== " " && f.index !== "?");
  const unstaged = status.files.filter((f) => f.worktree && f.worktree !== " ");

  const row = (f: GitFile, isStaged: boolean) => {
    const code = isStaged ? f.index : f.worktree;
    const on = sel?.path === f.path && sel.staged === isStaged;
    const parts = f.path.split("/");
    const name = parts.pop();
    return (
      <div key={(isStaged ? "s:" : "u:") + f.path} className={cx("ch-row", on && "on")}>
        <button className="ch-main" onClick={() => setSel(on ? null : { path: f.path, staged: isStaged })} title={f.path}>
          <span className={cx("ch-code", `c-${code === "?" ? "U" : code}`)} title={LABEL[code] ?? code}>
            {code === "?" ? "U" : code}
          </span>
          <span className="ch-name">{name}</span>
          <span className="ch-dir">{"\u200e" + parts.join("/") + "\u200e"}</span>
          <span className="ch-counts">
            {!!f.added && <span className="badge add">+{f.added}</span>}
            {!!f.removed && <span className="badge del">−{f.removed}</span>}
          </span>
        </button>
        <span className="ch-acts">
          {isStaged ? (
            <button className="icon-btn xs" title="Unstage" aria-label={`Unstage ${f.path}`} disabled={busy} onClick={() => run("git.unstage", [f.path])}>
              <Icon name="minus" />
            </button>
          ) : (
            <>
              <button className="icon-btn xs" title="Revert changes" aria-label={`Revert ${f.path}`} disabled={busy} onClick={() => run("git.revert", [f.path], `Discard your changes to ${f.path}? This can't be undone.`)}>
                <Icon name="undo" />
              </button>
              <button className="icon-btn xs" title="Stage" aria-label={`Stage ${f.path}`} disabled={busy} onClick={() => run("git.stage", [f.path])}>
                <Icon name="plus" />
              </button>
            </>
          )}
        </span>
      </div>
    );
  };

  return (
    <div className="changes">
      <div className="wp-head">
        <span className="chip">
          <Icon name="branch" />
          <span className="mono">{status.branch || "detached"}</span>
          {!!status.ahead && <span className="faint">↑{status.ahead}</span>}
          {!!status.behind && <span className="faint">↓{status.behind}</span>}
        </span>
        <div className="grow" />
        <button className="icon-btn sm" title="Refresh" onClick={load}>
          <Icon name="refresh" />
        </button>
      </div>
      {!status.files.length ? (
        <Empty icon="check" title="No changes">The working tree is clean.</Empty>
      ) : (
        <div className="ch-lists">
          {staged.length > 0 && (
            <div className="ch-group">
              <div className="ch-gh">
                Staged <span className="faint">{staged.length}</span>
                <button className="link" disabled={busy} onClick={() => run("git.unstage", status.more ? ["."] : staged.map((f) => f.path))}>
                  Unstage all
                </button>
              </div>
              {staged.map((f) => row(f, true))}
            </div>
          )}
          {unstaged.length > 0 && (
            <div className="ch-group">
              <div className="ch-gh">
                Changes <span className="faint">{unstaged.length}</span>
                <button className="link" disabled={busy} onClick={() => run("git.stage", status.more ? ["."] : unstaged.map((f) => f.path))}>
                  Stage all
                </button>
              </div>
              {unstaged.map((f) => row(f, false))}
            </div>
          )}
          {!!status.more && <div className="wp-empty">+{status.more} more files not listed</div>}
          {sel && (
            <div className="ch-diff tool-out">
              <div className="lbl">
                <span>
                  {sel.path}
                  {sel.staged ? " (staged)" : ""}
                </span>
                <button className="icon-btn xs" onClick={() => setSel(null)} title="Close diff">
                  <Icon name="x" />
                </button>
              </div>
              {patch === null ? (
                <div className="wp-empty">Loading diff…</div>
              ) : lines.length ? (
                <DiffView lines={lines} />
              ) : (
                <div className="wp-empty">No textual diff (binary or untracked file).</div>
              )}
            </div>
          )}
        </div>
      )}
      <div className="commit-box">
        <textarea
          className="input"
          rows={2}
          placeholder={staged.length ? `Commit message (${staged.length} staged)` : "Stage changes to commit"}
          value={msg}
          onChange={(e) => setMsg(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) (e.currentTarget.nextElementSibling as HTMLButtonElement)?.click();
          }}
        />
        <button
          className="btn primary"
          disabled={!msg.trim() || !staged.length || busy}
          onClick={async () => {
            setBusy(true);
            try {
              setStatus(await pcall<GitStatus>("git.commit", { message: msg.trim() }));
              setMsg("");
              setSel(null);
              toast("Committed");
            } catch (e: any) {
              toast(e.message);
            }
            setBusy(false);
          }}
        >
          Commit
        </button>
      </div>
    </div>
  );
}
