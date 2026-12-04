import { act, openSession } from "../actions";
import { Icon } from "../icons";
import { app } from "../store";
import type { ProjectView } from "../store";
import type { SessionInfo } from "../types";
import { basename, cx, fmtAgo } from "../util";
import { useCall } from "./useCall";

const AUTO: [number, string][] = [[0, "Off"], [7, "7 days"], [14, "14 days"], [30, "30 days"], [90, "90 days"]];

/** Archived sessions of the active project; the sidebar never lists them. */
export function ArchivedPane({ view, onClose }: { view: ProjectView; onClose: () => void }) {
  const pid = app.projectOf(view.id) ?? view.id;
  const list = useCall<SessionInfo[]>("sessions.list", { projectId: pid, archived: true }, [pid, view.sessionsVersion]);
  const archived = (list.data ?? []).filter((s) => s.archived && s.kind !== "agent");
  const restore = async (s: SessionInfo) => {
    const l = await act<SessionInfo[]>("session.flags", { projectId: pid, path: s.path, archived: false, listArchived: true }, "Moved back to the sidebar");
    if (l) list.setData(l);
  };
  const settings = useCall<Record<string, unknown>>("settings.get", {}, []);
  const days = Number(settings.data?.autoArchiveDays ?? 0);
  const setDays = async (d: number) => {
    const next = await act<Record<string, unknown>>("settings.set", { key: "autoArchiveDays", value: d || null });
    if (next) settings.setData(next);
    list.reload(); // listing runs the sweep
  };
  return (
    <>
      <h3>Auto-archive</h3>
      <div className="seg" role="radiogroup" aria-label="Archive sessions idle for" style={{ maxWidth: 420 }}>
        {AUTO.map(([d, label]) => (
          <button key={d} className={cx(days === d && "on")} role="radio" aria-checked={days === d} onClick={() => setDays(d)}>
            {label}
          </button>
        ))}
      </div>
      <p className="muted" style={{ margin: "8px 0 0" }}>
        {days ? `Sessions with no activity for ${days} days move here. Pinned sessions and the open one stay put.` : "Sessions stay in the sidebar until you archive them."}
      </p>
      <h3>Archived sessions</h3>
      <p className="muted">Archived sessions are hidden from the sidebar. Unarchive one to bring it back.</p>
      {list.loading && !list.data ? (
        <p className="muted">Loading…</p>
      ) : list.error ? (
        <p className="muted">{list.error}</p>
      ) : archived.length === 0 ? (
        <p className="muted">Nothing archived in {view.state?.cwd ? basename(view.state.cwd) : "this project"}.</p>
      ) : (
        archived.map((s) => (
          <div className="ext-row" key={s.path}>
            <Icon name="archive" className="ext-ic" />
            <div className="nm">
              <div>{s.title}</div>
              <div className="st">{fmtAgo(s.modified || s.created)}</div>
            </div>
            <button
              className="btn-sm"
              onClick={() => {
                onClose();
                openSession(s.path);
              }}
            >
              Open
            </button>
            <button className="btn-sm" onClick={() => restore(s)}>
              Unarchive
            </button>
          </div>
        ))
      )}
    </>
  );
}
