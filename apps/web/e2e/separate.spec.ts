import { expect, test, type Page } from "@playwright/test";

// Making stems from the menu, against the mock separator and bucket that every
// deploy but production uses. playwright.config.ts gives the build and the
// server Cloudflare's Turnstile test pair unless real keys are set, and off
// Vercel with no Upstash keys the jobs API keeps its records in memory.
// The browser's Turnstile script is replaced with one that hands over the
// test token straight away; the server still checks it with Cloudflare.

const TURNSTILE_SCRIPT = "https://challenges.cloudflare.com/turnstile/**";

// A second of quiet stereo tone, as a 16-bit WAV. It stands in for the song
// and for each stem the mock bucket would serve from the demo folder, since
// both browsers decode a WAV whatever type it's served as.
function wav(seconds = 1, rate = 44100) {
  const frames = seconds * rate;
  const data = frames * 4;
  const buf = Buffer.alloc(44 + data);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + data, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(data, 40);
  for (let i = 0; i < frames; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 220 * i) / rate) * 3000);
    buf.writeInt16LE(v, 44 + i * 4);
    buf.writeInt16LE(v, 46 + i * 4);
  }
  return buf;
}

const SONG = { name: "Test Song.wav", mimeType: "audio/wav", buffer: wav() };

// With WebGL blocked the menu opens over the stage by itself, so the test
// doesn't race the device for the hamburger.
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: unknown[]) {
      if (type === "webgl" || type === "webgl2") return null;
      return getContext.call(this, type, ...rest);
    } as typeof getContext;
  });
});

// Counts requests for Cloudflare's script and answers them with a stub that
// records the widget's options and passes at once. With `pass: false` it
// waits for the test to call the callbacks itself.
async function stubTurnstile(page: Page, { pass = true } = {}) {
  const calls = { count: 0 };
  await page.route(TURNSTILE_SCRIPT, (route) => {
    calls.count++;
    return route.fulfill({
      contentType: "text/javascript",
      body: `window.turnstile = {
        render(el, opts) { window.__turnstile = opts; return "stub"; },
        execute() { ${pass ? `setTimeout(() => window.__turnstile.callback("XXXX.DUMMY.TOKEN.XXXX"), 0);` : ""} },
        reset() {},
        remove() {},
      };`,
    });
  });
  return calls;
}

async function chooseSong(page: Page, file = SONG) {
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Close menu" })).toBeVisible();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Choose…" }).click();
  await (await chooser).setFiles(file);
  await expect(page.locator(".group-row", { hasText: "Song" }).locator(".row-value")).toHaveText(file.name);
}

test("a file that isn't audio is turned down before the bot check", async ({ page }) => {
  const turnstile = await stubTurnstile(page);
  await chooseSong(page, { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("not a song") });
  await page.getByRole("button", { name: "Separate" }).click();
  await expect(page.locator(".err")).toHaveText("That file type isn't supported. Use mp3, wav, flac, m4a or mp4.");
  expect(turnstile.count).toBe(0);
});

test("a bot check that never loads gives up and frees the menu", async ({ page }) => {
  await page.clock.install();
  // Never answered, like a request a network has stalled.
  await page.route(TURNSTILE_SCRIPT, () => {});
  await chooseSong(page);
  await page.getByRole("button", { name: "Separate" }).click();
  await expect(page.getByRole("status")).toContainText("Getting ready…");
  await page.clock.fastForward(16_000);
  await expect(page.locator(".err")).toHaveText("The bot check didn't load. A content blocker might be stopping it.");
  await expect(page.getByRole("button", { name: "Choose…" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Separate" })).toBeEnabled();
});

test("a challenge opens the menu if it was closed", async ({ page }) => {
  await stubTurnstile(page, { pass: false });
  await chooseSong(page);
  await page.getByRole("button", { name: "Separate" }).click();
  await expect.poll(() => page.evaluate(() => "__turnstile" in window)).toBe(true);
  await page.getByRole("button", { name: "Close menu" }).click();
  await expect(page.getByRole("button", { name: "Open menu" })).toBeVisible();

  await page.evaluate(() => (window as unknown as { __turnstile: Record<string, () => void> }).__turnstile["before-interactive-callback"]());
  await expect(page.getByRole("button", { name: "Close menu" })).toBeVisible();
  await expect(page.locator(".separate-turnstile.challenge")).toHaveCount(1);

  await page.evaluate(() => (window as unknown as { __turnstile: Record<string, () => void> }).__turnstile["after-interactive-callback"]());
  await expect(page.locator(".separate-turnstile.challenge")).toHaveCount(0);
});

test("a song goes through every stage and opens under Recent", async ({ page }) => {
  test.setTimeout(90_000);
  const turnstile = await stubTurnstile(page);
  await page.route("**/demo/*.m4a", (route) => route.fulfill({ contentType: "audio/mp4", body: wav() }));

  await chooseSong(page);
  // Nothing talks to Cloudflare until a separation starts.
  expect(turnstile.count).toBe(0);

  // Uploading can last a few milliseconds against the mock bucket, too short
  // to catch by polling, so every label the bar shows is recorded as it changes.
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { __labels: string[] }).__labels = seen;
    new MutationObserver(() => {
      const label = document.querySelector(".progress-line > span")?.textContent;
      if (label && label !== seen.at(-1)) seen.push(label);
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  });

  await page.getByRole("button", { name: "Separate" }).click();
  const status = page.getByRole("status");
  await expect(status).toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __turnstile?: { action: string } }).__turnstile?.action)).toBe("separate");
  expect(turnstile.count).toBe(1);

  // One job at a time: the button is gone and the picker is off until it's done.
  await expect(page.getByRole("button", { name: "Separate" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Choose…" })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Play Demo Song" })).toBeDisabled();

  await expect(status).toContainText("Separating…", { timeout: 30_000 });
  await expect(status).toContainText(/\d+s elapsed/);

  await expect(page.locator(".readout-title")).toHaveText("Test Song", { timeout: 45_000 });
  await expect(page.locator(".err")).toHaveCount(0);
  // Getting ready comes twice: before the first stage, then as the worker starts.
  expect(await page.evaluate(() => (window as unknown as { __labels: string[] }).__labels)).toEqual([
    "Getting ready…",
    "Uploading…",
    "Waiting in line…",
    "Getting ready…",
    "Separating…",
  ]);
  // The menu has closed over the loaded song, so the drawer is inert and
  // out of the accessibility tree; its buttons are found by class.
  await expect(page.locator("button.go")).not.toHaveAttribute("disabled");

  // Playwright's WebKit has createWritable but every write fails with an
  // UnknownError, so the cache is skipped there and the song plays without
  // being kept. The same probe the cache makes decides what to expect.
  const canCache = await page.evaluate(async () => {
    try {
      const root = await navigator.storage.getDirectory();
      const probe = await root.getFileHandle(".e2e-probe", { create: true });
      await (await probe.createWritable()).close();
      await root.removeEntry(".e2e-probe");
      return true;
    } catch {
      return false;
    }
  });
  if (canCache) await expect(page.locator(".recent .row-value")).toHaveText(["Test Song"]);
});

for (const [code, status, message] of [
  ["rate_limited", 429, "That's all the songs for today. Try again tomorrow."],
  ["paused", 503, "Making stems is paused right now. Try again later."],
] as const) {
  test(`the server's ${code} answer is shown as it says it`, async ({ page }) => {
    await stubTurnstile(page);
    await page.route("**/api/jobs", (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status, contentType: "application/json", body: JSON.stringify({ ok: false, error: code, message }) })
        : route.continue(),
    );
    await chooseSong(page);
    await page.getByRole("button", { name: "Separate" }).click();
    await expect(page.locator(".err")).toHaveText(message);
    await expect(page.getByRole("button", { name: "Separate" })).toBeEnabled();
  });
}
