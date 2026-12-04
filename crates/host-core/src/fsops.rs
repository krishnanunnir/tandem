//! File-system operations, all on paths already resolved and checked by `Project::resolve`.

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::UNIX_EPOCH;

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use globset::{Glob, GlobBuilder, GlobSet, GlobSetBuilder};
use serde_json::{json, Value};

use crate::error::{io_at, CoreError, R};

pub fn read(path: &Path, max_bytes: Option<u64>) -> R<Value> {
    let mut f = fs::File::open(path).map_err(|e| io_at(e, path))?;
    let md = f.metadata().map_err(|e| io_at(e, path))?;
    if md.is_dir() {
        return Err(CoreError::new("io", format!("is a directory: {}", path.display())));
    }
    let size = md.len();
    let cap = max_bytes.map_or(size, |m| size.min(m)).min(16 * 1024 * 1024) as usize;
    let mut buf = Vec::with_capacity(cap);
    let truncated = match max_bytes {
        Some(max) => {
            (&mut f).take(max).read_to_end(&mut buf).map_err(|e| io_at(e, path))?;
            // A file may report size 0 (e.g. /proc) and still have content: probe one more byte.
            let mut one = [0u8; 1];
            buf.len() as u64 >= max && f.read(&mut one).map(|n| n > 0).unwrap_or(false)
        }
        None => {
            f.read_to_end(&mut buf).map_err(|e| io_at(e, path))?;
            false
        }
    };
    let size = size.max(buf.len() as u64);
    Ok(json!({ "data": B64.encode(&buf), "size": size, "truncated": truncated }))
}

/// Atomic write: temp file in the target directory, then rename. Keeps an existing file's mode.
pub fn write(path: &Path, data: &[u8]) -> R<Value> {
    let dir = path.parent().ok_or_else(|| CoreError::invalid("cannot write to the filesystem root"))?;
    fs::create_dir_all(dir).map_err(|e| io_at(e, dir))?;
    if path.is_dir() {
        return Err(CoreError::new("io", format!("is a directory: {}", path.display())));
    }
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = dir.join(format!(".{name}.{}.{}.{seq}.tmp", std::process::id(), crate::audit::now_ms() % 1_000_000));
    let existing_perm = fs::metadata(path).ok().map(|m| m.permissions());
    let res = (|| -> io::Result<()> {
        let mut f = fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        f.write_all(data)?;
        if let Some(p) = existing_perm {
            f.set_permissions(p)?;
        }
        drop(f);
        fs::rename(&tmp, path)
    })();
    if let Err(e) = res {
        let _ = fs::remove_file(&tmp);
        return Err(io_at(e, path));
    }
    Ok(json!({ "ok": true, "size": data.len() }))
}

pub fn mkdir(path: &Path) -> R<Value> {
    fs::create_dir_all(path).map_err(|e| io_at(e, path))?;
    Ok(json!({ "ok": true }))
}

pub fn access(path: &Path, write: bool) -> R<Value> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let c = std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(|_| CoreError::invalid("path contains NUL"))?;
        let mode = if write { libc::R_OK | libc::W_OK } else { libc::R_OK };
        // SAFETY: c is a valid NUL-terminated string.
        if unsafe { libc::access(c.as_ptr(), mode) } != 0 {
            return Err(io_at(io::Error::last_os_error(), path));
        }
    }
    #[cfg(not(unix))]
    {
        let md = fs::metadata(path).map_err(|e| io_at(e, path))?;
        if write && md.permissions().readonly() {
            return Err(CoreError::new("io", format!("permission denied: {}", path.display())));
        }
    }
    Ok(json!({ "ok": true }))
}

pub fn stat(path: &Path) -> R<Value> {
    let md = fs::metadata(path).map_err(|e| io_at(e, path))?;
    let mtime = md
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0);
    Ok(json!({ "isDir": md.is_dir(), "isFile": md.is_file(), "size": md.len(), "mtimeMs": mtime.floor() }))
}

pub fn exists(path: &Path) -> Value {
    json!(path.exists())
}

pub fn readdir(path: &Path) -> R<Value> {
    let mut names: Vec<String> = fs::read_dir(path)
        .map_err(|e| io_at(e, path))?
        .filter_map(|e| e.ok())
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    Ok(json!(names))
}

fn glob(pattern: &str, case_insensitive: bool) -> R<globset::GlobMatcher> {
    Ok(GlobBuilder::new(pattern)
        .literal_separator(true)
        .case_insensitive(case_insensitive)
        .build()
        .map_err(|e| CoreError::invalid(format!("bad glob {pattern:?}: {e}")))?
        .compile_matcher())
}

fn rel_string(p: &Path) -> String {
    let s = p.to_string_lossy();
    if std::path::MAIN_SEPARATOR == '\\' {
        s.replace('\\', "/")
    } else {
        s.into_owned()
    }
}

/// fd-like glob: gitignore-aware walk, hidden files included, `.git` skipped. A pattern without `/`
/// matches the file name; a relative pattern with `/` is anchored at `cwd`; an absolute pattern
/// matches the absolute path. All-lowercase patterns match case-insensitively (smart case).
/// Results are `/`-separated paths relative to `cwd`.
pub fn glob_walk(cwd: &Path, pattern: &str, ignore: &[String], limit: usize) -> R<Value> {
    let mut pat = pattern;
    while let Some(p) = pat.strip_prefix("./") {
        pat = p;
    }
    let ci = pat == pat.to_lowercase();
    let is_path = pat.contains('/');
    let absolute = Path::new(pat).is_absolute();
    let matcher = glob(pat, ci)?;

    let mut ign = GlobSetBuilder::new();
    let mut prune = GlobSetBuilder::new();
    for i in ignore {
        let g = Glob::new(i).map_err(|e| CoreError::invalid(format!("bad ignore glob {i:?}: {e}")))?;
        ign.add(g);
        if let Some(dir) = i.strip_suffix("/**") {
            prune.add(Glob::new(dir).map_err(|e| CoreError::invalid(e.to_string()))?);
        }
    }
    let ign: GlobSet = ign.build().map_err(|e| CoreError::invalid(e.to_string()))?;
    let prune: GlobSet = prune.build().map_err(|e| CoreError::invalid(e.to_string()))?;

    let base: PathBuf = cwd.to_path_buf();
    let base_for_filter = base.clone();
    let prune_for_filter = prune.clone();
    let walker = ignore::WalkBuilder::new(&base)
        .hidden(false)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(true)
        .require_git(false)
        .parents(true)
        .follow_links(false)
        .sort_by_file_name(|a, b| a.cmp(b))
        .filter_entry(move |e| {
            if e.depth() == 0 {
                return true;
            }
            if e.file_name() == ".git" {
                return false;
            }
            if e.file_type().map(|t| t.is_dir()).unwrap_or(false) && !prune_for_filter.is_empty() {
                if let Ok(rel) = e.path().strip_prefix(&base_for_filter) {
                    if prune_for_filter.is_match(rel_string(rel)) {
                        return false;
                    }
                }
            }
            true
        })
        .build();

    let mut out = Vec::new();
    if limit == 0 {
        return Ok(json!(out));
    }
    for entry in walker {
        let Ok(entry) = entry else { continue };
        if entry.depth() == 0 {
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(&base) else { continue };
        let rel = rel_string(rel);
        if ign.is_match(&rel) {
            continue;
        }
        let hit = if absolute {
            matcher.is_match(entry.path())
        } else if is_path {
            matcher.is_match(&rel)
        } else {
            matcher.is_match(entry.file_name())
        };
        if hit {
            out.push(rel);
            if out.len() >= limit {
                break;
            }
        }
    }
    Ok(json!(out))
}
