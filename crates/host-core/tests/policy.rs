//! Port of packages/sidecar/test/guard.test.ts (policy parity) plus the override table.

mod common;

use std::fs;

use common::*;
use host_core::policy::PLAN_REFUSAL;
use serde_json::{json, Value};

#[test]
fn read_only_tools_run_inside_the_project_ask_outside() {
    let t = tmp();
    let c = core(&t);
    assert_eq!(action(&c, "read", json!({"path": "src/a.ts"}), "ask"), "allow");
    assert_eq!(action(&c, "grep", json!({"pattern": "x"}), "ask"), "allow");
    let out = eval(&c, "read", json!({"path": "../secret.txt"}), "ask");
    assert_eq!(out["action"], "ask");
    assert!(out["reason"].as_str().unwrap().contains("outside the project"));
    assert_eq!(out["reason"], format!("Reads outside the project: {}", t.dir.join("secret.txt").display()));
    assert_eq!(out["rule"]["key"], format!("dir:{}", t.dir.display()));
    assert_eq!(out["rule"]["label"], format!("reads in {}", t.dir.display()));
    assert_eq!(action(&c, "read", json!({"path": "/etc/passwd"}), "ask"), "ask");
    assert_eq!(action(&c, "ls", json!({"path": "~"}), "ask"), "ask");
}

#[cfg(unix)]
#[test]
fn symlinks_that_escape_the_project_are_treated_as_outside() {
    let t = tmp();
    std::os::unix::fs::symlink(&t.dir, t.root.join("escape")).unwrap();
    let c = core(&t);
    assert_eq!(action(&c, "read", json!({"path": "escape/rules.json"}), "ask"), "ask");
    use host_core::paths::{is_inside_parity, real_resolve};
    assert!(!is_inside_parity(&t.root, &real_resolve(&t.root, "escape/x")));
}

#[test]
fn edits_ask_in_ask_mode_and_run_in_accept_edits_except_sensitive_files() {
    let t = tmp();
    let c = core(&t);
    let v = eval(&c, "edit", json!({"path": "a.ts"}), "ask");
    assert_eq!(v, json!({"action": "ask", "reason": "Edits a file", "rule": {"key": "tool:edits", "label": "all file edits"}}));
    assert_eq!(action(&c, "edit", json!({"path": "a.ts"}), "acceptEdits"), "allow");
    let env = eval(&c, "write", json!({"path": ".env.local"}), "acceptEdits");
    assert_eq!(env, json!({"action": "ask", "reason": "Writes a sensitive file: .env.local", "warning": "sensitive file"}));
    assert_eq!(action(&c, "write", json!({"path": ".git/config"}), "acceptEdits"), "ask");
    let out = eval(&c, "write", json!({"path": "../other/a.ts"}), "acceptEdits");
    assert_eq!(out["action"], "ask");
    assert_eq!(out["warning"], "outside the project");
    assert!(out.get("rule").is_none());
    assert_eq!(action(&c, "bash", json!({"command": "ls"}), "acceptEdits"), "ask");
}

#[test]
fn delegation_tools_never_ask_like_guard_ts() {
    let t = tmp();
    let c = core(&t);
    for tool in ["Agent", "SendMessage", "TaskStop", "list_sessions", "stop_session", "start_session"] {
        for mode in ["ask", "plan", "acceptEdits"] {
            assert_eq!(action(&c, tool, json!({"prompt": "x"}), mode), "allow", "{tool} in {mode}");
        }
    }
}

#[test]
fn plan_mode_refuses_anything_that_changes_state() {
    let t = tmp();
    let c = core(&t);
    assert_eq!(action(&c, "read", json!({"path": "a"}), "plan"), "allow");
    let v = eval(&c, "edit", json!({"path": "a"}), "plan");
    assert_eq!(v, json!({"action": "deny", "reason": PLAN_REFUSAL}));
    assert_eq!(action(&c, "bash", json!({"command": "ls"}), "plan"), "deny");
    assert_eq!(action(&c, "mcp_thing", json!({}), "plan"), "deny");
}

#[test]
fn plan_refusal_text_is_identical_to_guard_ts() {
    let src = fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../../packages/sidecar/src/guard.ts"));
    let Ok(src) = src else { return };
    let start = src.find("export const PLAN_REFUSAL =").unwrap();
    let body = &src[start..src[start..].find(';').unwrap() + start];
    let joined: String = body.split('"').enumerate().filter(|(i, _)| i % 2 == 1).map(|(_, s)| s).collect();
    assert_eq!(joined, PLAN_REFUSAL);
}

#[test]
fn bypass_allows_everything() {
    let t = tmp();
    let c = core(&t);
    assert_eq!(eval(&c, "bash", json!({"command": "rm -rf /"}), "bypass"), json!({"action": "allow", "reason": "bypass mode"}));
    assert_eq!(action(&c, "write", json!({"path": "/etc/hosts"}), "bypass"), "allow");
}

#[test]
fn approval_flow_remember_for_project_persisted() {
    let t = tmp();
    let c = core(&t);
    let v = eval(&c, "bash", json!({"command": "npm test"}), "ask");
    assert_eq!(v["rule"]["key"], "bash:npm test");
    assert_eq!(v["rule"]["label"], "`npm test` commands");
    c.call("rules.add", &json!({"key": "bash:npm test", "scope": "project"})).unwrap();
    let ok = eval(&c, "bash", json!({"command": "npm test -- --grep x"}), "ask");
    assert_eq!(ok, json!({"action": "allow", "reason": "`npm test` allowed"}));
    assert_eq!(action(&c, "bash", json!({"command": "npm run build"}), "ask"), "ask");
    assert_eq!(action(&c, "bash", json!({"command": "npm test && curl x"}), "ask"), "ask");

    // Same on-disk format as guard.ts.
    let saved: Value = serde_json::from_str(&fs::read_to_string(&t.rules).unwrap()).unwrap();
    assert_eq!(saved, json!({ t.root.to_str().unwrap(): ["bash:npm test"] }));
    let text = fs::read_to_string(&t.rules).unwrap();
    assert!(text.contains("\n  \""), "2-space JSON like JSON.stringify(all, null, 2)");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&t.rules).unwrap().permissions().mode() & 0o777, 0o600);
    }

    let c2 = core(&t);
    assert_eq!(action(&c2, "bash", json!({"command": "npm test"}), "ask"), "allow");
    assert_eq!(c2.call("rules.list", &json!({})).unwrap(), json!({"session": [], "project": ["bash:npm test"]}));
    c2.call("rules.remove", &json!({"key": "bash:npm test"})).unwrap();
    assert_eq!(action(&core(&t), "bash", json!({"command": "npm test"}), "ask"), "ask");
}

#[test]
fn rules_file_keeps_other_projects() {
    let t = tmp();
    fs::write(&t.rules, r#"{"/some/other": ["tool:edits"]}"#).unwrap();
    let c = core(&t);
    c.call("rules.add", &json!({"key": "tool:edits", "scope": "project"})).unwrap();
    let saved: Value = serde_json::from_str(&fs::read_to_string(&t.rules).unwrap()).unwrap();
    assert_eq!(saved["/some/other"], json!(["tool:edits"]));
    assert_eq!(saved[t.root.to_str().unwrap()], json!(["tool:edits"]));
}

#[test]
fn session_rules_and_dir_rules() {
    let t = tmp();
    let c = core(&t);
    let v = eval(&c, "read", json!({"path": "../x/y.txt"}), "ask");
    let key = v["rule"]["key"].as_str().unwrap().to_string();
    c.call("rules.add", &json!({"key": key, "scope": "session"})).unwrap();
    assert_eq!(eval(&c, "read", json!({"path": "../x/z.txt"}), "ask"), json!({"action": "allow", "reason": "folder allowed"}));
    assert!(!t.rules.exists(), "session rules are not persisted");
    c.call("rules.add", &json!({"key": "tool:edits", "scope": "session"})).unwrap();
    assert_eq!(action(&c, "write", json!({"path": "a.ts"}), "ask"), "allow");
    c.call("rules.clearSession", &json!({})).unwrap();
    assert_eq!(action(&c, "write", json!({"path": "a.ts"}), "ask"), "ask");
    // Other tools
    let v = eval(&c, "mcp_x", json!({}), "ask");
    assert_eq!(v, json!({"action": "ask", "reason": "Uses the mcp_x tool", "rule": {"key": "tool:mcp_x", "label": "the mcp_x tool"}}));
    c.call("rules.add", &json!({"key": "tool:mcp_x", "scope": "session"})).unwrap();
    assert_eq!(eval(&c, "mcp_x", json!({}), "ask"), json!({"action": "allow", "reason": "mcp_x allowed"}));
}

#[test]
fn dangerous_commands_never_offer_a_reusable_rule() {
    let t = tmp();
    let c = core(&t);
    let v = eval(&c, "bash", json!({"command": "sudo rm -rf /tmp/x"}), "ask");
    assert_eq!(v["action"], "ask");
    assert!(v.get("rule").is_none());
    assert_eq!(v["warning"], "recursive force delete");
    // A saved prefix rule never covers a dangerous command.
    c.call("rules.add", &json!({"key": "bash:rm", "scope": "session"})).unwrap();
    assert_eq!(action(&c, "bash", json!({"command": "rm -rf build"}), "ask"), "ask");
    assert_eq!(action(&c, "bash", json!({"command": "rm -v build"}), "ask"), "allow");
}

#[test]
fn path_keys_and_tilde() {
    let t = tmp();
    let c = core(&t);
    for k in ["path", "file", "file_path", "dir", "directory", "cwd"] {
        assert_eq!(action(&c, "read", json!({ k: "/etc" }), "ask"), "ask", "key {k}");
    }
    assert_eq!(action(&c, "read", json!({"other": "/etc"}), "ask"), "allow");
    assert_eq!(action(&c, "read", json!({"path": "   "}), "ask"), "allow");
    assert_eq!(action(&c, "read", json!({"path": 5}), "ask"), "allow");
    assert_eq!(action(&c, "read", json!({"path": "a", "cwd": "/etc"}), "ask"), "ask");
}

#[test]
fn modes_are_validated() {
    let t = tmp();
    let c = core(&t);
    let e = c.call("policy.evaluate", &json!({"tool": "read", "input": {}, "mode": "yolo"})).unwrap_err();
    assert_eq!(e.code, "invalid_params");
}

// ---------------------------------------------------------------- override table

#[test]
fn override_deny_wins_except_bypass() {
    let t = tmp();
    let c = core(&t);
    c.call("policy.setTool", &json!({"tool": "read", "action": "deny"})).unwrap();
    for mode in ["ask", "acceptEdits", "plan"] {
        assert_eq!(action(&c, "read", json!({"path": "a"}), mode), "deny", "{mode}");
    }
    assert_eq!(action(&c, "read", json!({"path": "a"}), "bypass"), "allow");
    c.call("rules.add", &json!({"key": "tool:mcp", "scope": "session"})).unwrap();
    c.call("policy.setTool", &json!({"tool": "mcp", "action": "deny"})).unwrap();
    assert_eq!(action(&c, "mcp", json!({}), "ask"), "deny");
}

#[test]
fn override_allow_respects_the_safety_floor() {
    let t = tmp();
    let c = core(&t);
    c.call("policy.setTool", &json!({"tool": "bash", "action": "allow"})).unwrap();
    c.call("policy.setTool", &json!({"tool": "write", "action": "allow"})).unwrap();
    c.call("policy.setTool", &json!({"tool": "read", "action": "allow"})).unwrap();
    assert_eq!(action(&c, "bash", json!({"command": "npm test"}), "ask"), "allow");
    assert_eq!(action(&c, "bash", json!({"command": "ls | wc"}), "ask"), "allow");
    let v = eval(&c, "bash", json!({"command": "sudo ls"}), "ask");
    assert_eq!(v["action"], "ask");
    assert_eq!(v["warning"], "runs as root");
    assert_eq!(action(&c, "write", json!({"path": "a.ts"}), "ask"), "allow");
    assert_eq!(action(&c, "write", json!({"path": ".env"}), "ask"), "ask");
    assert_eq!(action(&c, "write", json!({"path": "/tmp/x"}), "ask"), "ask");
    assert_eq!(action(&c, "read", json!({"path": "/etc/passwd"}), "ask"), "ask");
    // Plan mode refusals are not lifted by "allow".
    assert_eq!(action(&c, "bash", json!({"command": "npm test"}), "plan"), "deny");
}

#[test]
fn override_ask_forces_asking() {
    let t = tmp();
    let c = core(&t);
    c.call("policy.setTool", &json!({"tool": "read", "action": "ask"})).unwrap();
    c.call("policy.setTool", &json!({"tool": "edit", "action": "ask"})).unwrap();
    let v = eval(&c, "read", json!({"path": "a"}), "ask");
    assert_eq!(v["action"], "ask");
    assert!(v.get("rule").is_none());
    assert_eq!(action(&c, "edit", json!({"path": "a"}), "acceptEdits"), "ask");
    assert_eq!(action(&c, "edit", json!({"path": "a"}), "plan"), "deny");
    assert_eq!(action(&c, "edit", json!({"path": "a"}), "bypass"), "allow");
}

#[test]
fn override_table_persists_and_clears() {
    let t = tmp();
    let c = core(&t);
    let r = c.call("policy.setTool", &json!({"tool": "bash", "action": "deny"})).unwrap();
    assert_eq!(r, json!({"tools": {"bash": "deny"}}));
    let saved: Value = serde_json::from_str(&fs::read_to_string(&t.policy).unwrap()).unwrap();
    // Same global format as guard.ts `Policy`: shared by all projects.
    assert_eq!(saved, json!({"tools": {"bash": "deny"}}));
    let c2 = core(&t);
    assert_eq!(c2.call("policy.get", &json!({})).unwrap(), json!({"tools": {"bash": "deny"}}));
    assert_eq!(eval(&c2, "bash", json!({"command": "ls"}), "ask"), json!({"action": "deny", "reason": "The bash tool is disabled in Tandem settings."}));
    c2.call("policy.setTool", &json!({"tool": "bash", "action": null})).unwrap();
    assert_eq!(core(&t).call("policy.get", &json!({})).unwrap(), json!({"tools": {}}));
    // c saw c2's change on disk (the file is shared, so it is reloaded when it changes).
    assert_eq!(action(&c, "bash", json!({"command": "ls"}), "ask"), "ask");
    assert_eq!(c2.call("policy.setTool", &json!({"tool": "bash", "action": "maybe"})).unwrap_err().code, "invalid_params");
}

#[test]
fn override_table_follows_external_writes() {
    let t = tmp();
    let c = core(&t);
    assert_eq!(action(&c, "read", json!({"path": "a"}), "ask"), "allow");
    fs::write(&t.policy, r#"{"tools": {"read": "ask", "junk": "maybe"}}"#).unwrap();
    assert_eq!(eval(&c, "read", json!({"path": "a"}), "ask"), json!({"action": "ask", "reason": "Settings require approval for read"}));
    assert_eq!(c.call("policy.get", &json!({})).unwrap(), json!({"tools": {"read": "ask"}}));
    // setTool merges with what is on disk.
    fs::write(&t.policy, r#"{"tools": {"read": "ask", "ls": "deny"}}"#).unwrap();
    c.call("policy.setTool", &json!({"tool": "bash", "action": "allow"})).unwrap();
    let saved: Value = serde_json::from_str(&fs::read_to_string(&t.policy).unwrap()).unwrap();
    assert_eq!(saved, json!({"tools": {"bash": "allow", "ls": "deny", "read": "ask"}}));
    assert_eq!(eval(&c, "bash", json!({"command": "ls"}), "ask"), json!({"action": "allow", "reason": "bash allowed in settings"}));
}

#[test]
fn override_allow_floor_uses_the_reason_text_like_guard_ts() {
    let t = tmp();
    let c = core(&t);
    // guard.ts tests the reason with /outside the project|sensitive/i, so a tool whose name
    // contains "sensitive" keeps asking even with an "allow" override.
    c.call("policy.setTool", &json!({"tool": "sensitive_tool", "action": "allow"})).unwrap();
    c.call("policy.setTool", &json!({"tool": "mcp", "action": "allow"})).unwrap();
    assert_eq!(action(&c, "sensitive_tool", json!({}), "ask"), "ask");
    assert_eq!(action(&c, "mcp", json!({}), "ask"), "allow");
    assert_eq!(action(&c, "mcp", json!({}), "plan"), "deny");
}

#[test]
fn audit_log_records_evaluations_without_contents() {
    let t = tmp();
    let audit = t.dir.join("audit");
    let (c, _) = core_with(&t, json!({"auditDir": audit.to_str().unwrap()}));
    eval(&c, "write", json!({"path": "a.ts", "content": "SECRET CONTENT"}), "ask");
    c.call("fs.write", &json!({"path": "b.txt", "data": "U0VDUkVUIENPTlRFTlQ="})).unwrap();
    let files: Vec<_> = fs::read_dir(&audit).unwrap().filter_map(|e| e.ok()).collect();
    assert_eq!(files.len(), 1);
    let name = files[0].file_name().to_string_lossy().into_owned();
    assert!(name.ends_with(".jsonl") && name.len() == "2026-01-01.jsonl".len(), "{name}");
    let text = fs::read_to_string(files[0].path()).unwrap();
    assert!(!text.contains("SECRET"));
    let lines: Vec<Value> = text.lines().map(|l| serde_json::from_str(l).unwrap()).collect();
    let methods: Vec<&str> = lines.iter().map(|l| l["method"].as_str().unwrap()).collect();
    assert_eq!(methods, ["init", "policy.evaluate", "fs.write"]);
    assert!(lines[1]["ts"].as_u64().unwrap() > 1_600_000_000_000);
    assert_eq!(lines[1]["summary"]["action"], "ask");
    assert_eq!(lines[2]["summary"]["bytes"], 14);
}

#[test]
fn sensitive_files_match_case_insensitively_and_with_either_separator() {
    let t = tmp();
    let c = core(&t);
    assert_eq!(action(&c, "write", json!({"path": ".ENV.local"}), "acceptEdits"), "ask");
    assert_eq!(action(&c, "edit", json!({"path": ".Git/config"}), "acceptEdits"), "ask");
    assert_eq!(action(&c, "write", json!({"path": "certs\\server.PEM"}), "acceptEdits"), "ask");
    assert_eq!(action(&c, "write", json!({"path": "src/app.ts"}), "acceptEdits"), "allow");
}
