use std::io::{self, BufRead};
use std::sync::Arc;

use host_core::out::Out;
use host_core::server::{Core, VERSION};
use serde_json::json;

fn main() {
    let out = Arc::new(Out::new(Box::new(io::stdout())));
    let core = Core::new(out.clone());
    out.line(&json!({ "ready": true, "version": VERSION }));

    let stdin = io::stdin();
    let mut lock = stdin.lock();
    let mut buf = String::new();
    loop {
        buf.clear();
        match lock.read_line(&mut buf) {
            Ok(0) => break,
            Ok(_) => {
                if !core.handle_line(&buf) {
                    std::process::exit(0);
                }
            }
            Err(e) => {
                eprintln!("host-core: stdin: {e}");
                break;
            }
        }
    }
    // stdin closed: the sidecar is gone, take running commands down with us.
    core.execs.kill_all();
}
