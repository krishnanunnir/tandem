/** Small shared helpers. */

export const storage = {
  get<T>(k: string, d: T): T {
    try {
      const v = localStorage.getItem("harness." + k);
      return v === null ? d : (JSON.parse(v) as T);
    } catch {
      return d;
    }
  },
  set(k: string, v: unknown) {
    try {
      localStorage.setItem("harness." + k, JSON.stringify(v));
    } catch {
      /* private mode / blocked storage */
    }
  },
};

export const esc = (s: unknown) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(" ");

export function fmtDuration(ms?: number | null) {
  if (ms == null) return "";
  if (ms < 1000) return Math.round(ms) + "ms";
  const s = ms / 1000;
  if (s < 60) return s.toFixed(s < 10 ? 1 : 0) + "s";
  return Math.floor(s / 60) + "m " + Math.round(s % 60) + "s";
}

export function fmtTokens(n: number) {
  return n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n);
}

export function fmtAgo(ts: number) {
  const s = (Date.now() - ts) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}

/** Compact age for list rows: "now", "5m", "3h", "4d", then a short date. */
export function shortAgo(ts: number, now = Date.now()) {
  const s = Math.max(0, (now - ts) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function dayBucket(ts: number) {
  const d = new Date(ts);
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const t = d.getTime();
  if (t >= start) return "Today";
  if (t >= start - 864e5) return "Yesterday";
  if (t >= start - 7 * 864e5) return "Previous 7 days";
  if (t >= start - 30 * 864e5) return "Previous 30 days";
  return d.toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand("copy");
    } catch {
      /* ignore */
    }
    ta.remove();
  }
}

export const isMac = typeof navigator !== "undefined" && /Mac|iP/.test(navigator.platform);
export const MOD = isMac ? "⌘" : "Ctrl";

/** Simple subsequence fuzzy score: lower is better, -1 = no match. */
export function fuzzyScore(hay: string, needle: string): number {
  const h = hay.toLowerCase();
  const n = needle.toLowerCase().trim();
  if (!n) return 0;
  const at = h.indexOf(n);
  if (at === 0) return 0;
  if (at > 0) return 1 + at / 100;
  let i = 0;
  let gaps = 0;
  let last = -1;
  for (let k = 0; k < h.length && i < n.length; k++) {
    if (h[k] === n[i]) {
      if (last >= 0) gaps += k - last - 1;
      last = k;
      i++;
    }
  }
  return i === n.length ? 10 + gaps : -1;
}

export function basename(p: string) {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

export function shortPath(p: string) {
  const parts = (p || "").split(/[\\/]/).filter(Boolean);
  return parts.length > 2 ? "…/" + parts.slice(-2).join("/") : p;
}

/** Skills as composer commands. `/name args` goes to the agent, which runs the skill; a built-in command wins a name clash. */
export function skillCommands(skills: { name: string; description: string }[] | undefined, taken: string[], send: (text: string) => void) {
  return (skills ?? [])
    .filter((s) => !taken.includes("/" + s.name))
    .map((s) => ({ cmd: "/" + s.name, desc: s.description, arg: true, skill: true, run: (a: string) => send(a ? `/${s.name} ${a}` : `/${s.name}`) }));
}
