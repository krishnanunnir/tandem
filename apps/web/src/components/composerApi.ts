/** Imperative handle on the composer textarea, shared by global shortcuts and buttons. */

type Api = { get(): string; set(v: string): void; focus(): void };
let impl: Api | null = null;

function isEditable(el: Element | null): boolean {
  if (!el) return false;
  if (el.matches("input, textarea, select")) return true;
  return (el as HTMLElement).isContentEditable;
}

export const composer = {
  bind(a: Api | null) {
    impl = a;
  },
  get: () => impl?.get() ?? "",
  set: (v: string) => impl?.set(v),
  /**
   * Focus the composer textarea. With `soft: true` (used after selecting a chat, switching
   * projects, or closing a layer), skip stealing focus from an open modal/popover, another
   * active text field (e.g. inline rename or sidebar search), or an active text selection.
   */
  focus(opts?: { soft?: boolean }) {
    if (!impl) return;
    if (opts?.soft) {
      if (document.querySelector(".scrim, .pop")) return;
      const active = document.activeElement;
      if (active && !active.matches(".composer textarea") && isEditable(active)) return;
      if (window.getSelection()?.toString()) return;
    }
    impl.focus();
  },
  /** Brief tactile ring pulse on the composer (e.g. when starting a new session). */
  pulse() {
    if (typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const box = document.querySelector<HTMLElement>(".composer");
    if (!box) return;
    box.classList.remove("fresh-pulse");
    // Force reflow so rapid clicks restart the micro-pulse cleanly.
    void box.offsetWidth;
    box.classList.add("fresh-pulse");
    const onEnd = () => box.classList.remove("fresh-pulse");
    box.addEventListener("animationend", onEnd, { once: true });
  },
  isFocused: () => document.activeElement?.matches?.(".composer textarea") ?? false,
};
