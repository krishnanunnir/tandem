import { Icon } from "../icons";
import type { State } from "../types";
import { openSettings, setMode } from "../actions";
import { composer } from "./composerApi";

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? "Burning the midnight oil?" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

export function Hero({ state }: { state: State | null }) {
  const noModel = state && !state.model;
  return (
    <div className="hero">
      <span className="mark-badge">
        <Icon name="spark" className="spark" />
      </span>
      <h1>{greeting()}</h1>
      <p>
        {noModel ? (
          "Connect a model to get started."
        ) : (
          <>
            What are we working on in {state?.project ? <code>{state.project}</code> : "your project"} today?
          </>
        )}
      </p>
      {noModel && (
        <p style={{ marginTop: 14 }}>
          <button className="btn primary" onClick={() => openSettings("models")}>
            <Icon name="key" /> Add an API key
          </button>
        </p>
      )}
    </div>
  );
}

const SUGGEST: [string, string, string, string][] = [
  ["book", "Explain this codebase", "Walk me through the architecture", "Give me a tour of this repository: the main modules, how they fit together, and where to start reading."],
  ["bug", "Find and fix a bug", "Look for something broken", "Look through the code for a likely bug, explain it, and propose a minimal fix."],
  ["flask", "Run the tests", "And fix whatever fails", "Run the test suite, summarise the results, and fix any failing tests."],
  ["plan", "Plan a feature", "Read-only plan first", "/plan "],
];

export function Suggestions() {
  return (
    <div className="suggest-slot">
      <div className="suggest">
        {SUGGEST.map(([ic, h, d, text]) => (
          <button
            key={h}
            onClick={() => {
              if (text === "/plan ") {
                setMode("plan");
                composer.set("");
              } else composer.set(text);
              composer.focus();
            }}
          >
            <span className="ic">
              <Icon name={ic} />
            </span>
            <span>
              <span className="h" style={{ display: "block" }}>{h}</span>
              <span className="d" style={{ display: "block" }}>{d}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
