/** Line diffs: LCS for computed diffs, a unified-patch parser for pi / git patches. */

export interface DiffLine {
  t: "add" | "del" | "same" | "gap";
  s: string;
  /** Line number (new side for add/same, old side for del). */
  n?: number;
  /** For gap rows: number of folded lines. */
  skipped?: number;
}

export function lineDiff(oldText: string, newText: string): DiffLine[] {
  const a = oldText.split("\n");
  const b = newText.split("\n");
  // Strip common prefix and suffix before running the O(N*M) LCS DP table.
  let start = 0;
  let endA = a.length;
  let endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const out: DiffLine[] = [];
  for (let k = 0; k < start; k++) out.push({ t: "same", s: a[k] });
  const n = endA - start;
  const m = endB - start;
  if (n * m > 400_000) {
    for (let i = start; i < endA; i++) out.push({ t: "del", s: a[i] });
    for (let j = start; j < endB; j++) out.push({ t: "add", s: b[j] });
  } else if (n > 0 && m > 0) {
    const T = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        T[i][j] = a[start + i] === b[start + j] ? T[i + 1][j + 1] + 1 : Math.max(T[i + 1][j], T[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) {
        out.push({ t: "same", s: a[start + i] });
        i++;
        j++;
      } else if (T[i + 1][j] >= T[i][j + 1]) out.push({ t: "del", s: a[start + i++] });
      else out.push({ t: "add", s: b[start + j++] });
    }
    while (i < n) out.push({ t: "del", s: a[start + i++] });
    while (j < m) out.push({ t: "add", s: b[start + j++] });
  } else {
    for (let i = start; i < endA; i++) out.push({ t: "del", s: a[i] });
    for (let j = start; j < endB; j++) out.push({ t: "add", s: b[j] });
  }
  for (let k = endA; k < a.length; k++) out.push({ t: "same", s: a[k] });
  return out;
}

/** Fold unchanged runs, keeping `ctx` lines of context around changes. */
export function fold(lines: DiffLine[], ctx = 3): DiffLine[] {
  const keep = lines.map(() => false);
  lines.forEach((l, k) => {
    if (l.t !== "same") for (let d = -ctx; d <= ctx; d++) if (lines[k + d]) keep[k + d] = true;
  });
  const out: DiffLine[] = [];
  let skipped = 0;
  lines.forEach((l, k) => {
    if (!keep[k]) return void skipped++;
    if (skipped) out.push({ t: "gap", s: "", skipped }), (skipped = 0);
    out.push(l);
  });
  if (skipped) out.push({ t: "gap", s: "", skipped });
  return out;
}

export function parsePatch(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let o = 0;
  let n = 0;
  let inHunk = false;
  for (const line of String(patch).split("\n")) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (h) {
      if (out.length) out.push({ t: "gap", s: "" });
      o = +h[1];
      n = +h[2];
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("---") || line.startsWith("+++") || line.startsWith("\\")) continue;
    if (line.startsWith("diff --git")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("+")) out.push({ t: "add", s: line.slice(1), n: n++ });
    else if (line.startsWith("-")) out.push({ t: "del", s: line.slice(1), n: o++ });
    else if (line.startsWith(" ")) {
      out.push({ t: "same", s: line.slice(1), n: n++ });
      o++;
    }
  }
  return out;
}

export interface ToolDiff {
  lines: DiffLine[];
  add: number;
  del: number;
}

const count = (lines: DiffLine[]) => ({ add: lines.filter((l) => l.t === "add").length, del: lines.filter((l) => l.t === "del").length });

/** Best available diff for a file tool: pi's patch when done, else computed from arguments. */
export function diffFor(name: string, args: any, details?: any): ToolDiff | null {
  const a = args || {};
  if (name === "edit") {
    if (details?.patch) {
      const lines = parsePatch(details.patch);
      return { lines, ...count(lines) };
    }
    const edits = Array.isArray(a.edits) ? a.edits : a.oldText != null || a.newText != null ? [{ oldText: a.oldText, newText: a.newText }] : null;
    if (edits) {
      const all: DiffLine[] = [];
      let add = 0;
      let del = 0;
      for (const e of edits) {
        const raw = lineDiff(String(e.oldText ?? e.old_string ?? ""), String(e.newText ?? e.new_string ?? ""));
        const c = count(raw);
        add += c.add;
        del += c.del;
        if (all.length) all.push({ t: "gap", s: "" });
        all.push(...fold(raw));
      }
      return { lines: all, add, del };
    }
  }
  if (name === "write" && typeof a.content === "string") {
    const all = a.content.replace(/\n$/, "").split("\n");
    const shown: DiffLine[] = all.slice(0, 400).map((s: string, i: number) => ({ t: "add", s, n: i + 1 }));
    if (all.length > 400) shown.push({ t: "gap", s: "", skipped: all.length - 400 });
    return { lines: shown, add: all.length, del: 0 };
  }
  return null;
}
