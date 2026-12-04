import { Fragment, useCallback, useEffect, useMemo, useState } from "react";
import { Icon } from "../icons";
import { act, applyState } from "../actions";
import { toast } from "../store";
import type { ProjectView } from "../store";
import type { State } from "../types";
import { call } from "../transport";
import { markdown } from "../markdown";
import { cx } from "../util";
import { CopyButton, Empty, Switch, askConfirm } from "../components/common";
import { composer } from "../components/composerApi";

export type SkillSummary = NonNullable<State["skills"]>[number];

interface SkillDetail {
  name: string;
  description: string;
  path: string;
  absPath: string;
  scope: "user" | "project";
  userOnly: boolean;
  raw: string;
  body: string;
  files: string[];
  editable: boolean;
}

const NAME_RX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Short label for where a skill file lives, avoiding noisy full paths on every list row. */
export function skillSourceLabel(filePath: string, scope: "user" | "project"): string {
  const norm = filePath.replace(/\\/g, "/");
  if (norm.includes("/.claude/skills/") || norm.startsWith("~/.claude/skills/")) return scope === "project" ? ".claude" : "~/.claude";
  if (norm.includes("/.pi/agent/skills/") || norm.startsWith("~/.pi/agent/skills/")) return "~/.pi";
  if (norm.includes("/.pi/skills/")) return ".pi";
  if (norm.includes("/.agents/skills/")) return ".agents";
  return scope === "project" ? "project" : "user";
}

/** Render inline `code` spans safely as <code> elements instead of showing literal backticks. */
function InlineCodeText({ text }: { text: string }) {
  const parts = text.split(/(`[^`\n]+`)/g);
  return (
    <>
      {parts.map((part, i) =>
        part.length > 2 && part.startsWith("`") && part.endsWith("`") ? (
          <code key={i}>{part.slice(1, -1)}</code>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  );
}

/** Normalize user input into a valid kebab-case skill name slug as they type. */
function slugifyName(v: string): string {
  return v
    .toLowerCase()
    .replace(/^\/+/, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-");
}

function useSkillInComposer(name: string, onClose?: () => void) {
  onClose?.();
  const cur = composer.get().trim();
  const cmd = `/${name} `;
  composer.set(cur ? `${cmd}${cur}` : cmd);
  requestAnimationFrame(() => composer.focus());
}

// ------------------------------------------------------------------ Detail & Edit view

function SkillDetailView({
  skill,
  projectId,
  onBack,
  onUse,
  onChanged,
}: {
  skill: SkillSummary;
  projectId: string;
  onBack: () => void;
  onUse: (name: string) => void;
  onChanged: (nextName?: string | null) => void;
}) {
  const [detail, setDetail] = useState<SkillDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"preview" | "raw">("preview");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const d = await call<SkillDetail>("skills.read", { projectId, name: skill.name });
      setDetail(d);
      setDraft(d.raw);
    } catch (e: any) {
      setError(e?.message ?? String(e));
    } finally {
      setLoading(false);
    }
  }, [projectId, skill.name]);

  useEffect(() => {
    setEditing(false);
    setTab("preview");
    void load();
  }, [load]);

  const dirty = editing && detail !== null && draft !== detail.raw;

  const save = useCallback(async () => {
    if (!detail || saving) return;
    setSaving(true);
    try {
      const res = await call<{ state: State; name: string }>("skills.save", { projectId, name: detail.name, raw: draft });
      applyState(res.state);
      toast(`Saved /${res.name}`);
      setEditing(false);
      if (res.name !== detail.name) onChanged(res.name);
      else await load();
    } catch (e: any) {
      toast(e?.message ?? String(e));
    } finally {
      setSaving(false);
    }
  }, [detail, draft, load, onChanged, projectId, saving]);

  const remove = async () => {
    if (!detail) return;
    const ok = await askConfirm({
      title: `Delete /${detail.name}?`,
      body: `Removes ${detail.path} from disk. This cannot be undone.`,
      confirmLabel: "Delete skill",
      tone: "danger",
      icon: "trash",
    });
    if (!ok) return;
    try {
      const st = await call<State>("skills.delete", { projectId, name: detail.name });
      applyState(st);
      toast(`Deleted /${detail.name}`);
      onChanged(null);
    } catch (e: any) {
      toast(e?.message ?? String(e));
    }
  };

  const renderedHtml = useMemo(() => (detail?.body ? markdown(detail.body) : ""), [detail?.body]);
  const src = skillSourceLabel(detail?.path ?? skill.path, skill.scope);

  return (
    <div className="sk-detail">
      <div className="sk-subhead">
        <button className="btn-sm ghost sk-back" onClick={onBack}>
          <Icon name="chev" className="sk-back-ic" />
          All skills
        </button>
        <div className="sk-subhead-acts">
          {editing ? (
            <>
              <button
                className="btn-sm"
                disabled={saving}
                onClick={() => {
                  setDraft(detail?.raw ?? "");
                  setEditing(false);
                }}
              >
                Cancel
              </button>
              <button className="btn-sm primary" disabled={saving || !dirty} onClick={save}>
                {saving ? "Saving…" : "Save"}
              </button>
            </>
          ) : (
            <>
              <button className="btn-sm primary" onClick={() => onUse(skill.name)} title={`Insert /${skill.name} in the composer`}>
                <Icon name="play" />
                Use /{skill.name}
              </button>
              {detail?.editable && (
                <>
                  <button
                    className="btn-sm"
                    onClick={() => {
                      setDraft(detail.raw);
                      setEditing(true);
                    }}
                  >
                    <Icon name="edit" />
                    Edit
                  </button>
                  <button className="icon-btn sm sk-del-btn" title="Delete skill" aria-label={`Delete ${skill.name}`} onClick={remove}>
                    <Icon name="trash" />
                  </button>
                </>
              )}
            </>
          )}
        </div>
      </div>

      <div className="sk-detail-card">
        <div className="sk-detail-title-row">
          <span className="sk-cmd lg">
            <span className="sk-slash">/</span>
            {skill.name}
          </span>
          <span className={cx("tag", skill.scope === "project" && "sk-tag-proj")}>{skill.scope}</span>
          <span className={cx("tag", skill.userOnly ? "warn" : "ok")} title={skill.userOnly ? "Only runs when you type /name" : "Agent loads automatically when relevant, or run with /name"}>
            {skill.userOnly ? "manual only" : "auto + /name"}
          </span>
          <span className="sk-src mono">{src}</span>
        </div>
        <p className="sk-detail-desc">
          <InlineCodeText text={detail?.description ?? skill.description} />
        </p>
        <div className="sk-path-row">
          <Icon name="file" />
          <span className="mono sk-path-val" title={detail?.path ?? skill.path}>
            {detail?.path ?? skill.path}
          </span>
          <CopyButton text={detail?.absPath ?? detail?.path ?? skill.path} label={false} className="icon-btn xs" title="Copy file path" />
        </div>
        {detail && detail.files.length > 0 && (
          <div className="sk-files">
            <span className="sk-files-lbl">Bundled files</span>
            <div className="sk-file-chips">
              {detail.files.map((f) => (
                <span className="sk-file-chip mono" key={f}>
                  {f}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>

      {loading && !detail ? (
        <div className="sk-loading muted">Loading SKILL.md…</div>
      ) : error ? (
        <div className="err-text">{error}</div>
      ) : editing ? (
        <div className="sk-edit-wrap">
          <div className="sk-sec-bar">
            <span className="sk-sec-lbl">SKILL.md</span>
            <span className="muted small">Keep YAML frontmatter with name and description · Cmd/Ctrl+S to save</span>
          </div>
          <textarea
            className="input mono sk-editor"
            value={draft}
            spellCheck={false}
            autoFocus
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                if (dirty && !saving) void save();
              }
            }}
          />
        </div>
      ) : (
        <div className="sk-body-wrap">
          <div className="sk-sec-bar">
            <span className="sk-sec-lbl">Instructions</span>
            <div className="sk-sec-right">
              {tab === "raw" && detail?.raw && <CopyButton text={detail.raw} className="btn-sm ghost" />}
              <div className="seg sk-view-seg" role="tablist" aria-label="Skill view mode">
                <button role="tab" aria-selected={tab === "preview"} className={cx(tab === "preview" && "on")} onClick={() => setTab("preview")}>
                  Preview
                </button>
                <button role="tab" aria-selected={tab === "raw"} className={cx(tab === "raw" && "on")} onClick={() => setTab("raw")}>
                  Source
                </button>
              </div>
            </div>
          </div>
          {tab === "preview" ? (
            renderedHtml ? (
              <div className="sk-md md" dangerouslySetInnerHTML={{ __html: renderedHtml }} />
            ) : (
              <p className="muted">No instructions in this SKILL.md yet.</p>
            )
          ) : (
            <pre className="sk-raw mono">{detail?.raw}</pre>
          )}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ Create view

function CreateSkillView({
  projectId,
  trusted,
  defaultScope,
  onCancel,
  onCreated,
}: {
  projectId: string;
  trusted: boolean;
  defaultScope: "user" | "project";
  onCancel: () => void;
  onCreated: (name: string, needsTrust: boolean) => void;
}) {
  const [name, setName] = useState("");
  const [scope, setScope] = useState<"user" | "project">(defaultScope);
  const [description, setDescription] = useState("");
  const [userOnly, setUserOnly] = useState(false);
  const [body, setBody] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const trimmedName = name.trim().replace(/^-+|-+$/g, "");
  const nameValid = trimmedName.length > 0 && trimmedName.length <= 64 && NAME_RX.test(trimmedName);
  const canCreate = nameValid && description.trim().length > 0 && !saving;
  const targetPath = scope === "project" ? `.pi/skills/${trimmedName || "<name>"}/SKILL.md` : `~/.pi/agent/skills/${trimmedName || "<name>"}/SKILL.md`;

  const submit = async () => {
    if (!canCreate) return;
    setSaving(true);
    setErr(null);
    try {
      const res = await call<{ state: State; name: string; needsTrust?: boolean }>("skills.create", {
        projectId,
        name: trimmedName,
        scope,
        description: description.trim(),
        body,
        userOnly,
      });
      applyState(res.state);
      onCreated(res.name, !!res.needsTrust);
    } catch (e: any) {
      setErr(e?.message ?? String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="sk-create">
      <div className="sk-subhead">
        <button className="btn-sm ghost sk-back" onClick={onCancel}>
          <Icon name="chev" className="sk-back-ic" />
          All skills
        </button>
        <span className="sk-subhead-title">New skill</span>
      </div>

      <div className="card sk-form-card">
        <div className="grid2">
          <label className="field">
            <span>Command name</span>
            <div className="sk-name-input">
              <span className="sk-name-prefix mono">/</span>
              <input
                className="input mono"
                autoFocus
                value={name}
                onChange={(e) => setName(slugifyName(e.target.value))}
                placeholder="code-review"
                maxLength={64}
              />
            </div>
          </label>
          <div className="field">
            <span>Scope</span>
            <div className="seg" role="radiogroup" aria-label="Skill scope">
              <button type="button" role="radio" aria-checked={scope === "user"} className={cx(scope === "user" && "on")} onClick={() => setScope("user")}>
                User
              </button>
              <button type="button" role="radio" aria-checked={scope === "project"} className={cx(scope === "project" && "on")} onClick={() => setScope("project")}>
                Project
              </button>
            </div>
          </div>
        </div>
        <div className="sk-target-hint mono">
          Creates <span>{targetPath}</span>
        </div>
        {scope === "project" && !trusted && (
          <div className="sk-inline-warn">
            <Icon name="shield" />
            <span>This project isn't trusted yet, so project skills won't load until you trust it.</span>
          </div>
        )}

        <label className="field" style={{ marginTop: 10 }}>
          <span>Description</span>
          <textarea
            className="input"
            rows={2}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Describe what this skill does and when the agent should load it…"
            maxLength={1024}
          />
        </label>

        <div className="toggle-row sk-manual-row">
          <div className="grow">
            Manual invocation only
            <span className="muted">Hides the skill from automatic model loading; runs only when you type /{trimmedName || "name"}.</span>
          </div>
          <Switch on={userOnly} label="Manual invocation only" onClick={() => setUserOnly((v) => !v)} />
        </div>

        <label className="field" style={{ marginTop: 6 }}>
          <span>Instructions (Markdown)</span>
          <textarea
            className="input mono sk-create-body"
            rows={8}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder={"# Steps\n\n1. Inspect the relevant files…\n2. Apply the conventions below…"}
          />
        </label>

        {err && <div className="err-text" style={{ marginBottom: 8 }}>{err}</div>}

        <div className="row-end">
          <button className="btn" disabled={saving} onClick={onCancel}>
            Cancel
          </button>
          <button className="btn primary" disabled={!canCreate} onClick={submit}>
            {saving ? "Creating…" : "Create skill"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Main Skills pane

export function SkillsPane({ view, onClose }: { view: ProjectView; onClose?: () => void }) {
  const skills = view.state?.skills ?? [];
  const trust = view.state?.trust;
  const [query, setQuery] = useState("");
  const [scopeFilter, setScopeFilter] = useState<"all" | "user" | "project">("all");
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [trusting, setTrusting] = useState(false);

  const selectedSkill = useMemo(() => (selectedName ? skills.find((s) => s.name === selectedName) ?? null : null), [skills, selectedName]);

  const counts = useMemo(() => {
    let user = 0;
    let project = 0;
    for (const s of skills) {
      if (s.scope === "project") project++;
      else user++;
    }
    return { all: skills.length, user, project };
  }, [skills]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return skills
      .filter((s) => {
        if (scopeFilter !== "all" && s.scope !== scopeFilter) return false;
        if (!q) return true;
        return s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q) || s.path.toLowerCase().includes(q);
      })
      .sort((a, b) => {
        if (a.scope !== b.scope) return a.scope === "project" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }, [skills, scopeFilter, query]);

  const hasUntrustedProjectSkills = !!trust?.needed && !trust.trusted && (trust.resources ?? []).some((r) => /skills/i.test(r));

  const reload = async () => {
    if (reloading) return;
    setReloading(true);
    try {
      const st = await call<State>("skills.reload", { projectId: view.id });
      applyState(st);
      toast("Skills reloaded");
    } catch (e: any) {
      toast(e?.message ?? String(e));
    } finally {
      setReloading(false);
    }
  };

  const trustProject = async () => {
    const ok = await askConfirm({
      title: "Trust this project?",
      body: "Loads .pi and .claude skills, extensions, prompt templates, and MCP servers from this folder. Extensions can run code on your machine.",
      confirmLabel: "Trust project",
      tone: "warn",
      icon: "shield",
    });
    if (!ok) return;
    setTrusting(true);
    try {
      const d = await act<State>("trust.set", { trusted: true }, "Project trusted");
      if (d) applyState(d);
    } finally {
      setTrusting(false);
    }
  };

  if (creating) {
    return (
      <CreateSkillView
        projectId={view.id}
        trusted={!!trust?.trusted || !trust?.needed}
        defaultScope={scopeFilter === "project" ? "project" : "user"}
        onCancel={() => setCreating(false)}
        onCreated={(name, needsTrust) => {
          setCreating(false);
          if (needsTrust) {
            toast(`Created /${name} — trust this project to load it`);
          } else {
            toast(`Created /${name}`);
            setSelectedName(name);
          }
        }}
      />
    );
  }

  if (selectedSkill) {
    return (
      <SkillDetailView
        skill={selectedSkill}
        projectId={view.id}
        onBack={() => setSelectedName(null)}
        onUse={(name) => useSkillInComposer(name, onClose)}
        onChanged={(next) => setSelectedName(next ?? null)}
      />
    );
  }

  return (
    <div className="sk-pane">
      <div className="sk-head">
        <div className="sk-head-l">
          <h3>Skills</h3>
          <span className="sk-count">{skills.length}</span>
        </div>
        <div className="sk-head-r">
          <button className={cx("icon-btn sm", reloading && "sk-spin")} title="Reload skills from disk" aria-label="Reload skills" disabled={reloading} onClick={reload}>
            <Icon name="refresh" />
          </button>
          <button className="btn-sm" onClick={() => setCreating(true)}>
            <Icon name="plus" />
            New skill
          </button>
        </div>
      </div>

      <p className="muted sk-intro">
        Reusable instructions the agent loads automatically when relevant, or invoke anytime with <code>/name</code>.
      </p>

      {hasUntrustedProjectSkills && (
        <div className="sk-banner">
          <Icon name="shield" className="sk-banner-ic" />
          <div className="sk-banner-copy">
            <div className="sk-banner-t">Project skills are paused</div>
            <div className="sk-banner-d">Trust this project to load skills from its workspace folders.</div>
          </div>
          <button className="btn-sm" disabled={trusting} onClick={trustProject}>
            {trusting ? "Trusting…" : "Trust project"}
          </button>
        </div>
      )}

      {skills.length > 0 && (
        <div className="sk-bar">
          <div className="sk-search">
            <Icon name="search" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter skills…"
              aria-label="Filter skills"
            />
            {query && (
              <button className="icon-btn xs" aria-label="Clear filter" onClick={() => setQuery("")}>
                <Icon name="x" />
              </button>
            )}
          </div>
          <div className="seg sk-filter" role="tablist" aria-label="Filter by scope">
            {(
              [
                ["all", "All", counts.all],
                ["user", "User", counts.user],
                ["project", "Project", counts.project],
              ] as const
            ).map(([k, label, n]) => (
              <button key={k} role="tab" aria-selected={scopeFilter === k} className={cx(scopeFilter === k && "on")} onClick={() => setScopeFilter(k)}>
                {label}
                {n > 0 && <span className="sk-seg-n">{n}</span>}
              </button>
            ))}
          </div>
        </div>
      )}

      {skills.length === 0 ? (
        <Empty icon="book" title="No skills installed">
          <span>
            Add a <code>SKILL.md</code> folder in <code>~/.pi/agent/skills</code> or <code>~/.claude/skills</code>, or create one right here.
          </span>
          <button className="btn-sm primary" style={{ marginTop: 10 }} onClick={() => setCreating(true)}>
            <Icon name="plus" />
            Create your first skill
          </button>
        </Empty>
      ) : filtered.length === 0 ? (
        <Empty icon={scopeFilter === "project" && counts.project === 0 ? "folder" : "search"} title={scopeFilter === "project" && counts.project === 0 ? "No project skills" : "No matching skills"}>
          {scopeFilter === "project" && counts.project === 0 ? (
            <>
              <span>
                Project skills live in <code>.pi/skills</code> or <code>.claude/skills</code> inside this workspace.
              </span>
              <button className="btn-sm" style={{ marginTop: 10 }} onClick={() => setCreating(true)}>
                <Icon name="plus" />
                New project skill
              </button>
            </>
          ) : (
            <>
              <span>No skills match “{query}”.</span>
              <button
                className="btn-sm"
                style={{ marginTop: 10 }}
                onClick={() => {
                  setQuery("");
                  setScopeFilter("all");
                }}
              >
                Clear filters
              </button>
            </>
          )}
        </Empty>
      ) : (
        <div className="sk-list" role="list">
          {filtered.map((s) => {
            const src = skillSourceLabel(s.path, s.scope);
            return (
              <div
                key={s.path}
                role="listitem"
                tabIndex={0}
                className="sk-row"
                onClick={() => setSelectedName(s.name)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setSelectedName(s.name);
                  }
                }}
              >
                <div className="sk-row-main">
                  <div className="sk-row-top">
                    <span className="sk-cmd">
                      <span className="sk-slash">/</span>
                      {s.name}
                    </span>
                    <span className={cx("tag", s.scope === "project" && "sk-tag-proj")}>{s.scope}</span>
                    {s.userOnly && (
                      <span className="tag warn" title="disable-model-invocation: only runs when you type /name">
                        manual
                      </span>
                    )}
                    <span className="sk-src mono" title={s.path}>
                      {src}
                    </span>
                  </div>
                  <div className="sk-desc clamp2" title={s.description}>
                    <InlineCodeText text={s.description} />
                  </div>
                </div>
                <div className="sk-row-acts">
                  <button
                    className="btn-sm sk-use-btn"
                    title={`Insert /${s.name} in the composer`}
                    onClick={(e) => {
                      e.stopPropagation();
                      useSkillInComposer(s.name, onClose);
                    }}
                  >
                    Use
                  </button>
                  <Icon name="chev" className="sk-chev" />
                </div>
              </div>
            );
          })}
        </div>
      )}

      <div className="sk-foot muted small">
        <span>Locations:</span>
        <code>~/.pi/agent/skills</code>
        <code>~/.claude/skills</code>
        <code>.pi/skills</code>
        <code>.claude/skills</code>
      </div>
    </div>
  );
}
