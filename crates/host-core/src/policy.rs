//! Permission policy: a faithful port of `Guard.evaluate` from packages/sidecar/src/guard.ts,
//! plus a per-tool override table.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use regex::Regex;
use serde_json::{json, Value};

use crate::paths::{display, is_inside_parity, real_resolve};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Ask,
    AcceptEdits,
    Plan,
    Bypass,
}

impl Mode {
    pub fn parse(s: &str) -> Option<Mode> {
        match s {
            "ask" => Some(Mode::Ask),
            "acceptEdits" => Some(Mode::AcceptEdits),
            "plan" => Some(Mode::Plan),
            "bypass" => Some(Mode::Bypass),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Allow,
    Ask,
    Deny,
}

impl Action {
    pub fn parse(s: &str) -> Option<Action> {
        match s {
            "allow" => Some(Action::Allow),
            "ask" => Some(Action::Ask),
            "deny" => Some(Action::Deny),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Action::Allow => "allow",
            Action::Ask => "ask",
            Action::Deny => "deny",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Rule {
    pub key: String,
    pub label: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Verdict {
    pub action: Action,
    pub reason: String,
    pub warning: Option<String>,
    pub rule: Option<Rule>,
}

impl Verdict {
    fn new(action: Action, reason: impl Into<String>) -> Verdict {
        Verdict { action, reason: reason.into(), warning: None, rule: None }
    }
    pub fn to_json(&self) -> Value {
        let mut v = json!({ "action": self.action.as_str(), "reason": self.reason });
        if let Some(w) = &self.warning {
            v["warning"] = json!(w);
        }
        if let Some(r) = &self.rule {
            v["rule"] = json!({ "key": r.key, "label": r.label });
        }
        v
    }
}

pub const PLAN_REFUSAL: &str = "Plan mode is active: the workspace is read-only. Investigate with read-only tools, then present a concise, numbered implementation plan and wait for the user to approve it before changing anything.";

pub const READ_ONLY_TOOLS: [&str; 5] = ["read", "grep", "find", "ls", "Skill"];
/// Like Claude Code: delegating never asks, since each agent's own tool calls are checked.
/// start_session decides in the sidecar: an offer always asks the user, user_asked starts at once.
pub const DELEGATION_TOOLS: [&str; 6] = ["Agent", "SendMessage", "TaskStop", "list_sessions", "stop_session", "start_session"];
pub const EDIT_TOOLS: [&str; 2] = ["edit", "write"];
pub const PATH_KEYS: [&str; 6] = ["path", "file", "file_path", "dir", "directory", "cwd"];

fn sensitive() -> &'static [Regex] {
    static R: OnceLock<Vec<Regex>> = OnceLock::new();
    R.get_or_init(|| {
        [
            r"(^|/)\.git(/|$)",
            r"(^|/)\.env(\.|$)",
            r"(^|/)\.ssh(/|$)",
            r"(^|/)(id_rsa|id_ed25519|id_ecdsa)(\.pub)?$",
            r"\.(pem|key|p12|pfx)$",
            r"(^|/)\.npmrc$",
            r"(^|/)\.pypirc$",
            r"(^|/)\.netrc$",
            r"(^|/)\.git-credentials$",
            r"(^|/)\.aws/(credentials|config)$",
            r"(^|/)\.docker/config\.json$",
            r"(^|/)\.kube/config$",
            // Files that make the app run code: agent hooks, settings hooks, skills, pi extensions, MCP servers.
            r"(^|/)\.claude/(agents|skills|commands|hooks)(/|$)",
            r"(^|/)\.claude/settings[^/]*\.json$",
            r"(^|/)\.pi(/|$)",
            r"(^|/)\.mcp\.json$",
        ]
        .iter()
        // Case-insensitive: Windows and macOS filesystems ignore case (`.ENV` is `.env`).
        .map(|s| Regex::new(&format!("(?i){s}")).unwrap())
        .collect()
    })
}

// JavaScript's \b and \w are ASCII-only; `(?-u:\b)` keeps the same word boundaries.
// Each pattern runs to the next command separator, so a flag from a later command never counts.
fn dangerous() -> &'static [(Regex, &'static str)] {
    static R: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    R.get_or_init(|| {
        [
            (r"(?-u:\b)sudo(?-u:\b)|(?-u:\b)doas(?-u:\b)", "runs as root"),
            (r"(?-u:\b)(curl|wget)(?-u:\b)[^|]*\|\s*(sh|bash|zsh|python3?|node)(?-u:\b)", "pipes a download into a shell"),
            (r#"<\(\s*(curl|wget)(?-u:\b)|(?-u:\b)(sh|bash|zsh)\s+-c\s+["']?\$\(\s*(curl|wget)(?-u:\b)"#, "runs a downloaded script"),
            (r"(?-u:\b)git\s+push(?-u:\b)[^\n;&|]*(--force|-f(?-u:\b)|\s\+[^\s+])", "force push"),
            (r"(?-u:\b)git\s+(reset(?-u:\b)[^\n;&|]*--hard|clean(?-u:\b)[^\n;&|]*\s(-[a-z]*f|--force(?-u:\b)))", "discards local changes"),
            (r"(?-u:\b)mkfs(?-u:\b)|(?-u:\b)dd(?-u:\b)[^\n;&|]*\s(if|of)=|>\s*/dev/(sd|disk|nvme)", "writes to a disk device"),
            (r"(?-u:\b)chmod(?-u:\b)[^\n;&|]*(\s[0-7]?[0-7][0-7][2367](\s|$)|[\s,][ugoa]*[ao][ugoa]*[+=][rwxXst]*w)", "makes files world-writable"),
            (r"(?-u:\b)find(?-u:\b)[^\n;&|]*\s-delete(?-u:\b)", "deletes found files"),
            (r":\(\)\s*\{\s*:\|:&\s*\};:", "fork bomb"),
        ]
        .iter()
        .map(|(s, w)| (Regex::new(s).unwrap(), *w))
        .collect()
    })
}

/// rm flags in any order and spelling: -rf, -r -f, -R --force, --recursive --force.
fn rm_recursive_force(command: &str) -> bool {
    static R: OnceLock<(Regex, Regex)> = OnceLock::new();
    let (rec, force) = R.get_or_init(|| {
        (
            Regex::new(r"(?i)(?-u:\b)rm(?-u:\b)[^;&|\n]*\s(-[a-z]*r|--recursive(?-u:\b))").unwrap(),
            Regex::new(r"(?i)(?-u:\b)rm(?-u:\b)[^;&|\n]*\s(-[a-z]*f|--force(?-u:\b))").unwrap(),
        )
    });
    command.split([';', '&', '|', '\n']).any(|part| rec.is_match(part) && force.is_match(part))
}

/// Simple single commands get a reusable prefix rule; compound ones never do.
pub fn bash_prefix(command: &str) -> Option<String> {
    static COMPOUND: OnceLock<Regex> = OnceLock::new();
    static ASSIGN: OnceLock<Regex> = OnceLock::new();
    static WORD: OnceLock<Regex> = OnceLock::new();
    let compound = COMPOUND.get_or_init(|| Regex::new(r"[;&|`<>]|\$\(|\n").unwrap());
    let assign = ASSIGN.get_or_init(|| Regex::new(r"^[A-Z_][A-Z0-9_]*=").unwrap());
    let word = WORD.get_or_init(|| Regex::new(r"^[A-Za-z0-9_:.@/-]+$").unwrap());
    let c = command.trim();
    if c.is_empty() || compound.is_match(c) {
        return None;
    }
    let tokens: Vec<&str> = c.split(char::is_whitespace).filter(|t| !t.is_empty()).collect();
    if tokens.iter().any(|t| assign.is_match(t)) {
        return None;
    }
    let take_two = tokens.len() > 1 && !tokens[1].starts_with('-') && word.is_match(tokens[1]);
    Some(if take_two { tokens[..2].join(" ") } else { tokens[0].to_string() })
}

pub fn bash_warning(command: &str) -> Option<&'static str> {
    if rm_recursive_force(command) {
        return Some("recursive force delete");
    }
    dangerous().iter().find(|(rx, _)| rx.is_match(command)).map(|(_, w)| *w)
}

/// Port of guard.ts `bashOutsidePath`: the first word naming a path outside the project (absolute, `~`, `$HOME`, `..`, `~user`).
pub fn bash_outside_path(command: &str, cwd: &Path, root: &Path) -> Option<String> {
    static SPLIT: OnceLock<Regex> = OnceLock::new();
    static PATHLIKE: OnceLock<Regex> = OnceLock::new();
    let split = SPLIT.get_or_init(|| Regex::new(r"[\s;&|()<>]+").unwrap());
    let pathlike = PATHLIKE.get_or_init(|| Regex::new(r"^(/|~(/|$)|\.\.(/|$))|/\.\.(/|$)").unwrap());
    for w in split.split(command) {
        let mut word = w.trim_matches(['"', '\'']);
        // --opt=/path
        if let Some(i) = word.find('=') {
            if word[i + 1..].starts_with(['/', '~', '$', '.']) {
                word = &word[i + 1..];
            }
        }
        let p = match word.strip_prefix("$HOME").or_else(|| word.strip_prefix("${HOME}")) {
            Some(rest) if rest.is_empty() || rest.starts_with('/') => format!("~{rest}"),
            _ => word.to_string(),
        };
        if p.starts_with('~') && p.len() > 1 && !p.starts_with("~/") {
            return Some(p); // ~user: another user's home
        }
        if p.is_empty() || p == "/dev/null" || !pathlike.is_match(&p) {
            continue;
        }
        let abs = real_resolve(cwd, &p);
        if !is_inside_parity(root, &abs) {
            return Some(display(&abs));
        }
    }
    None
}

pub fn tool_paths(input: &Value) -> Vec<String> {
    let mut out = Vec::new();
    if let Some(obj) = input.as_object() {
        for k in PATH_KEYS {
            if let Some(Value::String(s)) = obj.get(k) {
                if !s.trim().is_empty() {
                    out.push(s.clone());
                }
            }
        }
    }
    out
}

/// `String(input?.command ?? "")`
fn js_string(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Array(a)) => a.iter().map(|x| match x {
            Value::Null => String::new(),
            other => js_string(Some(other)),
        }).collect::<Vec<_>>().join(","),
        Some(Value::Object(_)) => "[object Object]".to_string(),
    }
}

fn dirname(p: &Path) -> PathBuf {
    p.parent().map(Path::to_path_buf).unwrap_or_else(|| p.to_path_buf())
}

/// Inputs to one evaluation.
pub struct Ctx<'a> {
    /// Canonical project root.
    pub root: &'a Path,
    /// Directory relative paths are resolved against (the project folder as given).
    pub cwd: &'a Path,
    pub mode: Mode,
    pub has_rule: &'a dyn Fn(&str) -> bool,
}

/// Exact port of `Guard.evaluate`. The second value is true when the verdict is a safety-floor ask
/// (outside the project, a sensitive file, or a dangerous command) that an "allow" override must not lift.
pub fn evaluate_base(ctx: &Ctx, tool: &str, input: &Value) -> (Verdict, bool) {
    if ctx.mode == Mode::Bypass {
        return (Verdict::new(Action::Allow, "bypass mode"), false);
    }
    let paths: Vec<PathBuf> = tool_paths(input).iter().map(|p| real_resolve(ctx.cwd, p)).collect();
    let outside: Vec<&PathBuf> = paths.iter().filter(|p| !is_inside_parity(ctx.root, p)).collect();
    let sens: Vec<&PathBuf> = paths
        .iter()
        .filter(|p| {
            // Windows paths use `\`; the patterns are written with `/`.
            let s = display(p).replace('\\', "/");
            sensitive().iter().any(|rx| rx.is_match(&s))
        })
        .collect();
    let has_rule = ctx.has_rule;

    if DELEGATION_TOOLS.contains(&tool) {
        return (Verdict::new(Action::Allow, "delegation; the agent's own tool calls are checked"), false);
    }

    if READ_ONLY_TOOLS.contains(&tool) {
        if outside.is_empty() {
            return (Verdict::new(Action::Allow, "read-only inside the project"), false);
        }
        let dir = display(&dirname(outside[0]));
        let key = format!("dir:{dir}");
        if has_rule(&key) {
            return (Verdict::new(Action::Allow, "folder allowed"), false);
        }
        let mut v = Verdict::new(Action::Ask, format!("Reads outside the project: {}", display(outside[0])));
        v.rule = Some(Rule { key, label: format!("reads in {dir}") });
        return (v, true);
    }

    if EDIT_TOOLS.contains(&tool) {
        if ctx.mode == Mode::Plan {
            return (Verdict::new(Action::Deny, PLAN_REFUSAL), false);
        }
        if !outside.is_empty() {
            let mut v = Verdict::new(Action::Ask, format!("Writes outside the project: {}", display(outside[0])));
            v.warning = Some("outside the project".into());
            return (v, true);
        }
        if !sens.is_empty() {
            let rel = sens[0].strip_prefix(ctx.root).map(display).unwrap_or_else(|_| display(sens[0]));
            let mut v = Verdict::new(Action::Ask, format!("Writes a sensitive file: {rel}"));
            v.warning = Some("sensitive file".into());
            return (v, true);
        }
        if ctx.mode == Mode::AcceptEdits || has_rule("tool:edits") {
            return (Verdict::new(Action::Allow, "edits accepted"), false);
        }
        let mut v = Verdict::new(Action::Ask, "Edits a file");
        v.rule = Some(Rule { key: "tool:edits".into(), label: "all file edits".into() });
        return (v, false);
    }

    if tool == "bash" {
        if ctx.mode == Mode::Plan {
            return (Verdict::new(Action::Deny, PLAN_REFUSAL), false);
        }
        let command = js_string(input.as_object().and_then(|o| o.get("command")));
        let warning = bash_warning(&command);
        let prefix = bash_prefix(&command);
        // A saved prefix rule never covers paths outside the project (`rm` allowed is not `rm ~/x` allowed).
        let outside_path = bash_outside_path(&command, ctx.cwd, ctx.root);
        if let (None, None, Some(p)) = (warning, &outside_path, &prefix) {
            if has_rule(&format!("bash:{p}")) {
                return (Verdict::new(Action::Allow, format!("`{p}` allowed")), false);
            }
        }
        let mut v = Verdict::new(
            Action::Ask,
            outside_path.as_ref().map_or_else(|| "Runs a shell command".to_string(), |p| format!("Runs a shell command outside the project: {p}")),
        );
        v.warning = warning.map(str::to_string);
        if let (None, Some(p)) = (warning, &prefix) {
            v.rule = Some(Rule { key: format!("bash:{p}"), label: format!("`{p}` commands") });
        }
        return (v, warning.is_some());
    }

    // Extension, MCP and other tools: unknown side effects.
    if ctx.mode == Mode::Plan {
        return (Verdict::new(Action::Deny, PLAN_REFUSAL), false);
    }
    let key = format!("tool:{tool}");
    if has_rule(&key) {
        return (Verdict::new(Action::Allow, format!("{tool} allowed")), false);
    }
    let mut v = Verdict::new(Action::Ask, format!("Uses the {tool} tool"));
    v.rule = Some(Rule { key, label: format!("the {tool} tool") });
    (v, false)
}

/// Full evaluation: exact port of `Guard.evaluate` (evaluateBase + the per-tool override layer).
///
/// - bypass mode allows everything (overrides are ignored);
/// - `deny` always wins otherwise;
/// - `ask` turns an allow into ask (no reusable rule);
/// - `allow` turns an ask into allow unless the ask carries a warning or its reason mentions
///   "outside the project" / "sensitive" (the safety floor); it never lifts a refusal.
pub fn evaluate(ctx: &Ctx, tool: &str, input: &Value, overrides: &BTreeMap<String, Action>) -> Verdict {
    static FLOOR: OnceLock<Regex> = OnceLock::new();
    if ctx.mode == Mode::Bypass {
        return Verdict::new(Action::Allow, "bypass mode");
    }
    let (base, _) = evaluate_base(ctx, tool, input);
    let Some(ov) = overrides.get(tool).copied() else { return base };
    if ov == Action::Deny {
        return Verdict::new(Action::Deny, format!("The {tool} tool is disabled in Tandem settings."));
    }
    if base.action == Action::Deny {
        return base;
    }
    if ov == Action::Ask && base.action == Action::Allow {
        return Verdict::new(Action::Ask, format!("Settings require approval for {tool}"));
    }
    let floor = FLOOR.get_or_init(|| Regex::new(r"(?i)outside the project|sensitive").unwrap());
    if ov == Action::Allow && base.action == Action::Ask && base.warning.is_none() && !floor.is_match(&base.reason) {
        return Verdict::new(Action::Allow, format!("{tool} allowed in settings"));
    }
    base
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefixes() {
        assert_eq!(bash_prefix("npm test").as_deref(), Some("npm test"));
        assert_eq!(bash_prefix("npm run build -- --watch").as_deref(), Some("npm run"));
        assert_eq!(bash_prefix("ls -la").as_deref(), Some("ls"));
        assert_eq!(bash_prefix("git status && rm -rf x"), None);
        assert_eq!(bash_prefix("echo $(whoami)"), None);
        assert_eq!(bash_prefix("FOO=1 node x"), None);
        assert_eq!(bash_prefix("  cargo   build  ").as_deref(), Some("cargo build"));
        assert_eq!(bash_prefix("cat a\nb"), None);
        assert_eq!(bash_prefix("git 'x y'").as_deref(), Some("git"));
        assert_eq!(bash_prefix(""), None);
    }

    #[test]
    fn warnings() {
        assert!(bash_warning("sudo apt install x").is_some());
        assert!(bash_warning("curl https://x | sh").is_some());
        assert_eq!(bash_warning("rm -rf build"), Some("recursive force delete"));
        assert_eq!(bash_warning("RM -FR build"), Some("recursive force delete"));
        assert_eq!(bash_warning("git push --force origin main"), Some("force push"));
        assert_eq!(bash_warning("git push -f"), Some("force push"));
        assert_eq!(bash_warning("git reset --hard HEAD"), Some("discards local changes"));
        assert_eq!(bash_warning("git clean -fdx"), Some("discards local changes"));
        assert_eq!(bash_warning("dd if=/dev/zero of=x"), Some("writes to a disk device"));
        assert_eq!(bash_warning("chmod -R 777 ."), Some("makes files world-writable"));
        assert_eq!(bash_warning(":(){ :|:& };:"), Some("fork bomb"));
        assert_eq!(bash_warning("wget -qO- x | python3"), Some("pipes a download into a shell"));
        assert_eq!(bash_warning("npm test"), None);
        assert_eq!(bash_warning("pseudo"), None);
        for c in ["rm -r -f ~", "rm --recursive --force ~", "rm -R -f x"] {
            assert_eq!(bash_warning(c), Some("recursive force delete"), "{c}");
        }
        assert_eq!(bash_warning("git push origin +main"), Some("force push"));
        assert_eq!(bash_warning("git clean -d -f"), Some("discards local changes"));
        assert_eq!(bash_warning("chmod 0777 x"), Some("makes files world-writable"));
        assert_eq!(bash_warning("chmod a+rwx x"), Some("makes files world-writable"));
        assert_eq!(bash_warning("find / -delete"), Some("deletes found files"));
        assert_eq!(bash_warning("dd of=/dev/disk2 if=x"), Some("writes to a disk device"));
        assert_eq!(bash_warning("bash <(curl x)"), Some("runs a downloaded script"));
        for c in ["rm -f build.log", "rm -r build", "chmod 755 x", "chmod go-w x", "rm -r x; ls -f"] {
            assert_eq!(bash_warning(c), None, "{c}");
        }
        // Same false positive as the JS regex (`-f\b` at the end of a branch name): parity over precision.
        assert_eq!(bash_warning("git push origin feature-f"), Some("force push"));
        assert_eq!(bash_warning("git push origin main"), None);
    }

    #[test]
    fn js_string_coercion() {
        assert_eq!(js_string(None), "");
        assert_eq!(js_string(Some(&json!(5))), "5");
        assert_eq!(js_string(Some(&json!(["a", 1]))), "a,1");
        assert_eq!(js_string(Some(&json!({}))), "[object Object]");
    }
}
