//! Append-only audit log: one JSON line per event in `<auditDir>/<YYYY-MM-DD>.jsonl` (UTC).

use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Civil date (UTC) for a unix timestamp in milliseconds, as YYYY-MM-DD.
pub fn utc_date(ms: u64) -> String {
    // Howard Hinnant's days-to-civil algorithm.
    let z = (ms / 86_400_000) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}")
}

pub struct Audit {
    dir: PathBuf,
    file: Mutex<Option<(u64, File)>>,
}

/// Cap long strings (commands) so a log line stays small.
pub fn clip(s: &str, n: usize) -> String {
    if s.len() <= n {
        return s.to_string();
    }
    let mut end = n;
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}… [{} more bytes]", &s[..end], s.len() - end)
}

impl Audit {
    pub fn new(dir: PathBuf) -> Audit {
        Audit { dir, file: Mutex::new(None) }
    }

    pub fn log(&self, method: &str, summary: Value) {
        let ts = now_ms();
        let mut line = json!({ "ts": ts, "method": method, "summary": summary }).to_string();
        line.push('\n');
        let day = ts / 86_400_000;
        let mut guard = self.file.lock().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref().map(|(d, _)| *d != day).unwrap_or(true) {
            let date = utc_date(ts);
            let _ = fs::create_dir_all(&self.dir);
            let path = self.dir.join(format!("{date}.jsonl"));
            let mut opts = OpenOptions::new();
            opts.create(true).append(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            match opts.open(&path) {
                Ok(f) => *guard = Some((day, f)),
                Err(e) => {
                    eprintln!("host-core: audit log {}: {e}", path.display());
                    *guard = None;
                    return;
                }
            }
        }
        if let Some((_, f)) = guard.as_mut() {
            if let Err(e) = f.write_all(line.as_bytes()) {
                eprintln!("host-core: audit write failed: {e}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates() {
        assert_eq!(utc_date(0), "1970-01-01");
        assert_eq!(utc_date(951_782_400_000), "2000-02-29");
        assert_eq!(utc_date(1_798_675_200_000), "2026-12-31");
        assert_eq!(utc_date(1_798_761_599_999), "2026-12-31");
    }

    #[test]
    fn clipping() {
        assert_eq!(clip("abc", 5), "abc");
        assert!(clip("ééééé", 3).starts_with("é…"));
    }
}
