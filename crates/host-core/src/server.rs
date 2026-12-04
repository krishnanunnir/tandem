//! Request dispatch for the NDJSON protocol.

use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use std::thread;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde_json::{json, Value};

use crate::audit::clip;
use crate::error::{CoreError, R};
use crate::exec::{self, ExecSpec, Registry};
use crate::fsops;
use crate::out::Out;
use crate::paths::display;
use crate::policy::{self, Action, Mode};
use crate::project::{InitParams, Project};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");

pub struct Core {
    project: RwLock<Option<Arc<Project>>>,
    pub execs: Registry,
    pub out: Arc<Out>,
}

fn s<'a>(p: &'a Value, k: &str) -> R<&'a str> {
    p.get(k).and_then(Value::as_str).ok_or_else(|| CoreError::invalid(format!("missing string param: {k}")))
}
fn opt_s<'a>(p: &'a Value, k: &str) -> Option<&'a str> {
    p.get(k).and_then(Value::as_str)
}
fn opt_bool(p: &Value, k: &str) -> Option<bool> {
    p.get(k).and_then(Value::as_bool)
}
fn opt_u64(p: &Value, k: &str) -> Option<u64> {
    p.get(k).and_then(|v| v.as_u64().or_else(|| v.as_f64().filter(|f| *f >= 0.0).map(|f| f as u64)))
}

/// Methods that may block on the file system or a child process run on their own thread.
fn is_slow(method: &str) -> bool {
    method.starts_with("fs.") || method == "exec.start"
}

impl Core {
    pub fn new(out: Arc<Out>) -> Arc<Core> {
        let core = Arc::new(Core { project: RwLock::new(None), execs: Registry::default(), out: out.clone() });
        let weak = Arc::downgrade(&core);
        out.set_on_close(move || {
            if let Some(c) = weak.upgrade() {
                c.execs.kill_all();
            }
        });
        core
    }

    fn project(&self) -> R<Arc<Project>> {
        self.project
            .read()
            .unwrap()
            .clone()
            .ok_or_else(|| CoreError::new("not_initialized", "call init first"))
    }

    /// Handle one input line. Responses are written to `out`; returns false on `shutdown`.
    pub fn handle_line(self: &Arc<Self>, line: &str) -> bool {
        let line = line.trim();
        if line.is_empty() {
            return true;
        }
        let msg: Value = match serde_json::from_str(line) {
            Ok(v) => v,
            Err(e) => {
                self.out.line(&json!({ "id": Value::Null, "error": { "code": "parse_error", "message": e.to_string() } }));
                return true;
            }
        };
        let (id, method, params) = match msg {
            Value::Object(mut map) => {
                let id = map.remove("id").unwrap_or(Value::Null);
                let method = match map.remove("method") {
                    Some(Value::String(s)) => s,
                    _ => String::new(),
                };
                let params = map.remove("params").unwrap_or(Value::Null);
                (id, method, params)
            }
            _ => (Value::Null, String::new(), Value::Null),
        };
        if method == "shutdown" {
            self.execs.kill_all();
            self.respond(id, Ok(json!({ "ok": true })));
            return false;
        }
        if is_slow(&method) {
            let core = self.clone();
            thread::spawn(move || {
                let r = core.call(&method, &params);
                core.respond(id, r);
            });
        } else {
            let r = self.call(&method, &params);
            self.respond(id, r);
        }
        true
    }

    fn respond(&self, id: Value, r: R<Value>) {
        let v = match r {
            Ok(result) => json!({ "id": id, "result": result }),
            Err(e) => json!({ "id": id, "error": { "code": e.code, "message": e.message } }),
        };
        self.out.line(&v);
    }

    pub fn call(&self, method: &str, p: &Value) -> R<Value> {
        match method {
            "ping" => Ok(json!({ "ok": true })),
            "init" => self.init(p),
            "policy.evaluate" => {
                let pr = self.project()?;
                let tool = s(p, "tool")?;
                let mode_s = opt_s(p, "mode").unwrap_or("ask");
                let mode = Mode::parse(mode_s).ok_or_else(|| CoreError::invalid(format!("unknown mode: {mode_s}")))?;
                let input = p.get("input").unwrap_or(&Value::Null);
                let v = pr.evaluate(tool, input, mode);
                if pr.audit.is_some() {
                    let mut sum = json!({ "tool": tool, "mode": mode_s, "action": v.action.as_str(), "reason": v.reason });
                    let paths = policy::tool_paths(input);
                    if !paths.is_empty() {
                        sum["paths"] = json!(paths);
                    }
                    if let Some(c) = input.get("command").and_then(Value::as_str) {
                        sum["command"] = json!(clip(c, 1000));
                    }
                    pr.audit("policy.evaluate", sum);
                }
                Ok(v.to_json())
            }
            "policy.get" => Ok(self.project()?.policy_json()),
            "policy.setTool" => {
                let pr = self.project()?;
                let tool = s(p, "tool")?;
                let action = match p.get("action") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(a)) => Some(Action::parse(a).ok_or_else(|| CoreError::invalid(format!("unknown action: {a}")))?),
                    Some(_) => return Err(CoreError::invalid("action must be allow|ask|deny|null")),
                };
                let r = pr.set_tool(tool, action)?;
                pr.audit("policy.setTool", json!({ "tool": tool, "action": action.map(Action::as_str) }));
                Ok(r)
            }
            "rules.add" => {
                let pr = self.project()?;
                let key = s(p, "key")?;
                let project = match opt_s(p, "scope").unwrap_or("session") {
                    "session" => false,
                    "project" => true,
                    other => return Err(CoreError::invalid(format!("unknown scope: {other}"))),
                };
                let r = pr.add_rule(key, project)?;
                pr.audit("rules.add", json!({ "key": key, "scope": if project { "project" } else { "session" } }));
                Ok(r)
            }
            "rules.remove" => {
                let pr = self.project()?;
                let key = s(p, "key")?;
                let r = pr.remove_rule(key)?;
                pr.audit("rules.remove", json!({ "key": key }));
                Ok(r)
            }
            "rules.list" => Ok(self.project()?.rules_json()),
            "rules.clearSession" => Ok(self.project()?.clear_session_rules()),
            "fs.read" => {
                let pr = self.project()?;
                let path = self.path(&pr, p)?;
                fsops::read(&path, opt_u64(p, "maxBytes"))
            }
            "fs.write" => {
                let pr = self.project()?;
                let path = self.path(&pr, p)?;
                let data = B64.decode(s(p, "data")?).map_err(|e| CoreError::invalid(format!("data is not base64: {e}")))?;
                let r = fsops::write(&path, &data)?;
                pr.audit("fs.write", json!({ "path": display(&path), "bytes": data.len(), "allowOutside": opt_bool(p, "allowOutside").unwrap_or(false) }));
                Ok(r)
            }
            "fs.mkdir" => {
                let pr = self.project()?;
                let path = self.path(&pr, p)?;
                fsops::mkdir(&path)
            }
            "fs.access" => {
                let pr = self.project()?;
                let path = self.path(&pr, p)?;
                fsops::access(&path, opt_bool(p, "write").unwrap_or(false))
            }
            "fs.stat" => {
                let pr = self.project()?;
                fsops::stat(&self.path(&pr, p)?)
            }
            "fs.exists" => {
                let pr = self.project()?;
                Ok(fsops::exists(&self.path(&pr, p)?))
            }
            "fs.readdir" => {
                let pr = self.project()?;
                fsops::readdir(&self.path(&pr, p)?)
            }
            "fs.glob" => {
                let pr = self.project()?;
                let cwd = pr.resolve(opt_s(p, "cwd").unwrap_or("."), opt_bool(p, "allowOutside").unwrap_or(false))?;
                let ignore: Vec<String> = p
                    .get("ignore")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                    .unwrap_or_default();
                let limit = opt_u64(p, "limit").unwrap_or(1000) as usize;
                fsops::glob_walk(&cwd, s(p, "pattern")?, &ignore, limit)
            }
            "exec.start" => self.exec_start(p),
            "exec.kill" => Ok(json!({ "ok": self.execs.kill(s(p, "execId")?) })),
            "" => Err(CoreError::invalid("missing method")),
            other => Err(CoreError::new("unknown_method", format!("unknown method: {other}"))),
        }
    }

    fn path(&self, pr: &Project, p: &Value) -> R<PathBuf> {
        pr.resolve(s(p, "path")?, opt_bool(p, "allowOutside").unwrap_or(false))
    }

    fn init(&self, p: &Value) -> R<Value> {
        let root = s(p, "root")?.to_string();
        let rules_file = PathBuf::from(s(p, "rulesFile")?);
        let policy_file = PathBuf::from(s(p, "policyFile")?);
        let audit_dir = opt_s(p, "auditDir").filter(|d| !d.is_empty()).map(PathBuf::from);
        let env_allow = p
            .get("envAllow")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
            .unwrap_or_default();
        let pr = Project::open(InitParams {
            root,
            rules_file,
            policy_file,
            audit_dir,
            scrub_env: opt_bool(p, "scrubEnv").unwrap_or(true),
            env_allow,
        })?;
        let root = pr.root_key.clone();
        pr.audit("init", json!({ "root": root, "pid": std::process::id(), "version": VERSION }));
        *self.project.write().unwrap() = Some(Arc::new(pr));
        Ok(json!({ "root": root }))
    }

    fn exec_start(&self, p: &Value) -> R<Value> {
        let pr = self.project()?;
        let exec_id = s(p, "execId")?;
        let command = s(p, "command")?;
        let cwd = pr.resolve(opt_s(p, "cwd").unwrap_or("."), opt_bool(p, "allowOutside").unwrap_or(false))?;
        let timeout = opt_u64(p, "timeoutMs").filter(|t| *t > 0).map(Duration::from_millis);
        let mut env = Vec::new();
        if let Some(obj) = p.get("env").and_then(Value::as_object) {
            for (k, v) in obj {
                if k.is_empty() || k.contains('=') || k.contains('\0') {
                    return Err(CoreError::invalid(format!("bad env name: {k:?}")));
                }
                match v {
                    Value::Null => env.push((k.clone(), None)),
                    Value::String(s) => env.push((k.clone(), Some(s.clone()))),
                    other => env.push((k.clone(), Some(other.to_string()))),
                }
            }
        }
        pr.audit("exec.start", json!({ "execId": exec_id, "command": clip(command, 2000), "cwd": display(&cwd) }));
        let r = exec::run(
            &self.execs,
            &self.out,
            ExecSpec { exec_id, command, cwd: &cwd, timeout, env, scrub: pr.scrub_env, env_allow: &pr.env_allow },
        );
        match &r {
            Ok(v) => pr.audit("exec.exit", json!({ "execId": exec_id, "result": v })),
            Err(e) => pr.audit("exec.exit", json!({ "execId": exec_id, "error": e.message })),
        }
        r
    }
}
