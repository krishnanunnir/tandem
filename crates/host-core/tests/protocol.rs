//! End-to-end over stdio against the real binary.
#![cfg(unix)]

mod common;

use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use common::*;
use serde_json::{json, Value};

#[test]
fn ready_line_concurrency_and_shutdown() {
    let t = tmp();
    let mut child = Command::new(env!("CARGO_BIN_EXE_host-core"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let stdout = BufReader::new(child.stdout.take().unwrap());
    let (tx, rx) = mpsc::channel::<Value>();
    thread::spawn(move || {
        for line in stdout.lines() {
            let Ok(line) = line else { break };
            tx.send(serde_json::from_str(&line).expect("every stdout line is JSON")).unwrap();
        }
    });
    let next = || rx.recv_timeout(Duration::from_secs(10)).unwrap();
    let ready = next();
    assert_eq!(ready["ready"], true);
    assert_eq!(ready["version"], env!("CARGO_PKG_VERSION"));

    let mut send = |v: Value| {
        stdin.write_all((v.to_string() + "\n").as_bytes()).unwrap();
        stdin.flush().unwrap();
    };
    send(json!({"id": 1, "method": "ping"}));
    assert_eq!(next(), json!({"id": 1, "result": {"ok": true}}));
    send(json!({"id": 2, "method": "policy.evaluate", "params": {"tool": "read", "input": {}, "mode": "ask"}}));
    assert_eq!(next()["error"]["code"], "not_initialized");
    send(json!({"id": 3, "method": "init", "params": {"root": t.root, "rulesFile": t.rules, "policyFile": t.policy}}));
    assert_eq!(next(), json!({"id": 3, "result": {"root": t.root}}));

    // A long exec must not block other requests.
    send(json!({"id": 4, "method": "exec.start", "params": {"execId": "a", "command": "echo hi; sleep 1; echo bye"}}));
    let started = Instant::now();
    send(json!({"id": 5, "method": "ping"}));
    let mut got_ping = false;
    let mut data = String::new();
    loop {
        let m = next();
        if m["id"] == 5 {
            got_ping = true;
            assert!(started.elapsed() < Duration::from_millis(500));
        } else if m["event"] == "exec.data" {
            use base64::Engine;
            let b = base64::engine::general_purpose::STANDARD.decode(m["params"]["data"].as_str().unwrap()).unwrap();
            data.push_str(&String::from_utf8(b).unwrap());
        } else if m["id"] == 4 {
            assert_eq!(m["result"]["exitCode"], 0);
            break;
        }
    }
    assert!(got_ping);
    assert_eq!(data, "hi\nbye\n");

    send(json!({"id": 6, "method": "bogus"}));
    assert_eq!(next()["error"]["code"], "unknown_method");
    send(json!("not an object"));
    assert_eq!(next()["error"]["code"], "invalid_params");

    send(json!({"id": 7, "method": "shutdown"}));
    assert_eq!(next(), json!({"id": 7, "result": {"ok": true}}));
    let st = child.wait().unwrap();
    assert!(st.success());
}
