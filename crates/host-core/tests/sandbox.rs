//! fs root enforcement (incl. symlink escapes), exec streaming/timeout/kill, env scrubbing.
#![cfg(unix)]

mod common;

use std::fs;
use std::os::unix::fs::symlink;
use std::thread;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use common::*;
use serde_json::{json, Value};

fn b64(s: &str) -> String {
    B64.encode(s)
}
fn unb64(v: &Value) -> String {
    String::from_utf8(B64.decode(v.as_str().unwrap()).unwrap()).unwrap()
}

#[test]
fn fs_roundtrip_inside_root() {
    let t = tmp();
    let c = core(&t);
    c.call("fs.write", &json!({"path": "sub/dir/a.txt", "data": b64("hello")})).unwrap();
    assert_eq!(fs::read_to_string(t.root.join("sub/dir/a.txt")).unwrap(), "hello");
    let abs = t.root.join("sub/dir/a.txt");
    let r = c.call("fs.read", &json!({"path": abs.to_str().unwrap()})).unwrap();
    assert_eq!(unb64(&r["data"]), "hello");
    assert_eq!(r["size"], 5);
    assert_eq!(r["truncated"], false);
    let r = c.call("fs.read", &json!({"path": "sub/dir/a.txt", "maxBytes": 2})).unwrap();
    assert_eq!(unb64(&r["data"]), "he");
    assert_eq!(r["truncated"], true);
    assert_eq!(r["size"], 5);

    let st = c.call("fs.stat", &json!({"path": "sub"})).unwrap();
    assert_eq!(st["isDir"], true);
    assert_eq!(st["isFile"], false);
    let st = c.call("fs.stat", &json!({"path": "sub/dir/a.txt"})).unwrap();
    assert_eq!(st["size"], 5);
    assert!(st["mtimeMs"].as_f64().unwrap() > 1.6e12);
    assert_eq!(c.call("fs.exists", &json!({"path": "sub/dir/a.txt"})).unwrap(), json!(true));
    assert_eq!(c.call("fs.exists", &json!({"path": "nope"})).unwrap(), json!(false));
    c.call("fs.mkdir", &json!({"path": "m/n"})).unwrap();
    c.call("fs.write", &json!({"path": "m/b", "data": ""})).unwrap();
    assert_eq!(c.call("fs.readdir", &json!({"path": "m"})).unwrap(), json!(["b", "n"]));
    c.call("fs.access", &json!({"path": "m/b", "write": true})).unwrap();
    assert_eq!(c.call("fs.access", &json!({"path": "m/zz"})).unwrap_err().code, "not_found");
    assert_eq!(c.call("fs.read", &json!({"path": "missing.txt"})).unwrap_err().code, "not_found");
    assert_eq!(c.call("fs.read", &json!({"path": "m"})).unwrap_err().code, "io");
}

#[test]
fn fs_write_is_atomic_and_keeps_mode() {
    use std::os::unix::fs::PermissionsExt;
    let t = tmp();
    let c = core(&t);
    let f = t.root.join("run.sh");
    fs::write(&f, "old").unwrap();
    fs::set_permissions(&f, fs::Permissions::from_mode(0o755)).unwrap();
    c.call("fs.write", &json!({"path": "run.sh", "data": b64("new")})).unwrap();
    assert_eq!(fs::read_to_string(&f).unwrap(), "new");
    assert_eq!(fs::metadata(&f).unwrap().permissions().mode() & 0o777, 0o755);
    let leftovers: Vec<_> = fs::read_dir(&t.root).unwrap().filter_map(|e| e.ok()).filter(|e| e.file_name().to_string_lossy().ends_with(".tmp")).collect();
    assert!(leftovers.is_empty());
}

#[test]
fn fs_concurrent_writes_never_collide() {
    let t = tmp();
    let c = core(&t);
    let handles: Vec<_> = (0..16)
        .map(|i| {
            let c = c.clone();
            std::thread::spawn(move || {
                for j in 0..8 {
                    let body = b64(&format!("worker-{i}-iter-{j}"));
                    c.call("fs.write", &json!({"path": "shared.txt", "data": body})).unwrap();
                }
            })
        })
        .collect();
    for h in handles {
        h.join().unwrap();
    }
    let final_body = fs::read_to_string(t.root.join("shared.txt")).unwrap();
    assert!(final_body.starts_with("worker-"));
}

#[test]
fn fs_enforces_root() {
    let t = tmp();
    fs::write(t.dir.join("secret.txt"), "s").unwrap();
    let c = core(&t);
    for (m, p) in [
        ("fs.read", json!({"path": "../secret.txt"})),
        ("fs.read", json!({"path": "/etc/passwd"})),
        ("fs.write", json!({"path": "../x.txt", "data": ""})),
        ("fs.mkdir", json!({"path": "/tmp/harness-should-not-exist"})),
        ("fs.stat", json!({"path": ".."})),
        ("fs.exists", json!({"path": "../secret.txt"})),
        ("fs.readdir", json!({"path": ".."})),
        ("fs.access", json!({"path": "~"})),
        ("fs.glob", json!({"pattern": "*", "cwd": ".."})),
        ("exec.start", json!({"execId": "x", "command": "true", "cwd": ".."})),
    ] {
        let e = c.call(m, &p).unwrap_err();
        assert_eq!(e.code, "outside_root", "{m} {p}");
    }
    assert!(!t.dir.join("x.txt").exists());
    // Approved by the user: allowOutside.
    let r = c.call("fs.read", &json!({"path": "../secret.txt", "allowOutside": true})).unwrap();
    assert_eq!(unb64(&r["data"]), "s");
}

#[test]
fn fs_symlink_escapes_count_as_outside() {
    let t = tmp();
    fs::create_dir(t.dir.join("outside")).unwrap();
    fs::write(t.dir.join("outside/f.txt"), "o").unwrap();
    symlink(t.dir.join("outside"), t.root.join("link")).unwrap();
    symlink(t.dir.join("outside/f.txt"), t.root.join("filelink")).unwrap();
    // Dangling link pointing outside: writing through it must not escape.
    symlink(t.dir.join("outside/new.txt"), t.root.join("dangling")).unwrap();
    // Link inside the project stays inside.
    fs::write(t.root.join("real.txt"), "r").unwrap();
    symlink(t.root.join("real.txt"), t.root.join("inlink")).unwrap();
    let c = core(&t);
    assert_eq!(c.call("fs.read", &json!({"path": "link/f.txt"})).unwrap_err().code, "outside_root");
    assert_eq!(c.call("fs.read", &json!({"path": "filelink"})).unwrap_err().code, "outside_root");
    assert_eq!(c.call("fs.write", &json!({"path": "link/g.txt", "data": ""})).unwrap_err().code, "outside_root");
    assert_eq!(c.call("fs.write", &json!({"path": "dangling", "data": b64("x")})).unwrap_err().code, "outside_root");
    assert!(!t.dir.join("outside/new.txt").exists());
    assert_eq!(c.call("fs.write", &json!({"path": "link/../../x", "data": ""})).unwrap_err().code, "outside_root");
    let r = c.call("fs.read", &json!({"path": "inlink"})).unwrap();
    assert_eq!(unb64(&r["data"]), "r");
    // Glob does not follow links out of the project.
    let g = c.call("fs.glob", &json!({"pattern": "*.txt", "cwd": "."})).unwrap();
    assert_eq!(g, json!(["real.txt"]));
}

#[test]
fn glob_is_gitignore_aware() {
    let t = tmp();
    let r = &t.root;
    fs::create_dir_all(r.join("src/deep")).unwrap();
    fs::create_dir_all(r.join("node_modules/pkg")).unwrap();
    fs::create_dir_all(r.join(".git")).unwrap();
    fs::create_dir_all(r.join("build")).unwrap();
    for f in ["src/a.ts", "src/deep/b.ts", "src/c.js", "node_modules/pkg/i.ts", ".git/x.ts", "build/out.ts", ".hidden.ts", "README.MD", "Main.TS"] {
        fs::write(r.join(f), "").unwrap();
    }
    fs::write(r.join(".gitignore"), "build/\n").unwrap();
    let c = core(&t);
    let ignore = json!(["**/node_modules/**", "**/.git/**"]);
    let g = c.call("fs.glob", &json!({"pattern": "*.ts", "cwd": ".", "ignore": ignore, "limit": 100})).unwrap();
    // smart case: lowercase pattern matches Main.TS too
    assert_eq!(g, json!([".hidden.ts", "Main.TS", "src/a.ts", "src/deep/b.ts"]));
    let g = c.call("fs.glob", &json!({"pattern": "*.TS", "cwd": ".", "ignore": ignore, "limit": 100})).unwrap();
    assert_eq!(g, json!(["Main.TS"]));
    let g = c.call("fs.glob", &json!({"pattern": "src/*.ts", "cwd": ".", "ignore": ignore, "limit": 100})).unwrap();
    assert_eq!(g, json!(["src/a.ts"]));
    let g = c.call("fs.glob", &json!({"pattern": "./src/**/*.ts", "cwd": ".", "ignore": ignore, "limit": 100})).unwrap();
    assert_eq!(g, json!(["src/a.ts", "src/deep/b.ts"]));
    let g = c.call("fs.glob", &json!({"pattern": "*.ts", "cwd": "src", "ignore": ignore, "limit": 1})).unwrap();
    assert_eq!(g.as_array().unwrap().len(), 1);
    // Without the ignore list node_modules shows up (not gitignored here), .git never does.
    let g = c.call("fs.glob", &json!({"pattern": "i.ts", "cwd": "."})).unwrap();
    assert_eq!(g, json!(["node_modules/pkg/i.ts"]));
    let g = c.call("fs.glob", &json!({"pattern": "x.ts", "cwd": "."})).unwrap();
    assert_eq!(g, json!([]));
}

// ---------------------------------------------------------------- exec

fn data_for(sink: &Sink, id: &str) -> String {
    let mut s = String::new();
    for l in sink.lines() {
        if l["event"] == "exec.data" && l["params"]["execId"] == id {
            s.push_str(&unb64(&l["params"]["data"]));
        }
    }
    s
}

#[test]
fn exec_streams_merged_output() {
    let t = tmp();
    let (c, sink) = core_with(&t, json!({}));
    fs::create_dir(t.root.join("sub")).unwrap();
    let r = c
        .call("exec.start", &json!({"execId": "e1", "command": "echo out; echo err >&2; pwd; exit 3", "cwd": "sub"}))
        .unwrap();
    assert_eq!(r["exitCode"], 3);
    assert_eq!(r["timedOut"], false);
    assert!(r.get("signal").is_none());
    let out = data_for(&sink, "e1");
    assert!(out.contains("out\n") && out.contains("err\n"), "{out}");
    assert!(out.contains(&format!("{}\n", t.root.join("sub").display())), "{out}");
    let r = c.call("exec.start", &json!({"execId": "e2", "command": "printf '\\x00\\xff'"})).unwrap();
    assert_eq!(r["exitCode"], 0);
    let raw: Vec<u8> = sink
        .lines()
        .iter()
        .filter(|l| l["params"]["execId"] == "e2")
        .flat_map(|l| B64.decode(l["params"]["data"].as_str().unwrap()).unwrap())
        .collect();
    assert_eq!(raw, vec![0u8, 0xff]);
}

#[test]
fn exec_timeout_kills_the_group() {
    let t = tmp();
    let c = core(&t);
    let start = Instant::now();
    let r = c.call("exec.start", &json!({"execId": "t", "command": "sleep 30 & sleep 30; echo never", "timeoutMs": 300})).unwrap();
    assert_eq!(r["timedOut"], true);
    assert_eq!(r["exitCode"], Value::Null);
    assert_eq!(r["signal"], 15);
    assert!(start.elapsed() < Duration::from_secs(5), "{:?}", start.elapsed());
}

#[test]
fn exec_kill_terms_then_kills() {
    let t = tmp();
    let c = core(&t);
    let c2 = c.clone();
    let h = thread::spawn(move || c2.call("exec.start", &json!({"execId": "k", "command": "trap '' TERM; while true; do sleep 0.05; done"})).unwrap());
    thread::sleep(Duration::from_millis(300));
    let start = Instant::now();
    assert_eq!(c.call("exec.kill", &json!({"execId": "k"})).unwrap(), json!({"ok": true}));
    let r = h.join().unwrap();
    assert_eq!(r["killed"], true);
    assert_eq!(r["signal"], 9, "{r}");
    let el = start.elapsed();
    assert!(el >= Duration::from_millis(1500) && el < Duration::from_secs(6), "{el:?}");
    assert_eq!(c.call("exec.kill", &json!({"execId": "k"})).unwrap(), json!({"ok": false}));
}

#[test]
fn exec_returns_when_background_children_hold_the_pipe() {
    let t = tmp();
    let c = core(&t);
    let start = Instant::now();
    let r = c.call("exec.start", &json!({"execId": "bg", "command": "sleep 5 & echo started"})).unwrap();
    assert_eq!(r["exitCode"], 0);
    assert!(start.elapsed() < Duration::from_secs(2));
}

#[test]
fn exec_env_is_scrubbed() {
    // Variables set on this test process are inherited by the core (same process here).
    std::env::set_var("HARNESS_TEST_API_KEY", "k1");
    std::env::set_var("HARNESS_TEST_GITHUB_TOKEN", "k2");
    std::env::set_var("HARNESS_TEST_DB_PASSWORD", "k3");
    std::env::set_var("HARNESS_TEST_ALLOWED_TOKEN", "k4");
    std::env::set_var("HARNESS_TEST_PLAIN", "plain");
    let t = tmp();
    let (c, sink) = core_with(&t, json!({"envAllow": ["HARNESS_TEST_ALLOWED_TOKEN"]}));
    let cmd = "echo \"[$HARNESS_TEST_API_KEY][$HARNESS_TEST_GITHUB_TOKEN][$HARNESS_TEST_DB_PASSWORD][$HARNESS_TEST_ALLOWED_TOKEN][$HARNESS_TEST_PLAIN][$EXTRA][$HARNESS_TEST_UNSET]\"";
    c.call("exec.start", &json!({"execId": "env", "command": cmd, "env": {"EXTRA": "x", "MY_SECRET": "explicit", "HARNESS_TEST_PLAIN": null}})).unwrap();
    assert_eq!(data_for(&sink, "env").trim(), "[][][][k4][][x][]");
    let (c, sink) = core_with(&t, json!({"scrubEnv": false}));
    c.call("exec.start", &json!({"execId": "env2", "command": cmd})).unwrap();
    assert_eq!(data_for(&sink, "env2").trim(), "[k1][k2][k3][k4][plain][][]");
    // Explicitly passed variables are applied after scrubbing.
    let (c, sink) = core_with(&t, json!({}));
    c.call("exec.start", &json!({"execId": "env3", "command": "echo $MY_SECRET", "env": {"MY_SECRET": "explicit"}})).unwrap();
    assert_eq!(data_for(&sink, "env3").trim(), "explicit");
}

#[test]
fn exec_errors() {
    let t = tmp();
    let c = core(&t);
    assert_eq!(c.call("exec.start", &json!({"execId": "x", "command": "true", "cwd": "missing"})).unwrap_err().code, "not_found");
    let r = c.call("exec.start", &json!({"execId": "x", "command": "true", "cwd": "/tmp", "allowOutside": true})).unwrap();
    assert_eq!(r["exitCode"], 0);
    assert_eq!(c.call("nope", &json!({})).unwrap_err().code, "unknown_method");
}
