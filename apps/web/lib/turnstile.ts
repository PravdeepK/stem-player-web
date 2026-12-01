// Cloudflare's Turnstile script, shared by the feedback form and the
// separation panel. It's loaded the first time either needs a token, so a
// visit that does neither never talks to Cloudflare, and loaded once however
// many widgets ask for it.

export interface TurnstileOptions {
  sitekey: string;
  action: string;
  theme: "dark";
  execution: "execute";
  appearance: "interaction-only";
  retry: "never";
  callback: (token: string) => void;
  "error-callback": () => void;
  "timeout-callback": () => void;
  // Around a challenge the visitor has to click, the only time an
  // interaction-only widget is visible.
  "before-interactive-callback"?: () => void;
  "after-interactive-callback"?: () => void;
}

export interface Turnstile {
  render(container: HTMLElement, options: TurnstileOptions): string | undefined;
  execute(widgetId: string): void;
  reset(widgetId: string): void;
  remove(widgetId: string): void;
}

declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

export const TURNSTILE_SCRIPT_URL = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

let loading: Promise<Turnstile> | null = null;

export function loadTurnstile(): Promise<Turnstile> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  loading ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = TURNSTILE_SCRIPT_URL;
    script.async = true;
    // A failed load can be tried again on the next submit or separation,
    // including one a blocker answered with an empty script.
    const fail = (reason: string) => {
      loading = null;
      script.remove();
      reject(new Error(reason));
    };
    script.onload = () => (window.turnstile ? resolve(window.turnstile) : fail("the script loaded without window.turnstile"));
    script.onerror = () => fail("the script didn't load");
    document.head.append(script);
  });
  return loading;
}
