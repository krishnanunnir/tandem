import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter/wght.css";
import "./styles/base.css";
import "./styles/layout.css";
import "./theme";
import { App } from "./components/App";
import { desktop } from "./transport";

if (desktop?.platform) document.documentElement.dataset.platform = desktop.platform;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
