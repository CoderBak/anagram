// scripts/check.mjs — run the local checks with `npm run check`.
//
// The suites live in several runners (tsc, vitest, Playwright, plain node and sh scripts,
// Python's unittest), and running some of them by hand let one go stale unnoticed for days
// (test/native-browser.mjs). This runs them in order and ends with one line per
// suite. A suite this machine cannot run — no POSIX shell, no Python with the engine's
// packages — is named and said why, never left out in silence.
//
//   npm run check                     # everything
//   npm run check -- --from pw        # start at the browser suites
//   PW_WORKERS=2 npm run check        # fewer browsers at once (a full disk, a small machine)
//   ANAGRAM_FIREFOX=<binary> npm run check   # and the Firefox suites, in that Firefox (153+)
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const ROOT = join(import.meta.dirname, "..");
const posix = process.platform !== "win32";
const python = process.env.ANAGRAMD_PYTHON ?? (existsSync(join(ROOT, "anagramd/.venv/bin/python")) ? join(ROOT, "anagramd/.venv/bin/python") : null);
const workers = process.env.PW_WORKERS ?? "4";
if (!/^[1-9]\d*%?$/.test(workers)) throw new Error("Set PW_WORKERS to a positive worker count or percentage");

/** name, command, and why it cannot run here (null: it can). */
const SUITES = [
  ["typecheck", "npm run typecheck", null],
  // Vitest checks the output of each target. A missing build skips its assertions.
  ["build", "npm run build && npm run build:firefox && npm run build:safari && npm run build:test", null],
  ["unit (vitest)", "npm run test:node", null],
  ["PDF codecs", "node test/pdf-codecs-check.mjs", null],
  ["walker (test/unit.mjs)", "node test/unit.mjs", null],
  ["installer", "sh test/installer.sh", posix ? null : "needs a POSIX shell"],
  // Needs the network (PyPI and uv's Python builds), and says SKIP without it.
  ["release signature", "sh test/release-signature.sh", posix ? null : "needs a POSIX shell"],
  ["native setup in the browser", "node test/native-browser.mjs", posix ? null : "its stdio launcher fixture is POSIX"],
  ["pw", `npx playwright test --project chromium --workers=${workers}`, null],
  ["pseudo-locale", "node test/pseudo-locale.mjs", null],
  ["firefox", "npm run test:firefox", process.env.ANAGRAM_FIREFOX ? null : "set ANAGRAM_FIREFOX to a Firefox binary, 153 or newer"],
  ["backend (Python)", "sh test/backend.sh", !posix ? "needs a POSIX shell" : python ? null : "set ANAGRAMD_PYTHON to a Python with the engine's locked packages (anagramd/uv.lock)"],
];

const { values: { from = null } } = parseArgs({ options: { from: { type: "string" } } });
if (from !== null && (!from || !SUITES.some(([name]) => name.startsWith(from)))) {
  console.error("Choose a starting suite with --from", SUITES.map(([name]) => name).join(", "));
  process.exit(2);
}
let started = from === null;
const results = [];
for (const [name, command, cannot] of SUITES) {
  if (!started && name.startsWith(from)) started = true;
  if (!started) continue;
  if (cannot) { results.push([name, `skipped: ${cannot}`]); continue; }
  console.log(`\n=== ${name}: ${command}`);
  const began = Date.now();
  const run = spawnSync(command, { cwd: ROOT, stdio: "inherit", shell: true, env: { ...process.env, ...(python ? { ANAGRAMD_PYTHON: python } : {}) } });
  results.push([name, run.status === 0 ? `passed in ${Math.round((Date.now() - began) / 1000)} s` : `FAILED (exit ${run.status ?? run.signal})`]);
}
console.log("\n=== summary");
for (const [name, outcome] of results) console.log(`${outcome.startsWith("FAILED") ? "✗" : outcome.startsWith("skipped") ? "–" : "✓"} ${name}: ${outcome}`);
const ran = results.some(([, outcome]) => !outcome.startsWith("skipped"));
if (!ran) console.error("No checks ran.");
process.exit(!ran || results.some(([, outcome]) => outcome.startsWith("FAILED")) ? 1 : 0);
