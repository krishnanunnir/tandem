//! Sandboxed command execution: `/bin/bash -c` in its own process group, stdin null,
//! stdout+stderr merged into one pipe and streamed as `exec.data` notifications.

use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::path::Path;
use std::process::{Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use regex::Regex;
use serde_json::{json, Value};

use crate::error::{CoreError, R};
use crate::out::Out;

/// How long to keep reading output after the shell exited while background processes still hold the pipe.
const EXIT_GRACE: Duration = Duration::from_millis(250);
const KILL_GRACE: Duration = Duration::from_secs(2);

/// Variables removed before shell commands run: secret-looking names (`*_TOKEN`, `*_KEY`, `MYSQL_PWD`,
/// `SENTRY_DSN`, `GITHUB_PAT`…) and any value with a password in a URL (`DATABASE_URL=postgres://u:p@h`).
/// Keep the patterns in step with `SECRET_ENV` in packages/sidecar/src/hostcore.ts.
pub fn secret_env(name: &str, value: &str) -> bool {
    static NAME: OnceLock<Regex> = OnceLock::new();
    static VALUE: OnceLock<Regex> = OnceLock::new();
    let name_rx = NAME.get_or_init(|| {
        Regex::new(r"(?i)api[_-]?key|token|secret|password|passwd|credential|private[_-]?key|session[_-]?key|(^|_)(key|pwd|pass|pat|auth|dsn)(_|$)").unwrap()
    });
    let value_rx = VALUE.get_or_init(|| Regex::new(r"(?i)^[a-z][a-z0-9+.-]*://[^/@\s:]*:[^/@\s]+@").unwrap());
    // The ssh agent socket is not a secret, and git over ssh needs it.
    name != "SSH_AUTH_SOCK" && (name_rx.is_match(name) || value_rx.is_match(value))
}

pub struct Handle {
    pid: u32,
    done: AtomicBool,
    killed: AtomicBool,
}

#[derive(Default)]
pub struct Registry {
    running: Mutex<HashMap<String, Arc<Handle>>>,
}

fn kill_group(pid: u32, hard: bool) {
    #[cfg(unix)]
    {
        let sig = if hard { libc::SIGKILL } else { libc::SIGTERM };
        // SAFETY: plain syscall; a negative pid addresses the process group we created.
        unsafe {
            libc::kill(-(pid as libc::pid_t), sig);
        }
    }
    #[cfg(windows)]
    {
        let _ = hard;
        let _ = Command::new("taskkill").args(["/T", "/F", "/PID", &pid.to_string()]).stdout(Stdio::null()).stderr(Stdio::null()).status();
    }
}

/// SIGTERM the group now, SIGKILL it after the grace period if still running.
fn terminate(h: &Arc<Handle>) {
    kill_group(h.pid, false);
    let h = h.clone();
    thread::spawn(move || {
        thread::sleep(KILL_GRACE);
        // Never SIGKILL after the process was reaped: the PGID may already be recycled.
        if !h.done.load(Ordering::SeqCst) {
            kill_group(h.pid, true);
        }
    });
}

impl Registry {
    pub fn kill(&self, exec_id: &str) -> bool {
        let h = self.running.lock().unwrap().get(exec_id).cloned();
        match h {
            Some(h) => {
                h.killed.store(true, Ordering::SeqCst);
                if !h.done.load(Ordering::SeqCst) {
                    terminate(&h);
                }
                true
            }
            None => false,
        }
    }

    pub fn kill_all(&self) {
        for h in self.running.lock().unwrap().values() {
            if !h.done.load(Ordering::SeqCst) {
                kill_group(h.pid, true);
            }
        }
    }
}

pub struct ExecSpec<'a> {
    pub exec_id: &'a str,
    pub command: &'a str,
    pub cwd: &'a Path,
    pub timeout: Option<Duration>,
    /// Variables to set (Some) or unset (None) after scrubbing.
    pub env: Vec<(String, Option<String>)>,
    pub scrub: bool,
    pub env_allow: &'a HashSet<String>,
}

/// On Windows, run commands with Git Bash like pi does (pi's `bash` tool expects bash
/// syntax). `HARNESS_SHELL` overrides; WSL's System32 `bash.exe` is skipped; `cmd` is the
/// last resort.
#[cfg(windows)]
fn windows_bash() -> Option<std::path::PathBuf> {
    use std::path::PathBuf;
    if let Ok(p) = std::env::var("HARNESS_SHELL") {
        if !p.is_empty() && Path::new(&p).exists() {
            return Some(PathBuf::from(p));
        }
    }
    let mut candidates: Vec<PathBuf> = Vec::new();
    for var in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
        if let Ok(dir) = std::env::var(var) {
            candidates.push(Path::new(&dir).join("Git").join("bin").join("bash.exe"));
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        candidates.push(Path::new(&local).join("Programs").join("Git").join("bin").join("bash.exe"));
    }
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            let lower = dir.to_string_lossy().to_lowercase();
            if lower.contains("system32") || lower.contains("windowsapps") {
                continue;
            }
            candidates.push(dir.join("bash.exe"));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

fn shell(command: &str) -> Command {
    #[cfg(windows)]
    {
        static BASH: OnceLock<Option<std::path::PathBuf>> = OnceLock::new();
        if let Some(bash) = BASH.get_or_init(windows_bash) {
            let mut c = Command::new(bash);
            c.arg("-c").arg(command);
            return c;
        }
        let mut c = Command::new("cmd");
        c.arg("/C").arg(command);
        c
    }
    #[cfg(not(windows))]
    {
        static BASH: OnceLock<&'static str> = OnceLock::new();
        let bash = *BASH.get_or_init(|| if Path::new("/bin/bash").exists() { "/bin/bash" } else { "bash" });
        let mut c = Command::new(bash);
        c.arg("-c").arg(command);
        c
    }
}

enum Ev {
    Exit(std::io::Result<ExitStatus>),
    Eof,
}

pub fn run(reg: &Registry, out: &Arc<Out>, spec: ExecSpec) -> R<Value> {
    if !spec.cwd.is_dir() {
        return Err(CoreError::new("not_found", format!("working directory does not exist: {}", spec.cwd.display())));
    }
    let (mut reader, writer) = std::io::pipe().map_err(CoreError::from)?;
    let mut cmd = shell(spec.command);
    cmd.current_dir(spec.cwd).stdin(Stdio::null()).stdout(writer.try_clone().map_err(CoreError::from)?).stderr(writer);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    if spec.scrub {
        for (k, v) in std::env::vars_os() {
            let name = k.to_string_lossy();
            if secret_env(&name, &v.to_string_lossy()) && !spec.env_allow.contains(name.as_ref()) {
                cmd.env_remove(&k);
            }
        }
    }
    for (k, v) in &spec.env {
        match v {
            Some(v) => cmd.env(k, v),
            None => cmd.env_remove(k),
        };
    }

    let start = Instant::now();
    let handle;
    let mut child;
    {
        // Register under the lock so a concurrent duplicate id or kill sees a consistent state.
        let mut running = reg.running.lock().unwrap();
        if running.contains_key(spec.exec_id) {
            return Err(CoreError::invalid(format!("execId already running: {}", spec.exec_id)));
        }
        child = cmd.spawn().map_err(|e| CoreError::new("io", format!("spawn failed: {e}")))?;
        handle = Arc::new(Handle { pid: child.id(), done: AtomicBool::new(false), killed: AtomicBool::new(false) });
        running.insert(spec.exec_id.to_string(), handle.clone());
    }
    // Close our copies of the pipe's write end so EOF arrives when the children are done.
    drop(cmd);

    let (tx, rx) = mpsc::channel::<Ev>();
    let finished = Arc::new(AtomicBool::new(false));
    {
        let tx = tx.clone();
        let out = out.clone();
        let id = spec.exec_id.to_string();
        let finished = finished.clone();
        thread::spawn(move || {
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if finished.load(Ordering::SeqCst) {
                            continue;
                        }
                        out.event("exec.data", json!({ "execId": id, "data": B64.encode(&buf[..n]) }));
                    }
                }
            }
            let _ = tx.send(Ev::Eof);
        });
    }
    {
        let h = handle.clone();
        thread::spawn(move || {
            let st = child.wait();
            h.done.store(true, Ordering::SeqCst);
            let _ = tx.send(Ev::Exit(st));
        });
    }

    let deadline = spec.timeout.map(|t| start + t);
    let mut status: Option<std::io::Result<ExitStatus>> = None;
    let mut eof = false;
    let mut timed_out = false;
    let mut grace_until: Option<Instant> = None;
    loop {
        if status.is_some() && eof {
            break;
        }
        let now = Instant::now();
        let wait_until = match (grace_until, deadline) {
            (Some(g), _) => Some(g),
            (None, Some(d)) if !timed_out => Some(d),
            _ => None,
        };
        let ev = match wait_until {
            Some(t) => match rx.recv_timeout(t.saturating_duration_since(now)) {
                Ok(ev) => Some(ev),
                Err(mpsc::RecvTimeoutError::Timeout) => None,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            },
            None => match rx.recv() {
                Ok(ev) => Some(ev),
                Err(_) => break,
            },
        };
        match ev {
            Some(Ev::Exit(st)) => {
                status = Some(st);
                grace_until = Some(Instant::now() + EXIT_GRACE);
            }
            Some(Ev::Eof) => eof = true,
            None if grace_until.is_some() => break,
            None => {
                timed_out = true;
                terminate(&handle);
            }
        }
    }
    finished.store(true, Ordering::SeqCst);
    reg.running.lock().unwrap().remove(spec.exec_id);

    let duration_ms = start.elapsed().as_millis() as u64;
    let mut res = json!({
        "exitCode": Value::Null,
        "timedOut": timed_out,
        "killed": handle.killed.load(Ordering::SeqCst),
        "durationMs": duration_ms,
    });
    match status {
        Some(Ok(st)) => {
            res["exitCode"] = json!(st.code());
            #[cfg(unix)]
            {
                use std::os::unix::process::ExitStatusExt;
                if let Some(sig) = st.signal() {
                    res["signal"] = json!(sig);
                }
            }
        }
        Some(Err(e)) => return Err(CoreError::new("io", format!("wait failed: {e}"))),
        None => {}
    }
    Ok(res)
}

#[cfg(test)]
mod tests {
    use super::secret_env;

    #[test]
    fn secret_env_names_and_values() {
        for (k, v) in [
            ("AWS_SECRET_ACCESS_KEY", "x"),
            ("GH_TOKEN", "x"),
            ("OPENAI_API_KEY", "x"),
            ("OPENAI_KEY", "x"),
            ("STRIPE_KEY", "x"),
            ("AWS_ACCESS_KEY_ID", "x"),
            ("MYSQL_PWD", "x"),
            ("SMTP_PASS", "x"),
            ("SENTRY_DSN", "https://abc@o1.ingest.sentry.io/1"),
            ("GITHUB_PAT", "x"),
            ("NPM_CONFIG__AUTH", "x"),
            ("DATABASE_URL", "postgres://user:hunter2@db:5432/app"),
            ("REDIS_URL", "redis://:hunter2@cache:6379"),
        ] {
            assert!(secret_env(k, v), "{k} should be scrubbed");
        }
        for (k, v) in [
            ("PATH", "/usr/bin"),
            ("HOME", "/home/u"),
            ("KEYBOARD", "us"),
            ("XAUTHORITY", "/tmp/x"),
            ("SSH_AUTH_SOCK", "/tmp/agent.sock"),
            ("DATABASE_URL", "postgres://db:5432/app"),
            ("HOMEPAGE_URL", "https://example.com/a@b"),
        ] {
            assert!(!secret_env(k, v), "{k} should be kept");
        }
    }
}
