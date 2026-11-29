import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/inter/wght.css";
import "./styles/base.css";
import "./styles/layout.css";
import "./theme";
import { App } from "./components/App";
import { Pairing } from "./components/Pairing";
import { desktop, needsPairing, onAuthLost } from "./transport";

if (desktop?.platform) document.documentElement.dataset.platform = desktop.platform;

function Root() {
  const [paired, setPaired] = useState(() => !needsPairing());
  useEffect(() => onAuthLost(() => setPaired(false)), []);
  return paired ? <App /> : <Pairing onPaired={() => setPaired(true)} />;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
