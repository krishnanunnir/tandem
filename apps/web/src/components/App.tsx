import { Suspense, lazy, useCallback, useEffect, useRef, useState } from "react";
import { newSession, onUi, stop, ui } from "../actions";
import Widgets from "./Widgets";
import UpdateBanner from "./UpdateBanner";
import { app, useApp, useProject } from "../store";
import { connect, onConn } from "../transport";
import type { ConnState } from "../transport";
import { cx, storage } from "../util";
import { Banners, Topbar } from "./Topbar";
import { Sidebar, openFolder } from "./Sidebar";
import { Transcript } from "./Transcript";
import { Composer } from "./Composer";
import { Suggestions } from "./Hero";
import { GoalCard, GoalModal, OrchestrateModal } from "./Goal";
import { TextModal, Toasts, layers } from "./common";
import { composer } from "./composerApi";

const Settings = lazy(() => import("../settings/Settings"));
const Palette = lazy(() => import("./Palette"));
const WorkPanel = lazy(() => import("../panels/WorkPanel"));

const mobileQuery = typeof matchMedia !== "undefined" ? matchMedia("(max-width: 860px)") : null;
const isMobile = () => !!mobileQuery?.matches;

type ModalState =
  | { t: "settings"; tab?: string; focus?: string }
  | { t: "palette" }
  | { t: "goal" }
  | { t: "orchestrate" }
  | { t: "text"; title: string; text: string }
  | null;

export function App() {
  const { activeId, ready } = useApp();
  const view = useProject(activeId);
  const [collapsed, setCollapsed] = useState(() => isMobile() || storage.get("collapsed", false));
  const [panel, setPanel] = useState<{ open: boolean; tab: string }>(() => ({ open: !isMobile() && storage.get("panelOpen", false), tab: storage.get("panelTab", "changes") }));
  const [modal, setModal] = useState<ModalState>(null);
  const [conn, setConn] = useState<ConnState>("connecting");
  const panelRef = useRef(panel);
  panelRef.current = panel;

  useEffect(() => {
    const off = connect(app.handleBatch);
    const offConn = onConn(setConn);
    return () => (off(), offConn());
  }, []);

  const toggleSidebar = useCallback((force?: boolean) => {
    setCollapsed((c) => {
      const next = force ?? !c;
      if (!isMobile()) storage.set("collapsed", next);
      return next;
    });
  }, []);
  const setPanelState = useCallback((open: boolean, tab?: string) => {
    const next = { open, tab: tab ?? panelRef.current.tab };
    storage.set("panelOpen", open);
    storage.set("panelTab", next.tab);
    setPanel(next);
    if (open && isMobile()) setCollapsed(true);
  }, []);

  // Close the sidebar after picking a session/project on phones.
  useEffect(() => {
    if (isMobile()) setCollapsed(true);
  }, [view.state?.sessionFile, activeId]);

  useEffect(
    () =>
      onUi((c) => {
        if (c.t === "settings" || c.t === "palette" || c.t === "goal" || c.t === "orchestrate" || c.t === "text") setModal(c);
        else if (c.t === "workpanel") setPanelState(true, c.tab);
        else if (c.t === "sidebar") toggleSidebar();
      }),
    [],
  );

  // Global shortcuts.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      const inLayer = layers.modals > 0 || layers.popovers > 0;
      if (mod && k === "k") {
        e.preventDefault();
        return setModal((m) => (m?.t === "palette" ? null : { t: "palette" }));
      }
      if (inLayer) return;
      if (e.key === "Escape") {
        const v = app.active?.getSnapshot();
        if (v?.busy && !v.approvals.length) {
          e.preventDefault();
          return stop();
        }
      }
      if (mod && e.shiftKey && k === "o") return e.preventDefault(), newSession();
      if (mod && k === "b") return e.preventDefault(), toggleSidebar();
      if (mod && k === "j") return e.preventDefault(), setPanelState(!panelRef.current.open);
      if (mod && k === "m") return e.preventDefault(), ui({ t: "model" });
      if (mod && (e.key === "," || e.key === "/")) return e.preventDefault(), setModal({ t: "settings", tab: e.key === "/" ? "shortcuts" : undefined });
      if (e.key === "/" && !mod) {
        const a = document.activeElement;
        if (!a || !/INPUT|TEXTAREA|SELECT/.test(a.tagName)) {
          e.preventDefault();
          composer.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const empty = view.loaded && view.items.length === 0 && !view.busy;
  const close = () => setModal(null);

  return (
    <>
      <div className={cx("app", collapsed && "collapsed", panel.open && "wp-open")}>
        <Sidebar view={view} onCollapse={() => toggleSidebar(true)} />
        <div className="backdrop" onClick={() => toggleSidebar(true)} />
        <main className={cx("main", empty && "empty")}>
          <Topbar view={view} onSidebar={() => toggleSidebar(false)} onPanel={() => setPanelState(!panel.open)} panelOpen={panel.open} />
          {conn === "down" && <div className="conn-lost">Reconnecting to Harness…</div>}
          <Banners view={view} />
          {!ready || !view.loaded ? (
            <div className="scroll-wrap">
              <div className="boot">{ready && !activeId ? <NoProject /> : <div className="boot-spark" aria-label="Loading" />}</div>
            </div>
          ) : (
            <Transcript view={view} />
          )}
          <div className="dock">
            <div className="dock-inner">
              {view.goal && <GoalCard goal={view.goal} />}
              <Composer view={view} />
              {empty && <Suggestions />}
            </div>
          </div>
        </main>
        {panel.open && (
          <Suspense fallback={<aside className="wp loading" />}>
            <WorkPanel view={view} tab={panel.tab} onTab={(t) => setPanelState(true, t)} onClose={() => setPanelState(false)} />
          </Suspense>
        )}
      </div>
      <Suspense fallback={null}>
        {modal?.t === "settings" && <Settings tab={modal.tab} focus={modal.focus} view={view} onClose={close} />}
        {modal?.t === "palette" && <Palette onClose={close} />}
        <Widgets />
        <UpdateBanner />
      </Suspense>
      {modal?.t === "goal" && <GoalModal initial={view.goal} onClose={close} />}
      {modal?.t === "orchestrate" && <OrchestrateModal onClose={close} />}
      {modal?.t === "text" && <TextModal title={modal.title} text={modal.text} onClose={close} />}
      <Toasts />
    </>
  );
}

function NoProject() {
  return (
    <div className="hero">
      <h1>Open a project</h1>
      <p>Pick a folder to start working with Harness.</p>
      <p style={{ marginTop: 14 }}>
        <button className="btn primary" onClick={() => openFolder()}>
          Open folder…
        </button>
      </p>
    </div>
  );
}
