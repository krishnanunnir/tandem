//! Harness host core: permission-policy evaluation, project path enforcement, sandboxed
//! fs/exec, rule persistence and an audit log, served as NDJSON over stdio.
//!
//! - startup line: `{"ready":true,"version":"…"}`
//! - request `{"id":N,"method":"…","params":{…}}` → `{"id":N,"result":…}` or
//!   `{"id":N,"error":{"code":"…","message":"…"}}`
//! - notification `{"event":"exec.data","params":{"execId":"…","data":"<base64>"}}`
//!
//! `fs.*` and `exec.start` run on their own threads, so a long command never blocks other
//! requests; responses may therefore arrive out of order. The Node client lives in
//! `packages/sidecar/src/hostcore.ts`.

pub mod audit;
pub mod error;
pub mod exec;
pub mod fsops;
pub mod out;
pub mod paths;
pub mod policy;
pub mod project;
pub mod server;
