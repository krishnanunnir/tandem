---
name: security-review
description: Security review checklist for code changes. Use when asked to review code for security issues, or before shipping changes that touch auth, input parsing, file paths, shell commands, SQL or secrets.
---
# Security review

Work through the change with these questions, and report only concrete issues with file:line references:

1. **Input handling**: Is untrusted input validated, length-limited and encoded for its sink (HTML, SQL, shell, file paths, URLs)?
2. **Injection**: Any string-built SQL, shell commands, `eval`, template rendering or deserialization of untrusted data?
3. **Paths**: Can user-controlled paths escape their intended directory (`..`, absolute paths, symlinks)?
4. **AuthN/AuthZ**: Is every new endpoint or action checked for the right user and permission?
5. **Secrets**: Are keys or tokens logged, committed, sent to clients or put in URLs?
6. **Dependencies**: Were new dependencies added? Are they pinned and maintained?
7. **Errors**: Do error messages leak internals? Do failures fail closed?

Rank findings: critical, high, medium, low. Suggest the minimal fix for each.
