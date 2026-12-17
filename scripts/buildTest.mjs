// scripts/buildTest.mjs — build the TEST variant of the extension into output-test/.
//
// Test builds pregrant the two website patterns and Native Messaging. They expose
// open badge roots for inspection and accept device and PDF test inputs. See
// test/test-build.mjs for the fixtures and test/node/engines.test.ts for the
// checks that keep those controls out of production.
//
//   node scripts/buildTest.mjs             # Chrome MV3  → output-test/chrome-mv3
//   node scripts/buildTest.mjs --firefox   # Firefox MV2 → output-test/firefox-mv2
//   node scripts/buildTest.mjs --all
//
// It is a node script rather than an env var in package.json because `VAR=1 cmd` is not a
// command on Windows, and the suites run there too.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { clearStamp, inputsHash, writeStamp } from "./buildStamp.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "output-test");
const args = process.argv.slice(2);
const targets = args.includes("--all")
  ? [[], ["-b", "firefox"]]
  : args.includes("--firefox")
    ? [["-b", "firefox"]]
    : [[]];
const dirOf = (target) => (target.includes("firefox") ? "firefox-mv2" : "chrome-mv3");
// No stamp until the build is whole (scripts/buildStamp.mjs).
for (const target of targets) clearStamp(OUT, dirOf(target));

// The on-demand chunks first, exactly as `npm run build` does: public/vendor/*.mjs is
// generated, not tracked, so in a fresh checkout it is not there — and a variant built
// without it has no DOMPurify and no diagnostics chunk, which shows up as
// twenty-odd checks failing for no visible reason.
const vendor = spawnSync(process.execPath, [join(ROOT, "scripts", "vendor.mjs")], { cwd: ROOT, stdio: "inherit" });
if (vendor.status !== 0) process.exit(vendor.status ?? 1);

const inputs = inputsHash(ROOT);
for (const target of targets) {
  const run = spawnSync("npx", ["wxt", "build", ...target], {
    cwd: ROOT,
    stdio: "inherit",
    env: { ...process.env, ANAGRAM_TEST_GRANT_ALL: "1" },
    shell: process.platform === "win32",
  });
  if (run.status !== 0) process.exit(run.status ?? 1);
  // An empty override uses this machine's inputs. A missing file would cause
  // a network error whenever Settings or onboarding reads them.
  writeFileSync(join(OUT, dirOf(target), "test-device.json"), "{}");
}
// Stamped with what it was built from, unless that changed while it was built.
if (inputsHash(ROOT) === inputs) for (const target of targets) writeStamp(OUT, dirOf(target), inputs);
else console.warn("The sources changed during the test build; it is left unstamped, and the next suite builds it again.");
