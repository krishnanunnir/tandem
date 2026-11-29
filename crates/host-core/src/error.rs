use std::fmt;
use std::io;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CoreError {
    pub code: &'static str,
    pub message: String,
}

pub type R<T> = Result<T, CoreError>;

impl CoreError {
    pub fn new(code: &'static str, message: impl Into<String>) -> CoreError {
        CoreError { code, message: message.into() }
    }
    pub fn invalid(message: impl Into<String>) -> CoreError {
        CoreError::new("invalid_params", message)
    }
}

impl fmt::Display for CoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl From<io::Error> for CoreError {
    fn from(e: io::Error) -> CoreError {
        let code = if e.kind() == io::ErrorKind::NotFound { "not_found" } else { "io" };
        CoreError::new(code, e.to_string())
    }
}

/// Attach the path to an io error message.
pub fn io_at(e: io::Error, path: &std::path::Path) -> CoreError {
    let mut c = CoreError::from(e);
    c.message = format!("{}: {}", c.message, path.display());
    c
}
