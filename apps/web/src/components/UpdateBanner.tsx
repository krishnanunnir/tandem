import { useEffect, useState } from "react";
import { Icon } from "../icons";
import { app } from "../store";

/** Desktop auto-update: shown once a new version has downloaded in the background. */
export default function UpdateBanner() {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => app.on("update", (e: any) => e.state === "ready" && setVersion(e.version ?? "")), []);
  const desktop = (window as any).harness?.desktop;
  if (version === null || !desktop?.installUpdate) return null;
  return (
    <div className="update-banner" role="status">
      <Icon name="download" />
      <span>Harness {version} is ready to install.</span>
      <button className="btn-sm primary" onClick={() => desktop.installUpdate()}>Restart to update</button>
      <button className="icon-btn" aria-label="Later" onClick={() => setVersion(null)}>
        <Icon name="x" />
      </button>
    </div>
  );
}
