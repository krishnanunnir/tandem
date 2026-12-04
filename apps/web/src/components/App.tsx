import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { newSession, onUi, stop, ui } from "../actions";
import { OrchestrateModal } from "./Orchestrate";
import { app, useApp, useProjectMeta } from "../store";
import { connect, onConn, onDesktopMenu } from "../transport";
import type { ConnState } from "../transport";
import { cx, storage } from "../util";
import { Banners, Topbar } from "./Topbar";
import { Sidebar, openFolder } from "./Sidebar";
import { Transcript } from "./Transcript";
import { Composer } from "./Composer";
import { Suggestions } from "./Hero";
import { TextModal, Toasts, layers } from "./common";
import { LightboxHost } from "./Lightbox";
import { composer } from "./composerApi";
import { StatusDot } from "./Status";

const Settings = lazy(() => import("../settings/Settings"));
const Palette = lazy(() => import("./Palette"));
const WorkPanel = lazy(() => import("../panels/WorkPanel"));
const UpdateBanner = lazy(() => import("./UpdateBanner"));

const mobileQuery = typeof matchMedia !== "undefined" ? matchMedia("(max-width: 860px)") : null;
const isMobile = () => !!mobileQuery?.matches;

type ModalState =
  | { t: "settings"; tab?: string; focus?: string }
  | { t: "palette" }
  | { t: "orchestrate" }
  | { t: "text"; title: string; text: string }
  | null;

export function App() {
  const { activeId, ready } = useApp();
  const view = useProjectMeta(activeId);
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

  // Wire Electron native menu actions & accelerators into the app.
  useEffect(
    () =>
      onDesktopMenu((action) => {
        if (action === "settings") setModal({ t: "settings" });
        else if (action === "session.new") void newSession();
        else if (action === "folder.open") void openFolder();
        else if (action === "palette") setModal((m) => (m?.t === "palette" ? null : { t: "palette" }));
        else if (action === "sidebar.toggle") toggleSidebar();
        else if (action === "workPanel.toggle") setPanelState(!panelRef.current.open);
      }),
    [toggleSidebar, setPanelState],
  );

  // Close the sidebar after picking a session/project on phones, and focus the composer on desktop.
  useEffect(() => {
    if (isMobile()) {
      setCollapsed(true);
      return;
    }
    if (ready && view.loaded && activeId) {
      const id = requestAnimationFrame(() => composer.focus({ soft: true }));
      return () => cancelAnimationFrame(id);
    }
  }, [ready, view.loaded, view.state?.sessionFile, activeId]);

  useEffect(
    () =>
      onUi((c) => {
        if (c.t === "settings" || c.t === "palette" || c.t === "orchestrate" || c.t === "text") setModal(c);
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
        if (v?.busy && !v.approvals.length && !v.prompts.length) {
          e.preventDefault();
          return stop();
        }
        if (!v?.prompts.length && !composer.isFocused()) {
          const a = document.activeElement;
          if (!a || !/INPUT|TEXTAREA|SELECT/.test(a.tagName)) composer.focus({ soft: true });
        }
      }
      if ((mod && e.shiftKey && k === "o") || (mod && !e.shiftKey && k === "n")) return e.preventDefault(), newSession();
      if (mod && !e.shiftKey && k === "o") return e.preventDefault(), void openFolder();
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
        return;
      }
      // Type-to-focus: printable keystrokes anywhere outside an input/approval land straight in the composer.
      if (!mod && !e.altKey && e.key.length === 1 && e.key !== " ") {
        const a = document.activeElement as HTMLElement | null;
        if (!a || (!/INPUT|TEXTAREA|SELECT/.test(a.tagName) && !a.isContentEditable && !a.classList.contains("tui-screen"))) {
          const v = app.active?.getSnapshot();
          if (!v?.approvals.length && !v?.prompts.length) composer.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const empty = view.loaded && !view.hasItems && !view.busy;
  const close = () => setModal(null);

  // Smoothly FLIP-glide the composer dock between bottom chat position and centered new-session stage.
  const dockRef = useRef<HTMLDivElement>(null);
  const dockGeom = useRef<{ empty: boolean; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = dockRef.current;
    if (!el || !activeId) {
      dockGeom.current = null;
      return;
    }
    const nextTop = el.getBoundingClientRect().top;
    const prev = dockGeom.current;
    dockGeom.current = { empty, top: nextTop };
    if (!prev || prev.empty === empty) return;
    if (typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const dy = prev.top - nextTop;
    if (Math.abs(dy) < 4 || typeof el.animate !== "function") return;
    el.getAnimations?.().forEach((a) => a.cancel());
    el.animate([{ transform: `translateY(${dy}px)` }, { transform: "translateY(0)" }], {
      duration: 280,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
    });
  }, [empty, activeId]);

  return (
    <>
      <div className={cx("app", collapsed && "collapsed", panel.open && "wp-open")}>
        <Sidebar view={view} onCollapse={() => toggleSidebar(true)} />
        <div className="backdrop" onClick={() => toggleSidebar(true)} />
        <main className={cx("main", empty && "empty")}>
          <Topbar view={view} onSidebar={() => toggleSidebar(false)} onPanel={() => setPanelState(!panel.open)} panelOpen={panel.open} />
          {conn === "down" && (
            <div className="conn-lost" role="status">
              <StatusDot tone="warn" pulse />
              <span>Reconnecting to Tandem…</span>
            </div>
          )}
          <Banners view={view} />
          {!ready || !view.loaded ? (
            <div className="scroll-wrap">
              <div className="boot">
                {ready && !activeId ? (
                  <NoProject />
                ) : view.loadError ? (
                  <div className="hero">
                    <h1>Couldn’t load project</h1>
                    <p>{view.loadError}</p>
                    <p style={{ marginTop: 14 }}>
                      <button className="btn primary" onClick={() => activeId && app.activate(activeId, true)}>
                        Retry
                      </button>
                    </p>
                  </div>
                ) : (
                  <div className="boot-status">
                    <div className="boot-spark" aria-label="Loading" />
                    {!ready && <span>{conn === "down" ? "Reconnecting to Tandem…" : "Starting Tandem…"}</span>}
                  </div>
                )}
              </div>
            </div>
          ) : (
            <Transcript projectId={view.id} />
          )}
          {activeId && (
            <div className="dock" ref={dockRef}>
              <div className="dock-inner">
                <Composer view={view} />
                {empty && !!view.state?.model && <Suggestions key={`${view.id}:${view.epoch}`} scratch={!!view.state?.scratch} />}
              </div>
            </div>
          )}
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
        <UpdateBanner />
      </Suspense>
      {modal?.t === "orchestrate" && <OrchestrateModal onClose={close} />}
      {modal?.t === "text" && <TextModal title={modal.title} text={modal.text} onClose={close} />}
      <Toasts />
      <LightboxHost />
    </>
  );
}

function NoProject() {
  return (
    <div className="hero">
      <h1>Open a project</h1>
      <p>Pick a folder to start working with Tandem.</p>
      <p style={{ marginTop: 14 }}>
        <button className="btn primary" onClick={() => openFolder()}>
          Open folder…
        </button>
      </p>
    </div>
  );
}
