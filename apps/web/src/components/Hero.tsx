import { Icon } from "../icons";
import type { State } from "../types";
import { openSettings, setMode } from "../actions";
import { composer } from "./composerApi";
import { MOD } from "../util";

export function Hero({ state }: { state: State | null }) {
  const noModel = state && !state.model;
  const project = state?.project;
  const scratch = !!state?.scratch;

  return (
    <div className="hero">
      <span className="mark-badge">
        <Icon name="spark" className="spark" />
      </span>
      <h1>{scratch ? "What can I help with?" : project ? `What’s next in ${project}?` : "What are we building?"}</h1>
      {noModel ? (
        <>
          <p>Connect a model to get started.</p>
          <p style={{ marginTop: 14 }}>
            <button className="btn primary" onClick={() => openSettings("models")}>
              <Icon name="key" /> Add an API key
            </button>
          </p>
        </>
      ) : !scratch && state?.branch ? (
        <div className="hero-ctx">
          <span className="hero-pill mono" title={state.cwd}>
            <span className="hero-dot" />
            {state.branch}
          </span>
        </div>
      ) : null}
    </div>
  );
}

const SUGGEST: [string, string, string][] = [
  ["1", "Explain codebase", "Give me a tour of this repository: the main modules, how they fit together, and where to start reading."],
  ["2", "Review diff", "Review the current uncommitted git diff, flag any bugs or edge cases, and suggest improvements."],
  ["3", "Run tests", "Run the test suite, summarise the results, and fix any failing tests."],
  ["4", "Plan a feature", "/plan "],
];

const SCRATCH_SUGGEST: [string, string, string][] = [
  ["1", "Brainstorm ideas", "Help me brainstorm approaches and tradeoffs for "],
  ["2", "Explain a concept", "Explain how this works clearly with concrete examples: "],
  ["3", "Draft a document", "Help me write a clear, concise draft for "],
  ["4", "Plan something", "/plan "],
];

export function Suggestions({ scratch = false }: { scratch?: boolean }) {
  const items = scratch ? SCRATCH_SUGGEST : SUGGEST;
  return (
    <div className="suggest-slot">
      <div className="suggest">
        {items.map(([key, label, text]) => (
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
        {scratch ? (
          <>
            <span className="mono">/</span> commands · <span className="mono">{MOD}K</span> palette
          </>
        ) : (
          <>
            <span className="mono">/</span> commands · <span className="mono">@</span> files · <span className="mono">!</span> shell · <span className="mono">{MOD}K</span> palette
          </>
        )}
      </div>
    </div>
  );
}
