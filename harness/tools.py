"""Tool registry: file read/write/edit, list, grep, bash.

Each tool declares an OpenAI-style schema. Execution goes through a
ToolContext which owns the working directory, truncation limits, and the
approval callback (for side-effecting tools like bash and write_file).
"""

import json
import os
import re
import subprocess

MAX_READ_BYTES = 200_000


class ToolError(Exception):
    pass


class Tool:
    def __init__(self, name, description, parameters, func, requires_approval=False):
        self.name = name
        self.description = description
        self.parameters = parameters
        self.func = func
        self.requires_approval = requires_approval

    def schema(self):
        return {
            "type": "function",
            "name": self.name,
            "description": self.description,
            "parameters": self.parameters,
        }


class ToolContext:
    def __init__(self, cwd, max_output_bytes, approve):
        self.cwd = os.path.abspath(cwd)
        self.max_output_bytes = max_output_bytes
        self.approve = approve

    def resolve(self, path):
        p = os.path.abspath(os.path.join(self.cwd, path))
        if not (p == self.cwd or p.startswith(self.cwd + os.sep)):
            raise ToolError(f"path escapes working directory: {path}")
        return p

    def truncate(self, text):
        limit = self.max_output_bytes
        if len(text) > limit:
            return text[:limit] + f"\n... [truncated, {len(text) - limit} bytes omitted]"
        return text


def _read_file(args, ctx):
    path = ctx.resolve(args["path"])
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        data = f.read(MAX_READ_BYTES)
    if len(data) == MAX_READ_BYTES:
        data += "\n... [file continues, read truncated]"
    offset = args.get("offset", 0)
    lines = data.splitlines(keepends=True)
    if offset:
        lines = lines[offset:]
    if args.get("limit"):
        lines = lines[: args["limit"]]
    return "".join(lines) or "(empty file)"


def _write_file(args, ctx):
    path = ctx.resolve(args["path"])
    os.makedirs(os.path.dirname(path) or ctx.cwd, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        f.write(args["content"])
    return f"wrote {len(args['content'])} bytes to {args['path']}"


def _edit_file(args, ctx):
    path = ctx.resolve(args["path"])
    with open(path, "r", encoding="utf-8") as f:
        content = f.read()
    old, new = args["old_str"], args["new_str"]
    if old not in content:
        raise ToolError("old_str not found in file")
    if not args.get("replace_all") and content.count(old) > 1:
        raise ToolError("old_str is not unique; add context or set replace_all")
    content = content.replace(old, new) if args.get("replace_all") \
        else content.replace(old, new, 1)
    with open(path, "w", encoding="utf-8") as f:
        f.write(content)
    return f"edited {args['path']}"


def _list_dir(args, ctx):
    path = ctx.resolve(args.get("path", "."))
    entries = sorted(os.listdir(path)) if os.path.isdir(path) else [os.path.basename(path)]
    out = []
    for name in entries[:500]:
        full = os.path.join(path, name)
        kind = "/" if os.path.isdir(full) else ""
        out.append(name + kind)
    return "\n".join(out) or "(empty directory)"


def _grep(args, ctx):
    pattern = args["pattern"]
    root = ctx.resolve(args.get("path", "."))
    flags = 0 if args.get("case_sensitive") else re.IGNORECASE
    rx = re.compile(pattern, flags)
    matches = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames
                       if d not in (".git", "node_modules", "__pycache__", ".venv")]
        for fname in filenames:
            fpath = os.path.join(dirpath, fname)
            try:
                with open(fpath, "r", encoding="utf-8", errors="ignore") as f:
                    for i, line in enumerate(f, 1):
                        if rx.search(line):
                            matches.append(f"{os.path.relpath(fpath, ctx.cwd)}:{i}: {line.rstrip()}")
                            if len(matches) >= 200:
                                return ctx.truncate("\n".join(matches))
            except OSError:
                continue
    return "\n".join(matches) or "(no matches)"


def _bash(args, ctx):
    proc = subprocess.run(
        ["bash", "-lc", args["command"]],
        cwd=ctx.cwd, capture_output=True, text=True, timeout=args.get("timeout", 120),
    )
    out = ""
    if proc.stdout:
        out += proc.stdout
    if proc.stderr:
        out += ("\nstderr:\n" if out else "") + proc.stderr
    out = out.strip() or "(no output)"
    return f"exit={proc.returncode}\n{ctx.truncate(out)}"


def build_tools():
    return [
        Tool(
            "read_file",
            "Read a text file from the working directory.",
            {"type": "object", "properties": {
                "path": {"type": "string"},
                "offset": {"type": "integer", "description": "line to start from"},
                "limit": {"type": "integer", "description": "max lines to return"},
            }, "required": ["path"]},
            _read_file,
        ),
        Tool(
            "write_file",
            "Create or overwrite a file with the given content.",
            {"type": "object", "properties": {
                "path": {"type": "string"}, "content": {"type": "string"},
            }, "required": ["path", "content"]},
            _write_file,
            requires_approval=True,
        ),
        Tool(
            "edit_file",
            "Replace exact text in a file. old_str must match exactly including whitespace.",
            {"type": "object", "properties": {
                "path": {"type": "string"},
                "old_str": {"type": "string"},
                "new_str": {"type": "string"},
                "replace_all": {"type": "boolean"},
            }, "required": ["path", "old_str", "new_str"]},
            _edit_file,
            requires_approval=True,
        ),
        Tool(
            "list_dir",
            "List entries in a directory (directories suffixed with /).",
            {"type": "object", "properties": {"path": {"type": "string"}}},
            _list_dir,
        ),
        Tool(
            "grep",
            "Regex search across files under a path, gitignore-style dirs skipped.",
            {"type": "object", "properties": {
                "pattern": {"type": "string"},
                "path": {"type": "string"},
                "case_sensitive": {"type": "boolean"},
            }, "required": ["pattern"]},
            _grep,
        ),
        Tool(
            "bash",
            "Run a bash command in the working directory and return its output.",
            {"type": "object", "properties": {
                "command": {"type": "string"},
                "timeout": {"type": "integer", "description": "seconds, default 120"},
            }, "required": ["command"]},
            _bash,
            requires_approval=True,
        ),
    ]


def execute(tool, arguments, ctx):
    try:
        result = tool.func(arguments, ctx)
        return result, True
    except ToolError as e:
        return f"error: {e}", False
    except subprocess.TimeoutExpired:
        return "error: command timed out", False
    except (OSError, json.JSONDecodeError) as e:
        return f"error: {e}", False
