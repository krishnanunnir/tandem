import { Component, StrictMode } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/source-sans-3/wght.css";
import "@fontsource-variable/source-sans-3/wght-italic.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "./styles/base.css";
import "./styles/layout.css";
import "./theme";
import { App } from "./components/App";
import { desktop } from "./transport";

if (desktop?.platform) document.documentElement.dataset.platform = desktop.platform;

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return (
        <div className="boot" style={{ height: "100vh", padding: 24 }}>
          <div className="hero">
            <h1>Something went wrong</h1>
            <p>{this.state.error.message || "Unexpected rendering error"}</p>
            <p style={{ marginTop: 14 }}>
              <button className="btn primary" onClick={() => location.reload()}>
                Reload Tandem
              </button>
            </p>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
);
