// test/webengine/harness.mjs — the in-browser engine on its own, in a throwaway browser.
//
// The engine is a Web Worker that takes its pin (which files, where from, which hashes)
// in its first message, so a suite can run the real worker build on files of its own:
// this serves public/vendor/engine/ and specific model files from a local fixture
// (cross-origin isolated by header, so the WebAssembly path may use threads) and opens a
// blank page that starts the worker, exactly as the offscreen document does. Playwright
// drives ANAGRAM_CHROME or the bundled Chromium. This standalone harness also accepts
// a software GPU adapter. Firefox is driven over WebDriver BiDi. Every
// profile is a temporary directory removed at the end: a profile holding the model costs
// the model's 1.4 GB, so the parity script reuses one and deletes it.
import { chromium } from "playwright";
import { createServer } from "node:http";
import { pipeline } from "node:stream";
import { spawn } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ENGINE_DIR, vendorWebEngine } from "../../scripts/webengine.mjs";
import { MODEL_ORIGIN, serveModelFiles } from "./model-server.mjs";

export const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const VENDOR = join(ROOT, ENGINE_DIR);

/** Inspect the dedicated worker inside an extension offscreen document.
 * Playwright sees the service worker. Puppeteer discovers its child targets. */
export const DEVTOOLS_PORT = "--remote-debugging-port=0";
export async function engineWorker(profile) {
  const { connect } = await import("puppeteer-core");
  const port = readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0];
  const browser = await connect({ browserURL: `http://127.0.0.1:${port}`, defaultViewport: null });
  try {
    const target = await browser.waitForTarget(t => t.url().endsWith("/vendor/engine/worker.min.mjs"), { timeout: 20_000 });
    const session = await target.createCDPSession();
    return {
      evaluate: async expression => {
        const reply = await session.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
        if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
        return reply.result.value;
      },
      ended: () => !browser.targets().includes(target),
      close: () => browser.disconnect(),
    };
  } catch (error) {
    await browser.disconnect();
    throw error;
  }
}

/** The worker build the suites serve, rebuilt when it is missing or older than lib/webengine/. */
export async function ensureEngineBuild() {
  const worker = join(VENDOR, "worker.min.mjs");
  const built = existsSync(worker) ? statSync(worker).mtimeMs : 0;
  const sources = join(ROOT, "lib", "webengine");
  const newest = Math.max(...readdirSync(sources).map((name) => statSync(join(sources, name)).mtimeMs), statSync(join(ROOT, "scripts", "webengine.mjs")).mtimeMs);
  if (built > newest) return;
  await vendorWebEngine(ROOT);
}
const TYPES = { ".html": "text/html; charset=utf-8", ".mjs": "text/javascript", ".js": "text/javascript", ".wasm": "application/wasm", ".json": "application/json" };

/** The extension's Content-Security-Policy (wxt.config.ts), sent on every response when asked:
 *  the page and the worker then run under exactly the policy the offscreen document has. */
export const EXTENSION_CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; object-src 'self'; " +
  "connect-src 'self' http: https: file:; img-src 'self' data: blob:; font-src 'self' data:; style-src 'self' 'unsafe-inline'; " +
  "worker-src 'self'; frame-src 'self'; form-action 'none'; base-uri 'none'";

/** The engine's page: one worker, driven through window.engine from page.evaluate. */
const PAGE = `<!doctype html><meta charset="utf-8"><title>Anagram engine test</title><link rel="icon" href="data:,"><script type="module" src="/page.mjs"></script>`;
const PAGE_SCRIPT = `
const pending = new Map();
let sequence = 0;
let worker = null, ready = null, init = null, ending = false, idle = false;
// What lib/webengine/host.ts does with a worker that let the model go while idle: end it
// once nothing waits on it, and start the next one idle when a request comes.
const endIfIdle = () => {
  if (!ending || pending.size > 0 || !worker) return;
  worker.terminate();
  worker = null;
  ending = false;
  idle = true;
  window.engine.ended++;
};
const spawn = () => {
  worker = new Worker("/vendor/engine/worker.min.mjs", { type: "module" });
  ready = new Promise((resolve) => {
    worker.onmessage = (event) => {
      const message = event.data;
      if (message.type === "ready") resolve();
      else if (message.type === "reply") {
        const p = pending.get(message.reply.id); pending.delete(message.reply.id);
        if (!message.idle) ending = false;
        p?.(message.reply);
        endIfIdle();
      } else if (message.type === "idle") { ending = true; endIfIdle(); }
    };
  });
  worker.onerror = (event) => { window.__workerError = String(event.message || event); };
  worker.postMessage({ type: "init", ...init, idle });
  idle = false;
  return ready;
};
const send = async (id, request) => {
  if (!worker) await spawn();
  return new Promise((resolve) => { pending.set(id, resolve); worker.postMessage({ type: "request", request }); });
};
window.engine = {
  /** Workers ended while idle. */
  ended: 0,
  start(first) { init = first; ending = false; idle = false; return spawn(); },
  /** Terminate the worker, as lib/webengine/host.ts does; start() begins a fresh one. */
  stop() { worker?.terminate(); worker = null; pending.clear(); },
  request(op, payload = {}, id = "t-" + (++sequence)) { return send(id, { v: 1, id, op, payload }); },
  raw(request) { return send(request?.id ?? "protocol-error", request); },
  async until(predicate, timeoutMs = 600000) {
    const began = Date.now();
    for (;;) {
      const reply = await this.request("status");
      if (predicate(reply.data ?? {}, reply)) return reply;
      if (Date.now() - began > timeoutMs) throw new Error("timeout waiting for " + JSON.stringify(reply).slice(0, 500));
      await new Promise((r) => setTimeout(r, 250));
    }
  },
  gpu: async () => {
    try {
      const a = navigator.gpu ? await navigator.gpu.requestAdapter() : null;
      return a ? { vendor: a.info?.vendor, architecture: a.info?.architecture, maxStorageBufferBindingSize: a.limits.maxStorageBufferBindingSize } : null;
    } catch (e) { return { error: String(e?.message ?? e) }; }
  },
  isolated: () => crossOriginIsolated,
};
window.__ready = true;
`;

/**
 * Serve the engine's vendor assets and exact URL-to-file mappings. A supplied
 * model may share a directory with unrelated files. Keep those off the server.
 *
 * `csp` goes on every response; with `pageCsp` false only the worker's script carries it
 * (a dedicated worker takes its policy from its script's response), for a driver whose
 * page.evaluate is itself dynamic code under the page's policy (Firefox over BiDi).
 * `port` 0 takes any free one; a profile that keeps the model in OPFS between runs needs
 * the same one every time, since the origin, port included, is what OPFS is kept under.
 */
export async function serve(mounts = {}, { isolate = true, csp = EXTENSION_CSP, pageCsp = true, port = 0, models = false } = {}) {
  await ensureEngineBuild();
  const files = new Map(Object.entries(mounts));
  for (const name of readdirSync(VENDOR)) files.set(`/vendor/engine/${name}`, join(VENDOR, name));
  const requests = [];
  const server = createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") return res.writeHead(405).end();
    if (!req.url?.startsWith("/") || req.url.startsWith("//")) return res.writeHead(400).end();
    const url = URL.parse(req.url, "http://127.0.0.1");
    if (!url || url.origin !== "http://127.0.0.1") return res.writeHead(400).end();
    requests.push({ path: url.pathname, range: req.headers.range ?? null });
    const headers = { "Cache-Control": "no-store", "Cross-Origin-Resource-Policy": "same-origin" };
    if (isolate) Object.assign(headers, { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp" });
    if (csp && (pageCsp || url.pathname.startsWith("/vendor/engine/"))) headers["Content-Security-Policy"] = csp;
    if (url.pathname === "/" || url.pathname === "/index.html") {
      res.writeHead(200, { ...headers, "Content-Type": TYPES[".html"] });
      res.end(PAGE);
      return;
    }
    if (url.pathname === "/page.mjs") {
      res.writeHead(200, { ...headers, "Content-Type": TYPES[".mjs"] });
      res.end(PAGE_SCRIPT);
      return;
    }
    const file = files.get(url.pathname);
    if (!file || !existsSync(file) || statSync(file).isDirectory()) { res.writeHead(404, headers).end("not found"); return; }
    const size = statSync(file).size;
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    const type = TYPES[extname(file)] || "application/octet-stream";
    const options = { highWaterMark: 4 << 20 };
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start > end) return res.writeHead(416, { ...headers, "Content-Range": `bytes */${size}` }).end();
      res.writeHead(206, { ...headers, "Content-Type": type, "Content-Length": end - start + 1, "Content-Range": `bytes ${start}-${end}/${size}`, "Accept-Ranges": "bytes" });
      Object.assign(options, { start, end });
    } else {
      res.writeHead(200, { ...headers, "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes" });
    }
    if (req.method === "HEAD") return res.end();
    // pipeline closes the file on a cancelled request.
    pipeline(createReadStream(file, options), res, () => {});
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); });
  const base = `http://127.0.0.1:${server.address().port}`;
  if (models) serveModelFiles(server, base);
  return { base, requests, server, close: () => new Promise((resolve) => server.close(resolve)) };
}

/**
 * Peak memory of the browser's processes whose command line holds `substring` (a profile
 * directory), by kind, in GiB, through test/webengine/memwatch.py (phys_footprint, Metal
 * buffers included), from now until stop().
 */
export function watchMemory(substring) {
  const out = join(tmpdir(), `anagram-webengine-memory-${process.pid}-${++watches}.json`);
  const child = spawn("python3", [join(ROOT, "test", "webengine", "memwatch.py"), substring, out, "0.25"], { stdio: "ignore" });
  return {
    stop: async () => {
      child.kill("SIGTERM");
      await new Promise((resolve) => child.on("exit", resolve));
      try {
        const data = JSON.parse(readFileSync(out, "utf8"));
        rmSync(out, { force: true });
        const gib = (n) => +(n / 2 ** 30).toFixed(2);
        return { total: gib(data.total_phys_peak), ...Object.fromEntries(Object.entries(data.kinds).map(([k, v]) => [k, gib(v.phys)])) };
      } catch { return {}; }
    },
  };
}
let watches = 0;

/** A pin over files the server mounts, hashed by the caller (see pinOf). The one named
 *  lid.176.ftz stands for the package's copy, which the engine reads rather than downloads. */
export function pinFor(base, files) {
  const entry = (f, origin) => ({ name: f.name, size_bytes: f.size_bytes, sha256: f.sha256, url: `${origin}${f.path}` });
  return {
    files: files.filter((f) => f.name !== "lid.176.ftz").map(f => entry(f, MODEL_ORIGIN)),
    lid: entry(files.find((f) => f.name === "lid.176.ftz"), base),
    model: { id: "editlens_roberta-large", calibration: "editlens-4bucket-cosine(0.03,0.15)" },
    license: "CC-BY-NC-SA-4.0",
  };
}

/** The worker's init message against `base`. Unlike the extension's, it takes a software
 *  WebGPU adapter (SwiftShader, on a machine without a GPU) for a GPU, so the GPU path's
 *  kernels are still checked there. */
export function initFor(base, pin, version = "0.0.0-test") {
  const assets = { ort: `${base}/vendor/engine/ort.jspi.min.mjs`, mjs: `${base}/vendor/engine/ort-wasm-simd-threaded.jspi.mjs`, wasm: `${base}/vendor/engine/ort-wasm-simd-threaded.jspi.wasm` };
  return { pin, assets, version, softwareGpu: true };
}

async function openWorkerPage(base, run) {
  const { page } = run;
  const errors = [];
  page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") errors.push(m.text().slice(0, 500)); });
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 500)));
  try {
    const response = await page.goto(`${base}/`);
    if (!response?.ok()) throw new Error(`Test page returned HTTP ${response?.status()}`);
    await page.waitForFunction(() => window.__ready === true);
    return { ...run, errors };
  } catch (error) {
    await run.close();
    throw error;
  }
}

/**
 * A Chromium with a temporary profile (or the one given, kept for the caller to remove).
 * Headless by default; HEADED=1 opens a window. Returns the context, the page on `base`
 * and a close() that removes a profile it created.
 */
export async function launchChromium(base, { profile, headed = process.env.HEADED === "1", args = [] } = {}) {
  const dir = profile ?? mkdtempSync(join(tmpdir(), "anagram-webengine-"));
  const context = await chromium.launchPersistentContext(dir, {
    ...(process.env.ANAGRAM_CHROME ? { executablePath: process.env.ANAGRAM_CHROME } : { channel: "chromium" }),
    headless: !headed, ignoreHTTPSErrors: true, proxy: { server: base, bypass: "127.0.0.1,localhost" },
    args: ["--enable-unsafe-webgpu", "--ignore-gpu-blocklist", "--no-first-run", "--no-default-browser-check", ...args],
    env: { ...process.env, HOME: dir },
  });
  const page = context.pages()[0] ?? (await context.newPage());
  return openWorkerPage(base, {
    context, page, profile: dir,
    version: context.browser()?.version(),
    close: async ({ keepProfile = profile !== undefined } = {}) => {
      await context.close().catch(() => {});
      if (!keepProfile) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  });
}

/**
 * A Firefox binary driven over WebDriver BiDi through
 * puppeteer-core, with a temporary profile and HOME. `prefs` may turn WebGPU on.
 */
export async function launchFirefox(base, executablePath, { headed = process.env.HEADED === "1", prefs = {} } = {}) {
  const { launch } = await import("puppeteer-core");
  const dir = mkdtempSync(join(tmpdir(), "anagram-webengine-ff-"));
  const browser = await launch({
    browser: "firefox", protocol: "webDriverBiDi", executablePath, userDataDir: join(dir, "profile"), headless: !headed,
    ignoreDefaultArgs: ["--foreground"], defaultViewport: null, protocolTimeout: 0, acceptInsecureCerts: true,
    env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, ".config"), MOZ_CRASHREPORTER_DISABLE: "1" },
    extraPrefsFirefox: {
      "network.proxy.type": 1, "network.proxy.ssl": "127.0.0.1", "network.proxy.ssl_port": Number(new URL(base).port),
      "network.proxy.no_proxies_on": "localhost,127.0.0.1", "network.proxy.failover_direct": false,
      "browser.shell.checkDefaultBrowser": false, "datareporting.policy.dataSubmissionEnabled": false, "toolkit.telemetry.enabled": false,
      "app.update.enabled": false, "browser.aboutwelcome.enabled": false, ...prefs,
    },
  });
  const page = (await browser.pages())[0] ?? (await browser.newPage());
  return openWorkerPage(base, {
    page, profile: dir, version: await browser.version(),
    close: async () => { await browser.close().catch(() => {}); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); },
  });
}
