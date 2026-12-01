import type { CacheEntry, ModelId, Result, Stage } from "@stem-player-web/core";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { stemApi } from "../lib/stemApi";
import { TURNSTILE_ACTION } from "../lib/stemApi/jobs";
import { checkFile } from "../lib/stemApi/separate";
import { loadTurnstile, type Turnstile } from "../lib/turnstile";

// Pick a song, then make its stems on the server: the desktop's Song row and
// Separate button, with its progress bar. The state lives in a hook on the
// page, so the activity line over the device can follow the job too.

const MODEL: ModelId = "htdemucs";
const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;

// The bar's label for each stage. Before the first one the song is being
// checked and the bot check run, which reads the same as the worker starting.
const STAGE_LABELS: Record<Stage | "preparing", string> = {
  preparing: "Getting ready…",
  uploading: "Uploading…",
  queued: "Waiting in line…",
  starting: "Getting ready…",
  separating: "Separating…",
};

const NOT_CONFIGURED = "Making stems isn't set up on this deploy.";
const BOT_CHECK_FAILED = "The bot check didn't pass. Try again.";
const BOT_CHECK_UNAVAILABLE = "The bot check didn't load. A content blocker might be stopping it.";

/**
 * Why a separation can't start, from what's known before the bot check, or
 * null. A wrong file is named before a missing site key, since picking another
 * file is something the visitor can do about it.
 */
export function startProblem(file: Pick<File, "name" | "type" | "size">, siteKey: string | undefined): string | null {
  return checkFile(file) ?? (siteKey ? null : NOT_CONFIGURED);
}

export function fmtDur(s: number) {
  s = Math.max(0, Math.round(s));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}:${(s % 60).toString().padStart(2, "0")}`;
}

/** The desktop's footnote under the bar: time in this stage, and a guess at what's left once there's enough to go on. */
export function timing(elapsedSec: number, progress: number) {
  let etaSec = progress > 0.05 && elapsedSec > 2 ? (elapsedSec * (1 - progress)) / progress : null;
  if (etaSec != null && etaSec >= 30) etaSec = Math.round(etaSec / 5) * 5;
  return `${fmtDur(elapsedSec)} elapsed${etaSec != null ? ` · ~${fmtDur(etaSec)} left` : " · estimating…"}`;
}

// --- Turnstile ---------------------------------------------------------------

type TokenResult = { ok: true; token: string } | { ok: false; message: string };

// The widget takes the same options as the feedback form's. It renders on the
// first separation and is reset after each token, since a token is good once.
// It only shows itself when Cloudflare wants an interaction.
function useTurnstile(container: RefObject<HTMLDivElement | null>, onChallenge: () => void) {
  const widget = useRef<{ api: Turnstile; id: string } | null>(null);
  const pending = useRef<((result: TokenResult) => void) | null>(null);
  // True while Cloudflare shows a challenge to click.
  const [challenge, setChallenge] = useState(false);
  // The widget keeps the callbacks it was rendered with, so it calls through
  // this to reach the page's current one.
  const onChallengeRef = useRef(onChallenge);
  useEffect(() => {
    onChallengeRef.current = onChallenge;
  }, [onChallenge]);

  const settle = useCallback((result: TokenResult) => {
    setChallenge(false);
    const resolve = pending.current;
    pending.current = null;
    resolve?.(result);
  }, []);

  useEffect(
    () => () => {
      settle({ ok: false, message: BOT_CHECK_FAILED });
      widget.current?.api.remove(widget.current.id);
      widget.current = null;
    },
    [settle],
  );

  const getToken = useCallback(async (): Promise<TokenResult> => {
    if (!SITE_KEY) return { ok: false, message: NOT_CONFIGURED };
    if (!widget.current) {
      let api: Turnstile;
      try {
        api = await loadTurnstile();
      } catch (err) {
        console.warn("[separate] Turnstile:", err instanceof Error ? err.message : err);
        return { ok: false, message: BOT_CHECK_UNAVAILABLE };
      }
      if (!container.current) return { ok: false, message: BOT_CHECK_UNAVAILABLE };
      const id = api.render(container.current, {
        sitekey: SITE_KEY,
        action: TURNSTILE_ACTION,
        theme: "dark",
        execution: "execute",
        appearance: "interaction-only",
        retry: "never",
        callback: (token) => settle({ ok: true, token }),
        "error-callback": () => settle({ ok: false, message: BOT_CHECK_FAILED }),
        "timeout-callback": () => settle({ ok: false, message: BOT_CHECK_FAILED }),
        // A challenge in a closed menu would sit in an inert, off-screen
        // drawer until Turnstile timed out.
        "before-interactive-callback": () => {
          setChallenge(true);
          onChallengeRef.current();
        },
        "after-interactive-callback": () => setChallenge(false),
      });
      if (!id) return { ok: false, message: BOT_CHECK_UNAVAILABLE };
      widget.current = { api, id };
    }
    const { api, id } = widget.current;
    return new Promise((resolve) => {
      pending.current = (result) => {
        api.reset(id);
        resolve(result);
      };
      api.execute(id);
    });
  }, [container, settle]);

  return { getToken, challenge };
}

// --- the separation ----------------------------------------------------------

export interface Separation {
  file: File | null;
  busy: boolean;
  // The cache lookup for the chosen song hasn't finished.
  checking: boolean;
  stage: Stage | null;
  progress: number;
  error: string;
  // Seconds in the current stage, ticking once a second while busy.
  elapsedSec: number;
  // The line over the device while a job runs, or "".
  activity: string;
  widgetRef: RefObject<HTMLDivElement | null>;
  // Cloudflare is showing a challenge in the widget.
  challenge: boolean;
  choose: () => Promise<void>;
  start: () => Promise<void>;
}

/**
 * `open` is the page's openSong, so a separated song, or one already in the
 * cache, loads the same way as every other. `showMenu` opens the menu in case
 * it was closed while the job ran: on a failure, as the desktop did, and when
 * Cloudflare wants the visitor to click. `onStart` clears the page's own notes
 * when a job begins, as the desktop's handleSeparate did.
 */
export function useSeparation(open: (entry: CacheEntry) => Promise<void>, showMenu: () => void, onStart: () => void): Separation {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<Stage | null>(null);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState("");
  const [stageStart, setStageStart] = useState(0);
  const [now, setNow] = useState(0);
  // The cache lookup for a newly chosen song is still running.
  const [checking, setChecking] = useState(false);
  // Set while a job or a cache lookup runs. busy and checking only change on
  // the next render, and a quick double tap lands before it.
  const running = useRef(false);
  const widgetRef = useRef<HTMLDivElement>(null);
  const { getToken, challenge } = useTurnstile(widgetRef, showMenu);

  useEffect(() => {
    if (!busy) return undefined;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [busy]);

  // Each stage has a bar of its own, so its time is counted from its own start.
  useEffect(() => {
    const offStage = stemApi.onStage((next) => {
      setStage(next);
      setProgress(0);
      setStageStart(Date.now());
      setNow(Date.now());
    });
    const offProgress = stemApi.onProgress((value) => setProgress(typeof value === "number" ? value : 0));
    return () => {
      offStage();
      offProgress();
    };
  }, []);

  // The cache lookup hashes the whole song, which takes seconds for a big one.
  // Separate waits for it, so a cached song is never sent off as well.
  const choose = useCallback(async () => {
    if (running.current) return;
    const picked = await stemApi.pickFile();
    if (!picked || running.current) return;
    running.current = true;
    setChecking(true);
    setFile(picked);
    setError("");
    const cached = await stemApi.findCached(picked, MODEL);
    running.current = false;
    setChecking(false);
    if (cached) await open(cached);
  }, [open]);

  const start = useCallback(async () => {
    if (!file || running.current) return;
    running.current = true;
    setBusy(true);
    setStage(null);
    setProgress(0);
    setError("");
    onStart();
    setStageStart(Date.now());
    setNow(Date.now());

    // The checks that need nothing from the server go first, so a wrong file
    // doesn't spend a bot check. separate() checks the file again.
    const problem = startProblem(file, SITE_KEY);
    const token: TokenResult = problem ? { ok: false, message: problem } : await getToken();
    const res: Result<{ entry: CacheEntry }> = token.ok ? await stemApi.separate(file, MODEL, token.token) : token;
    running.current = false;
    setBusy(false);
    if (res.ok) {
      await open(res.entry);
    } else if (!res.canceled) {
      setError(res.message);
      showMenu();
    }
  }, [file, getToken, open, showMenu, onStart]);

  const elapsedSec = busy && stageStart ? Math.max(0, (now - stageStart) / 1000) : 0;
  const pct = Math.round(progress * 100);
  let activity = "";
  if (busy) activity = `${stage === "separating" && file ? `Separating “${file.name}”…` : STAGE_LABELS[stage ?? "preparing"]} ${pct}%`;

  return { file, busy, checking, stage, progress, error, elapsedSec, activity, widgetRef, challenge, choose, start };
}

// --- the panel ---------------------------------------------------------------

export interface SeparatePanelProps {
  separation: Separation;
  // Another song is loading.
  disabled: boolean;
}

export default function SeparatePanel({ separation, disabled }: SeparatePanelProps) {
  const { file, busy, checking, stage, progress, error, elapsedSec, widgetRef, challenge, choose, start } = separation;
  const pct = Math.round(progress * 100);

  return (
    <section className="section">
      <div className="group">
        <div className="group-row">
          <span className="row-label">Song</span>
          <span className="row-value" title={file?.name ?? ""}>
            {file ? file.name : <span className="dim">None</span>}
          </span>
          <button className="choose" onClick={choose} disabled={busy || checking || disabled}>
            Choose…
          </button>
        </div>
      </div>

      {busy ? (
        <div className="progress" role="status">
          <div className="progress-line">
            <span>{STAGE_LABELS[stage ?? "preparing"]}</span>
            <span className="dim">{pct}%</span>
          </div>
          <div className="bar">
            <div className="bar-fill" style={{ width: `${pct}%` }} />
          </div>
          <p className="footnote">{timing(elapsedSec, progress)}</p>
        </div>
      ) : (
        <button className="primary go" onClick={start} disabled={!file || checking || disabled}>
          Separate
        </button>
      )}

      <div ref={widgetRef} className={challenge ? "separate-turnstile challenge" : "separate-turnstile"} />
      {error && <p className="err">{error}</p>}
    </section>
  );
}
