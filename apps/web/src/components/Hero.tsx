import { Icon } from "../icons";
import type { State } from "../types";
import { openSettings, setMode } from "../actions";
import { composer } from "./composerApi";
import { MOD } from "../util";

export function Hero({ state }: { state: State | null }) {
  const noModel = state && !state.model;
  const project = state?.project;
  const thinking = state?.thinking && state.thinking !== "off" ? state.thinking : null;

  return (
    <div className="hero">
      <span className="mark-badge">
        <Icon name="spark" className="spark" />
      </span>
      <h1>{project ? `What’s next in ${project}?` : "What are we building?"}</h1>
      {noModel ? (
        <>
          <p>Connect a model to get started.</p>
          <p style={{ marginTop: 14 }}>
            <button className="btn primary" onClick={() => openSettings("models")}>
              <Icon name="key" /> Add an API key
            </button>
          </p>
        </>
      ) : (
        <div className="hero-ctx">
          {state?.branch && (
            <span className="hero-pill mono" title={state.cwd}>
              <span className="hero-dot" />
              {state.branch}
            </span>
          )}
          {state?.model && (
            <span className="hero-pill">
              {state.model.name}
              {thinking ? ` · ${thinking}` : ""}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

const SUGGEST: [string, string, string][] = [
  ["1", "Explain codebase", "Give me a tour of this repository: the main modules, how they fit together, and where to start reading."],
  ["2", "Review diff", "Review the current uncommitted git diff, flag any bugs or edge cases, and suggest improvements."],
  ["3", "Run tests", "Run the test suite, summarise the results, and fix any failing tests."],
  ["4", "Plan a feature", "/plan "],
];

export function Suggestions() {
  return (
    <div className="suggest-slot">
      <div className="suggest">
        {SUGGEST.map(([key, label, text]) => (
          <button
            key={label}
            className="suggest-pill"
            onClick={() => {
              if (text === "/plan ") {
                setMode("plan");
                composer.set("");
              } else composer.set(text);
              composer.focus();
            }}
          >
            <span className="k mono">{key}</span>
            <span>{label}</span>
          </button>
        ))}
      </div>
      <div className="hero-hints">
        <span className="mono">/</span> commands · <span className="mono">@</span> files · <span className="mono">!</span> shell · <span className="mono">{MOD}K</span> palette
      </div>
    </div>
  );
}
