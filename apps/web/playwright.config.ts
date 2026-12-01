import { defineConfig, devices } from "@playwright/test";

const port = 3100;

// Cloudflare's published Turnstile test pair, which passes every token and is
// what .env.example ships. Making stems needs a site key in the build and the
// secret on the server, so without these the separation tests would have
// nothing to run against.
//
// The pair is filled in only when neither key is set. A test site key with a
// real secret fails every siteverify, and a real site key with the test secret
// passes every token, so half a pair is refused rather than completed.
// Keys set in the shell are used as they are. Keys in apps/web/.env.local are
// not: Next lets the process environment override .env files, so the test
// pair set here wins over them. Export real keys in the shell to test with them.
const TURNSTILE_TEST_KEYS = {
  NEXT_PUBLIC_TURNSTILE_SITE_KEY: "1x00000000000000000000AA",
  TURNSTILE_SECRET_KEY: "1x0000000000000000000000000000000AA",
};
const hadSiteKey = !!process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
const hadSecret = !!process.env.TURNSTILE_SECRET_KEY;
if (hadSiteKey !== hadSecret) {
  throw new Error("Set both NEXT_PUBLIC_TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY, or neither to use Cloudflare's test pair.");
}
// Set on this process too, so the specs see what the server got.
if (!hadSiteKey) Object.assign(process.env, TURNSTILE_TEST_KEYS);

// The site key is baked in at build time. CI hands over the Build job's output
// instead of building a second time, but that build only has a site key if
// the workflow gave it one; otherwise this builds again with the test key.
const reuseBuild = !!process.env.CI && hadSiteKey;

export default defineConfig({
  testDir: "e2e",
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: `http://localhost:${port}` },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
  webServer: {
    command: reuseBuild ? `npm run start -- -p ${port}` : `npm run build && npm run start -- -p ${port}`,
    port,
    reuseExistingServer: !process.env.CI,
    timeout: 180_000,
    env: {
      NEXT_PUBLIC_TURNSTILE_SITE_KEY: process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY!,
      TURNSTILE_SECRET_KEY: process.env.TURNSTILE_SECRET_KEY!,
    },
  },
});
