import { useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "../icons";
import { pcall } from "../actions";
import { toast } from "../store";
import type { ProjectView } from "../store";
import { parsePatch } from "../diff";
import { DiffView } from "../components/Tools";
import { askConfirm } from "../components/common";
import { MOD, cx } from "../util";

interface GitFile {
  path: string;
  index: string;
  worktree: string;
  added?: number;
  removed?: number;
}
interface GitStatus {
  repo?: boolean;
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
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      const s = await pcall<GitStatus>("git.status");
      setStatus(s);
      setError(null);
    } catch (e: any) {
      setStatus(null);
      setError(e.message);
    } finally {
      setRefreshing(false);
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
    void load();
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

  if (view.state?.scratch) {
    return (
      <div className="changes">
        <div className="ch-empty">
          <span className="ch-empty-ic">
            <Icon name="git" />
          </span>
          <div className="ch-empty-t">No folder attached</div>
          <div className="ch-empty-d">Switch to a project folder to inspect git changes, diffs, and commits.</div>
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="changes">
        <div className="ch-empty">
          <span className="ch-empty-ic">
            <Icon name="git" />
          </span>
          <div className="ch-empty-t">{/not a git repository/i.test(error) ? "Not a git repository" : "Git status unavailable"}</div>
          <div className="ch-empty-d">{error}</div>
        </div>
      </div>
    );
  }

  if (!status) {
    return (
      <div className="changes">
        <div className="ch-empty">
          <div className="ch-empty-d">Loading changes…</div>
        </div>
      </div>
    );
  }

  if (status.repo === false) {
    return (
      <div className="changes">
        <div className="ch-empty">
          <span className="ch-empty-ic">
            <Icon name="git" />
          </span>
          <div className="ch-empty-t">Not a git repository</div>
          <div className="ch-empty-d">Initialize git in this folder to track file changes, view diffs, and commit from here.</div>
        </div>
      </div>
    );
  }

  const staged = status.files.filter((f) => f.index && f.index !== " " && f.index !== "?");
  const unstaged = status.files.filter((f) => f.worktree && f.worktree !== " ");
  const totalAdded = status.files.reduce((sum, f) => sum + (f.added ?? 0), 0);
  const totalRemoved = status.files.reduce((sum, f) => sum + (f.removed ?? 0), 0);
  const branchLabel = status.branch && status.branch !== "(detached)" ? status.branch : "HEAD (detached)";

  const commit = async () => {
    if (!msg.trim() || !staged.length || busy) return;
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
  };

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
      <div className="wp-head ch-head">
        <span className="ch-branch">
          <Icon name="branch" />
          <span className="mono">{branchLabel}</span>
          {!!status.ahead && <span className="ch-sync mono">↑{status.ahead}</span>}
          {!!status.behind && <span className="ch-sync mono">↓{status.behind}</span>}
        </span>
        <div className="grow" />
        {(totalAdded > 0 || totalRemoved > 0) && (
          <span className="ch-totals mono">
            {totalAdded > 0 && <span className="add">+{totalAdded}</span>}
            {totalRemoved > 0 && <span className="del">−{totalRemoved}</span>}
          </span>
        )}
        <button className={cx("icon-btn sm", refreshing && "sk-spin")} title="Refresh" aria-label="Refresh git status" onClick={load}>
          <Icon name="refresh" />
        </button>
      </div>

      {!status.files.length ? (
        <div className="ch-empty">
          <span className="ch-empty-ic ok">
            <Icon name="check" />
          </span>
          <div className="ch-empty-t">Working tree clean</div>
          <div className="ch-empty-d">
            {status.branch && status.branch !== "(detached)" ? (
              <>
                No uncommitted changes on <code className="mono">{status.branch}</code>.
              </>
            ) : (
              "No uncommitted changes."
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="ch-lists">
            {staged.length > 0 && (
              <div className="ch-group">
                <div className="ch-gh">
                  <span>Staged</span>
                  <span className="ch-gcnt mono">{staged.length}</span>
                  <button className="link" disabled={busy} onClick={() => run("git.unstage", status.more ? ["."] : staged.map((f) => f.path))}>
                    Unstage all
                  </button>
                </div>
                <div className="ch-card">{staged.map((f) => row(f, true))}</div>
              </div>
            )}
            {unstaged.length > 0 && (
              <div className="ch-group">
                <div className="ch-gh">
                  <span>Changes</span>
                  <span className="ch-gcnt mono">{unstaged.length}</span>
                  <button className="link" disabled={busy} onClick={() => run("git.stage", status.more ? ["."] : unstaged.map((f) => f.path))}>
                    Stage all
                  </button>
                </div>
                <div className="ch-card">{unstaged.map((f) => row(f, false))}</div>
              </div>
            )}
            {!!status.more && <div className="wp-empty small">+{status.more} more files not listed</div>}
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

          <div className="commit-box">
            <div className="commit-card">
              <textarea
                rows={2}
                placeholder={staged.length ? "Write a commit message…" : "Stage changes to commit…"}
                value={msg}
                onChange={(e) => setMsg(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    void commit();
                  }
                }}
              />
              <div className="commit-foot">
                <div className="commit-hint">
                  {staged.length > 0 ? (
                    <>
                      <span>{staged.length} staged</span>
                      <span className="faint">·</span>
                      <span className="mono faint">{MOD}↵</span>
                    </>
                  ) : (
                    <>
                      <span>Nothing staged</span>
                      {unstaged.length > 0 && (
                        <button
                          type="button"
                          className="link"
                          disabled={busy}
                          onClick={() => run("git.stage", status.more ? ["."] : unstaged.map((f) => f.path))}
                        >
                          Stage all
                        </button>
                      )}
                    </>
                  )}
                </div>
                <button className="btn-sm primary" disabled={!msg.trim() || !staged.length || busy} onClick={commit}>
                  Commit
                </button>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
