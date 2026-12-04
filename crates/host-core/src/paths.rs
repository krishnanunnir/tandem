//! Path resolution.
//!
//! Two resolvers live here:
//! - [`real_resolve`] reproduces `realResolve` from `packages/sidecar/src/guard.ts` exactly (policy parity).
//! - [`resolve_strict`] is what the fs/exec operations use: the same algorithm, but a dangling symlink
//!   is followed to its target instead of being treated as a plain missing name, so a write through a
//!   dangling link cannot land outside the project.
//!
//! Every fs/exec operation works on the resolved path, never on the raw input.

use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

pub fn home_dir() -> PathBuf {
    #[cfg(windows)]
    let v = std::env::var_os("USERPROFILE");
    #[cfg(not(windows))]
    let v = std::env::var_os("HOME");
    v.map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/"))
}

/// Lexical normalization like Node's `path.normalize` on an absolute path (`.` dropped, `..` popped).
pub fn normalize(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::Prefix(_) | Component::RootDir => out.push(c.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                // Never pop past the root.
                if out.parent().is_some() {
                    out.pop();
                }
            }
            Component::Normal(n) => out.push(n),
        }
    }
    if out.as_os_str().is_empty() {
        out.push(".");
    }
    out
}

/// `~` expansion (only `~` alone or `~/…`, as in a shell: `~notes.txt` is a file) followed by `path.resolve(cwd, p)`.
pub fn resolve_lexical(cwd: &Path, p: &str) -> PathBuf {
    let home_rest = p.strip_prefix('~').filter(|r| r.is_empty() || r.starts_with(['/', '\\']));
    let expanded: PathBuf = if let Some(rest) = home_rest {
        // path.join(home, rest): rest's leading separators do not make it absolute.
        let rest = rest.trim_start_matches(['/', '\\']);
        if rest.is_empty() {
            home_dir()
        } else {
            home_dir().join(rest)
        }
    } else {
        PathBuf::from(p)
    };
    if expanded.is_absolute() {
        normalize(&expanded)
    } else {
        normalize(&cwd.join(expanded))
    }
}

fn join_rest(mut base: PathBuf, rest: &[OsString]) -> PathBuf {
    for r in rest.iter().rev() {
        base.push(r);
    }
    base
}

/// Exact port of guard.ts `realResolve`: resolve symlinks of the nearest existing ancestor.
pub fn real_resolve(cwd: &Path, p: &str) -> PathBuf {
    let abs = resolve_lexical(cwd, p);
    // Fast path: 1 syscall when the target already exists (the common case).
    if let Ok(real) = canonical(&abs) {
        return real;
    }
    let mut probe = abs.clone();
    let mut rest: Vec<OsString> = Vec::new();
    while !probe.exists() {
        let Some(parent) = probe.parent() else { break };
        let Some(name) = probe.file_name() else { break };
        rest.push(name.to_os_string());
        probe = parent.to_path_buf();
    }
    match canonical(&probe) {
        Ok(real) => join_rest(real, &rest),
        Err(_) => abs,
    }
}

/// Like [`real_resolve`] but dangling symlinks are followed (up to 40 hops).
pub fn resolve_strict(cwd: &Path, p: &str) -> io::Result<PathBuf> {
    let mut abs = resolve_lexical(cwd, p);
    for _ in 0..40 {
        let mut probe = abs.clone();
        let mut rest: Vec<OsString> = Vec::new();
        let mut relinked: Option<PathBuf> = None;
        while !probe.exists() {
            if let Ok(md) = fs::symlink_metadata(&probe) {
                if md.file_type().is_symlink() {
                    let target = fs::read_link(&probe)?;
                    let parent = probe.parent().unwrap_or(Path::new("/"));
                    let base = canonical(parent).unwrap_or_else(|_| parent.to_path_buf());
                    relinked = Some(join_rest(normalize(&base.join(target)), &rest));
                    break;
                }
            }
            let Some(parent) = probe.parent() else { break };
            let Some(name) = probe.file_name() else { break };
            rest.push(name.to_os_string());
            probe = parent.to_path_buf();
        }
        if let Some(next) = relinked {
            abs = next;
            continue;
        }
        return Ok(match canonical(&probe) {
            Ok(real) => join_rest(real, &rest),
            Err(_) => abs,
        });
    }
    Err(io::Error::other("too many levels of symbolic links"))
}

/// Exact port of guard.ts `isInside` (`path.relative` based), including its quirk that a
/// top-level entry whose name starts with ".." counts as outside.
pub fn is_inside_parity(root: &Path, abs: &Path) -> bool {
    match abs.strip_prefix(root) {
        Ok(rel) => {
            let s = rel.to_string_lossy();
            s.is_empty() || !s.starts_with("..")
        }
        Err(_) => false,
    }
}

/// Component-wise containment used by the fs/exec enforcement.
pub fn is_inside(root: &Path, abs: &Path) -> bool {
    abs.starts_with(root)
}

pub fn display(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

/// `fs::canonicalize`, minus Windows' verbatim prefix: `\\?\C:\x` becomes `C:\x` and
/// `\\?\UNC\server\share` becomes `\\server\share`, so paths match what Node and users see.
/// (canonicalize also expands 8.3 short names; the Node side uses the native realpath to match.)
pub fn canonical(p: &Path) -> std::io::Result<PathBuf> {
    let c = fs::canonicalize(p)?;
    #[cfg(windows)]
    {
        let s = c.to_string_lossy();
        if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
            return Ok(PathBuf::from(format!(r"\\{rest}")));
        }
        if let Some(rest) = s.strip_prefix(r"\\?\") {
            if rest.as_bytes().get(1) == Some(&b':') {
                return Ok(PathBuf::from(rest));
            }
        }
    }
    Ok(c)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lexical() {
        let cwd = Path::new("/a/b");
        assert_eq!(resolve_lexical(cwd, "c/../d"), PathBuf::from("/a/b/d"));
        assert_eq!(resolve_lexical(cwd, "../../../x"), PathBuf::from("/x"));
        assert_eq!(resolve_lexical(cwd, "/etc/./passwd"), PathBuf::from("/etc/passwd"));
        assert_eq!(resolve_lexical(cwd, "~"), home_dir());
        assert_eq!(resolve_lexical(cwd, "~/x"), home_dir().join("x"));
        assert_eq!(resolve_lexical(cwd, "~x"), PathBuf::from("/a/b/~x"));
    }

    #[test]
    fn parity_inside() {
        let root = Path::new("/r/p");
        assert!(is_inside_parity(root, Path::new("/r/p")));
        assert!(is_inside_parity(root, Path::new("/r/p/a/b")));
        assert!(!is_inside_parity(root, Path::new("/r/pq")));
        assert!(!is_inside_parity(root, Path::new("/r")));
        assert!(!is_inside_parity(root, Path::new("/r/p/..x")));
        assert!(is_inside(root, Path::new("/r/p/..x")));
    }
}
