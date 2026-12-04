//! Serialized NDJSON output: every line is written with a single `write_all` under one lock.

use std::io::Write;
use std::sync::Mutex;

use serde_json::{json, Value};

pub struct Out {
    w: Mutex<Box<dyn Write + Send>>,
    on_close: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

impl Out {
    pub fn new(w: Box<dyn Write + Send>) -> Out {
        Out { w: Mutex::new(w), on_close: Mutex::new(None) }
    }

    pub fn set_on_close<F: Fn() + Send + Sync + 'static>(&self, f: F) {
        *self.on_close.lock().unwrap_or_else(|e| e.into_inner()) = Some(Box::new(f));
    }

    pub fn line(&self, v: &Value) {
        let mut s = v.to_string();
        s.push('\n');
        let mut w = self.w.lock().unwrap_or_else(|e| e.into_inner());
        if w.write_all(s.as_bytes()).and_then(|_| w.flush()).is_err() {
            // The sidecar is gone: clean up running child groups before exiting.
            drop(w);
            if let Some(f) = self.on_close.lock().unwrap_or_else(|e| e.into_inner()).take() {
                f();
            }
            std::process::exit(0);
        }
    }

    pub fn event(&self, name: &str, params: Value) {
        self.line(&json!({ "event": name, "params": params }));
    }
}
