//! Per-project state: canonical root, session/project rules, tool override table, env policy, audit.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde_json::{json, Map, Value};

use crate::audit::Audit;
use crate::error::{CoreError, R};
use crate::paths::{display, is_inside, real_resolve, resolve_lexical, resolve_strict};
use crate::policy::{self, Action, Mode, Verdict};

pub struct Project {
    /// The folder as given (absolute); relative tool paths resolve against it, as in guard.ts.
    pub cwd: PathBuf,
    /// Canonical root (`realResolve(cwd, ".")`).
    pub root: PathBuf,
    pub root_key: String,
    rules_file: PathBuf,
    policy_file: PathBuf,
    session_rules: Mutex<BTreeSet<String>>,
    project_rules: Mutex<BTreeSet<String>>,
    overrides: Mutex<Overrides>,
    pub audit: Option<Audit>,
    pub scrub_env: bool,
    pub env_allow: HashSet<String>,
}

type Stamp = Option<(std::time::SystemTime, u64)>;

struct Overrides {
    stamp: Stamp,
    tools: BTreeMap<String, Action>,
}

fn file_stamp(file: &Path) -> Stamp {
    fs::metadata(file).ok().map(|m| (m.modified().unwrap_or(std::time::UNIX_EPOCH), m.len()))
}

fn load_overrides(file: &Path) -> BTreeMap<String, Action> {
    let mut out = BTreeMap::new();
    if let Some(Value::Object(tools)) = read_json_object(file).get("tools") {
        for (k, v) in tools {
            if let Some(a) = v.as_str().and_then(Action::parse) {
                out.insert(k.clone(), a);
            }
        }
    }
    out
}

fn tools_json(tools: &BTreeMap<String, Action>) -> Value {
    let m: Map<String, Value> = tools.iter().map(|(k, v)| (k.clone(), json!(v.as_str()))).collect();
    json!({ "tools": m })
}

fn read_json_object(file: &Path) -> Map<String, Value> {
    fs::read_to_string(file)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| match v {
            Value::Object(m) => Some(m),
            _ => None,
        })
        .unwrap_or_default()
}

/// Same as guard.ts: `JSON.stringify(all, null, 2)` to `<file>.<pid>.tmp`, mode 0600, then rename.
pub fn write_json_atomic(file: &Path, value: &Value) -> io::Result<()> {
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir)?;
    }
    let tmp = PathBuf::from(format!("{}.{}.tmp", file.display(), std::process::id()));
    let text = serde_json::to_string_pretty(value).map_err(io::Error::other)?;
    {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        use std::io::Write;
        let mut f = opts.open(&tmp)?;
        f.write_all(text.as_bytes())?;
    }
    fs::rename(&tmp, file)
}

pub struct InitParams {
    pub root: String,
    pub rules_file: PathBuf,
    pub policy_file: PathBuf,
    pub audit_dir: Option<PathBuf>,
    pub scrub_env: bool,
    pub env_allow: Vec<String>,
}

impl Project {
    pub fn open(p: InitParams) -> R<Project> {
        let base = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
        let cwd = resolve_lexical(&base, &p.root);
        let root = real_resolve(&cwd, ".");
        if !root.is_dir() {
            return Err(CoreError::new("not_found", format!("project root is not a directory: {}", display(&root))));
        }
        let root_key = display(&root);
        let rules: BTreeSet<String> = match read_json_object(&p.rules_file).get(&root_key) {
            Some(Value::Array(a)) => a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect(),
            _ => BTreeSet::new(),
        };
        let overrides = Overrides { stamp: file_stamp(&p.policy_file), tools: load_overrides(&p.policy_file) };
        Ok(Project {
            cwd,
            root,
            root_key,
            rules_file: p.rules_file,
            policy_file: p.policy_file,
            session_rules: Mutex::new(BTreeSet::new()),
            project_rules: Mutex::new(rules),
            overrides: Mutex::new(overrides),
            audit: p.audit_dir.map(Audit::new),
            scrub_env: p.scrub_env,
            env_allow: p.env_allow.into_iter().collect(),
        })
    }

    pub fn audit(&self, method: &str, summary: Value) {
        if let Some(a) = &self.audit {
            a.log(method, summary);
        }
    }

    // ------------------------------------------------------------------ policy

    /// The override table, reloaded when the (global, shared) policy file changed on disk:
    /// the sidecar's `Policy` and other projects' cores may write it too.
    fn overrides(&self) -> std::sync::MutexGuard<'_, Overrides> {
        let mut o = self.overrides.lock().unwrap();
        let stamp = file_stamp(&self.policy_file);
        if stamp != o.stamp {
            o.tools = load_overrides(&self.policy_file);
            o.stamp = stamp;
        }
        o
    }

    pub fn evaluate(&self, tool: &str, input: &Value, mode: Mode) -> Verdict {
        let session = self.session_rules.lock().unwrap();
        let project = self.project_rules.lock().unwrap();
        let has_rule = |k: &str| session.contains(k) || project.contains(k);
        let ctx = policy::Ctx { root: &self.root, cwd: &self.cwd, mode, has_rule: &has_rule };
        let overrides = self.overrides();
        policy::evaluate(&ctx, tool, input, &overrides.tools)
    }

    pub fn policy_json(&self) -> Value {
        tools_json(&self.overrides().tools)
    }

    /// Same file format as guard.ts `Policy.set`: `{ "tools": { … } }`, atomic, mode 0600.
    pub fn set_tool(&self, tool: &str, action: Option<Action>) -> R<Value> {
        let mut o = self.overrides.lock().unwrap();
        // Read-modify-write from disk so concurrent writers' entries survive.
        o.tools = load_overrides(&self.policy_file);
        match action {
            Some(a) => {
                o.tools.insert(tool.to_string(), a);
            }
            None => {
                o.tools.remove(tool);
            }
        }
        write_json_atomic(&self.policy_file, &tools_json(&o.tools))?;
        o.stamp = file_stamp(&self.policy_file);
        Ok(tools_json(&o.tools))
    }

    // ------------------------------------------------------------------ rules

    pub fn rules_json(&self) -> Value {
        let s = self.session_rules.lock().unwrap();
        let p = self.project_rules.lock().unwrap();
        json!({ "session": s.iter().collect::<Vec<_>>(), "project": p.iter().collect::<Vec<_>>() })
    }

    fn save_project_rules(&self, rules: &BTreeSet<String>) -> io::Result<()> {
        let mut all = read_json_object(&self.rules_file);
        all.insert(self.root_key.clone(), json!(rules.iter().collect::<Vec<_>>()));
        write_json_atomic(&self.rules_file, &Value::Object(all))
    }

    /// Mirrors guard.ts: a remembered rule is always added to the session; "project" also persists it.
    pub fn add_rule(&self, key: &str, project: bool) -> R<Value> {
        self.session_rules.lock().unwrap().insert(key.to_string());
        if project {
            let mut p = self.project_rules.lock().unwrap();
            p.insert(key.to_string());
            self.save_project_rules(&p)?;
        }
        Ok(self.rules_json())
    }

    pub fn remove_rule(&self, key: &str) -> R<Value> {
        self.session_rules.lock().unwrap().remove(key);
        {
            let mut p = self.project_rules.lock().unwrap();
            if p.remove(key) {
                self.save_project_rules(&p)?;
            }
        }
        Ok(self.rules_json())
    }

    pub fn clear_session_rules(&self) -> Value {
        self.session_rules.lock().unwrap().clear();
        self.rules_json()
    }

    // ------------------------------------------------------------------ paths

    /// Resolve a path for an fs/exec operation and enforce the project root.
    pub fn resolve(&self, p: &str, allow_outside: bool) -> R<PathBuf> {
        if p.is_empty() {
            return Err(CoreError::new("invalid_params", "empty path"));
        }
        let abs = resolve_strict(&self.cwd, p)?;
        if !allow_outside && !is_inside(&self.root, &abs) {
            return Err(CoreError::new("outside_root", format!("path is outside the project: {}", display(&abs))));
        }
        Ok(abs)
    }
}
