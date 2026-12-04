import { useEffect, useState } from "react";
import { Icon } from "../icons";
import type { ProjectView } from "../store";
import { Modal } from "../components/common";
import { cx } from "../util";
import { SETTINGS_TABS } from "./tabs";
import { ModelsPane } from "./Models";
import { PermissionsPane } from "./Permissions";
import { McpPane } from "./Extensions";
import { PiExtensionsPane } from "./PiExtensions";
import { SkillsPane } from "./Skills";
import { ArchivedPane } from "./Archived";
import { AppearancePane, ProjectPane, ShortcutsPane } from "./Project";

export default function Settings({ tab, focus, view, onClose }: { tab?: string; focus?: string; view: ProjectView; onClose: () => void }) {
  const [cur, setCur] = useState(tab && SETTINGS_TABS.some((t) => t[0] === tab) ? tab : "models");
  useEffect(() => {
    if (tab && SETTINGS_TABS.some((t) => t[0] === tab)) setCur(tab);
  }, [tab]);
  return (
    <Modal onClose={onClose} className="wide settings" label="Settings">
      <div className="modal-top">
        <h2>Settings</h2>
        <button className="icon-btn" onClick={onClose} aria-label="Close settings">
          <Icon name="x" />
        </button>
      </div>
      <div className="modal-body">
        <nav className="tabs" role="tablist">
          {SETTINGS_TABS.map(([k, label, icon]) => (
            <button key={k} role="tab" aria-selected={cur === k} className={cx(cur === k && "on")} onClick={() => setCur(k)}>
              <Icon name={icon} />
              <span>{label}</span>
            </button>
          ))}
        </nav>
        <div className="tab-pane" role="tabpanel">
          {cur === "models" && <ModelsPane focus={focus} />}
          {cur === "permissions" && <PermissionsPane view={view} />}
          {cur === "extensions" && <PiExtensionsPane view={view} />}
          {cur === "mcp" && <McpPane view={view} />}
          {cur === "skills" && <SkillsPane view={view} onClose={onClose} />}
          {cur === "project" && <ProjectPane view={view} />}
          {cur === "archived" && <ArchivedPane view={view} onClose={onClose} />}
          {cur === "appearance" && <AppearancePane />}
          {cur === "shortcuts" && <ShortcutsPane />}
        </div>
      </div>
    </Modal>
  );
}
