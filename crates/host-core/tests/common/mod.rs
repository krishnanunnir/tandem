#![allow(dead_code)]

use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use host_core::out::Out;
use host_core::server::Core;
use serde_json::{json, Value};

static N: AtomicUsize = AtomicUsize::new(0);

pub struct Tmp {
    pub dir: PathBuf,
    pub root: PathBuf,
    pub rules: PathBuf,
    pub policy: PathBuf,
}

impl Drop for Tmp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// Same layout as guard.test.ts: `<tmp>/proj` is the project, `<tmp>/rules.json` the rules file.
pub fn tmp() -> Tmp {
    let n = N.fetch_add(1, Ordering::SeqCst);
    let dir = std::env::temp_dir().join(format!("harness-core-{}-{}-{}", std::process::id(), n, host_core::audit::now_ms()));
    fs::create_dir_all(dir.join("proj")).unwrap();
    let dir = host_core::paths::canonical(&dir).unwrap();
    Tmp { root: dir.join("proj"), rules: dir.join("rules.json"), policy: dir.join("policy.json"), dir }
}

#[derive(Clone, Default)]
pub struct Sink(pub Arc<Mutex<Vec<u8>>>);

impl Write for Sink {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Sink {
    pub fn lines(&self) -> Vec<Value> {
        let buf = self.0.lock().unwrap();
        String::from_utf8_lossy(&buf).lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
    }
}

pub fn core_with(t: &Tmp, extra: Value) -> (Arc<Core>, Sink) {
    let sink = Sink::default();
    let core = Core::new(Arc::new(Out::new(Box::new(sink.clone()))));
    let mut p = json!({ "root": t.root.to_str().unwrap(), "rulesFile": t.rules.to_str().unwrap(), "policyFile": t.policy.to_str().unwrap() });
    if let (Some(o), Some(e)) = (p.as_object_mut(), extra.as_object()) {
        for (k, v) in e {
            o.insert(k.clone(), v.clone());
        }
    }
    core.call("init", &p).unwrap();
    (core, sink)
}

pub fn core(t: &Tmp) -> Arc<Core> {
    core_with(t, json!({})).0
}

pub fn eval(core: &Core, tool: &str, input: Value, mode: &str) -> Value {
    core.call("policy.evaluate", &json!({ "tool": tool, "input": input, "mode": mode })).unwrap()
}

pub fn action(core: &Core, tool: &str, input: Value, mode: &str) -> String {
    eval(core, tool, input, mode)["action"].as_str().unwrap().to_string()
}
