import { useEffect, useRef, useState } from "react";
import { Icon } from "../icons";
import { pair } from "../transport";

/** The 6-digit `?pair=` code carried by the QR code in Settings → Remote access, if any. */
function readPairParam(): string {
  const code = (new URLSearchParams(location.search).get("pair") || "").replace(/\D/g, "");
  return code.length === 6 ? code : "";
}

/** Drops `?pair=` from the address bar so a reload or bookmark doesn't reuse a one-time code. */
function stripPairParam() {
  try {
    const url = new URL(location.href);
    if (!url.searchParams.has("pair")) return;
    url.searchParams.delete("pair");
    history.replaceState(history.state, "", url.pathname + url.search + url.hash);
  } catch {
    /* ignore */
  }
}

/** LAN browsers get no token: exchange the 6-digit code shown in Settings → Remote access. */
export function Pairing({ onPaired }: { onPaired: () => void }) {
  const [initial] = useState(readPairParam);
  const [digits, setDigits] = useState(() => (initial ? initial.split("") : ["", "", "", "", "", ""]));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const refs = useRef<(HTMLInputElement | null)[]>([]);
  const name = /iPad/.test(navigator.userAgent) ? "iPad" : /iPhone/.test(navigator.userAgent) ? "iPhone" : /Android/.test(navigator.userAgent) ? "Android" : "Browser";

  const submit = async (code: string) => {
    if (code.length !== 6) return;
    setBusy(true);
    setError("");
    try {
      await pair(code, name);
      onPaired();
    } catch (e: any) {
      setError(e.message || "That code didn't work");
      setDigits(["", "", "", "", "", ""]);
      refs.current[0]?.focus();
    }
    setBusy(false);
  };

  // Scanned the QR code: the code arrived in the URL, so pair right away.
  const autoSubmitted = useRef(false);
  useEffect(() => {
    if (autoSubmitted.current) return;
    autoSubmitted.current = true;
    stripPairParam();
    if (initial) submit(initial);
  }, []);

  const set = (i: number, v: string) => {
    const clean = v.replace(/\D/g, "");
    if (clean.length > 1) {
      const next = clean.slice(0, 6).split("");
      while (next.length < 6) next.push("");
      setDigits(next);
      refs.current[Math.min(clean.length, 5)]?.focus();
      if (clean.length >= 6) submit(clean.slice(0, 6));
      return;
    }
    const next = digits.map((d, k) => (k === i ? clean : d));
    setDigits(next);
    if (clean && i < 5) refs.current[i + 1]?.focus();
    if (next.every(Boolean)) submit(next.join(""));
  };

  return (
    <div className="pairing">
      <div className="pair-card">
        <Icon name="spark" className="spark" />
        <h1>Connect to Harness</h1>
        <p>
          On the computer running Harness, open <b>Settings → Remote access</b> and enter the 6‑digit pairing code shown there.
        </p>
        <div className="code-inputs" onPaste={(e) => (e.preventDefault(), set(0, e.clipboardData.getData("text")))}>
          {digits.map((d, i) => (
            <input
              key={i}
              ref={(el) => {
                refs.current[i] = el;
              }}
              inputMode="numeric"
              autoComplete="one-time-code"
              aria-label={`Digit ${i + 1}`}
              maxLength={6}
              value={d}
              autoFocus={i === 0}
              disabled={busy}
              onChange={(e) => set(i, e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Backspace" && !d && i > 0) refs.current[i - 1]?.focus();
              }}
            />
          ))}
        </div>
        {error && <div className="pair-err">{error}</div>}
        <p className="muted small">Your device stays paired until you revoke it. Remote access works on your local network only.</p>
      </div>
    </div>
  );
}
