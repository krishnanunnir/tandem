/** Imperative handle on the composer textarea, shared by global shortcuts and buttons. */

type Api = { get(): string; set(v: string): void; focus(): void };
let impl: Api | null = null;

export const composer = {
  bind(a: Api | null) {
    impl = a;
  },
  get: () => impl?.get() ?? "",
  set: (v: string) => impl?.set(v),
  focus: () => impl?.focus(),
  isFocused: () => document.activeElement?.matches?.(".composer textarea") ?? false,
};
