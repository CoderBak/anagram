// test/webengine/model-server.mjs — Hugging Face, on this machine.
//
// The in-browser engine downloads from the exact addresses it pins (lib/webengine/pin.ts): the
// detector release files on huggingface.co. Its language identifier ships in the
// package, so nothing else is fetched. A suite that drives setup cannot hand the engine
// other addresses, so the browser is pointed here instead: Chromium resolves Hugging Face's
// names to this HTTPS server (`--host-resolver-rules`, every other name to nothing) and
// accepts its throwaway certificate (`--ignore-certificate-errors`); nothing leaves the
// machine. The extension holds no permission for the host, so the browser enforces CORS, and
// the server answers as Hugging Face does: huggingface.co echoes the request's Origin and
// exposes Content-Range, answers the preflight a Range header may bring, and redirects the
// model, a large file, to its CDN under hf.co, which answers any origin (`*`, the redirected
// request's origin being opaque). With HTTP Range, and with what a test sets:
//
//   files      each pinned file's bytes: a path (the real files, verified by the engine) or a
//              size of zeros (a download that is paused or failed long before it could verify)
//   pin        offer this real detector via the catalogue (needs matching files)
//   rate       bytes per second, so a test can pause mid-download
//   status     answer every request with this status instead
//   cutAfter   drop the connection after this many bytes of a response
//
//   const server = await modelServer({ rate: 40e6 });
//   chromium.launchPersistentContext(dir, { args: [...server.args] });
//   server.set({ status: 404 }); server.requests; await server.close();
import https from "node:https";
import { createHash } from "node:crypto";
import metadata from "../fixtures/webengine/catalog.json" with { type: "json" };
import { execFileSync } from "node:child_process";
import { createReadStream, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import release from "../../anagramd/detector-release.json" with { type: "json" };

const HF = "huggingface.co";
export const MODEL_ORIGIN = `https://${HF}`;
const CDN = "us.aws.cdn.hf.co";
export const WEIGHTS = release.files.toSorted((a, b) => b.size_bytes - a.size_bytes)[0].path;
export const PINNED = Object.fromEntries(release.files.map(({ path, size_bytes }) => [path, {
  host: HF,
  path: `/${release.repository}/resolve/${release.revision}/${path.split("/").map(encodeURIComponent).join("/")}`,
  ...(path === WEIGHTS && { cdn: `/xet-bridge-us/anagram-test/${path}` }),
  size: size_bytes,
}]));
export const DOWNLOAD_BYTES = release.files.reduce((total, file) => total + file.size_bytes, 0);

/**
 * Chromium's switch that sends Hugging Face nowhere. A fresh profile on a device with no
 * choice starts the model's download by itself (lib/webengine/autoSetup.ts): a suite that is
 * not about the download passes this, and the download fails on a name that does not resolve.
 */
export const NO_MODEL_HOSTS = `--host-resolver-rules=MAP ${HF} ~NOTFOUND, MAP *.hf.co ~NOTFOUND`;

/**
 * Cancel what a fresh profile's install started, as Cancel does, through the extension's
 * Settings page: the engine is then not set up and stays so. Waits for the engine to have
 * taken the automatic start first, or for it not to come.
 */
export async function cancelAutoSetup(context, extId) {
  const page = await context.newPage();
  try {
    await page.goto(`chrome-extension://${extId}/options.html`);
    const request = (op, payload = {}) => page.evaluate(([op, payload]) => chrome.runtime.sendMessage({ action: "anagram.nativeRequest", op, payload }), [op, payload]);
    for (let i = 0; i < 60; i++) {
      const reply = await request("status").catch(() => null);
      if (["running", "failed"].includes(reply?.data?.download?.status)) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    const reply = await request("models.delete", { confirm: true });
    if (reply?.data?.state !== "needs_models") throw new Error(`the automatic download did not cancel: ${JSON.stringify(reply).slice(0, 300)}`);
  } finally {
    await page.close();
  }
}

/** The real files where the other suites find them, when they are all there. */
export function realFiles(kit = process.env.ANAGRAM_MODELKIT, pin = release) {
  if (!kit || pin.repository !== release.repository || pin.files?.length !== release.files.length) return null;
  // Resolve only paths from the bundled manifest, including for a different release.
  const files = Object.fromEntries(Object.keys(PINNED).map((name) => [name, join(kit, name)]));
  for (const [name, path] of Object.entries(files)) {
    const expected = pin.files.find(file => file.path === name);
    try { if (statSync(path).size !== expected?.size_bytes) return null; } catch { return null; }
  }
  return files;
}

/** Explicit real-engine runs need a complete, local release. The extension
 * verifies every hash as it installs the files through the regular downloader. */
export function localDetector() {
  const pin = process.env.ANAGRAM_TEST_DETECTOR_PIN
    ? JSON.parse(readFileSync(process.env.ANAGRAM_TEST_DETECTOR_PIN, "utf8")) : release;
  const files = realFiles(process.env.ANAGRAM_TEST_DETECTOR_DIR, pin);
  if (process.env.CI || !files)
    throw new Error(`Run locally with ANAGRAM_TEST_DETECTOR_DIR pointing to a complete snapshot of ${pin.release} (${pin.revision})`);
  return { pin, files };
}

/** A self-signed certificate for Hugging Face's names, made with openssl for this run. */
function certificate() {
  const dir = mkdtempSync(join(tmpdir(), "anagram-model-cert-"));
  try {
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", `/CN=${HF}`,
      "-addext", `subjectAltName=DNS:${HF},DNS:*.hf.co,DNS:${CDN}`,
      "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem")], { stdio: "ignore" });
    return { key: readFileSync(join(dir, "key.pem")), cert: readFileSync(join(dir, "cert.pem")) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The standalone worker tests mount their own model files. Let the browser
 * request them at a normal HTTPS model URL. Terminate TLS here and serve the
 * mounted files locally. No request is ever forwarded to a remote address. */
export function serveModelFiles(server, origin) {
  const hub = https.createServer(certificate(), (req, res) => {
    if (req.headers.host !== HF || req.headers.origin !== origin) return res.writeHead(403).end();
    for (const [name, value] of Object.entries(cors(HF, origin))) res.setHeader(name, value);
    if (req.method === "OPTIONS") return res.writeHead(204, {
      "Access-Control-Allow-Headers": "Range, If-Range", "Access-Control-Allow-Methods": "GET",
    }).end();
    server.emit("request", req, res);
  });
  server.on("connect", (req, socket, head) => {
    if (req.url !== HF + ":443") return socket.destroy();
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) socket.unshift(head);
    hub.emit("connection", socket);
  });
}

/** Hugging Face's CORS answer: the hub echoes the origin and lists what it exposes; its CDN answers anyone. */
function cors(host, origin) {
  return host === HF
    ? { "Access-Control-Allow-Origin": origin ?? "*", "Vary": "Origin, Accept", "Access-Control-Expose-Headers": "ETag,Link,Accept-Ranges,Content-Range,X-Linked-Size" }
    : { "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "*" };
}

// Serve a real snapshot's manifest or a synthetic release for partial transfers.
// Only the latter pads JSON to the bundled sizes. Every completed file must
// pass verification, and a partial weights stream can never be a usable model.
function releaseCatalog(pin) {
  const sha = pin?.revision ?? createHash("sha256").update(JSON.stringify(metadata)).digest("hex").slice(0, 40);
  const entries = {};
  const siblings = (pin ?? release).files.map(({ path, size_bytes: size, sha256 }) => {
    let data;
    if (!pin && path !== WEIGHTS) {
      data = Object.hasOwn(metadata, path)
        ? Buffer.from(JSON.stringify(metadata[path]).padEnd(size)) : Buffer.alloc(size);
      sha256 = createHash("sha256").update(data).digest("hex");
    }
    const file = PINNED[path];
    entries[path] = { ...file, path: file.path.replace(release.revision, sha), size, data };
    return { rfilename: path, size, lfs: { sha256 } };
  });
  const api = `/api/models/${release.repository}`;
  const refs = { branches: [{ name: pin?.release ?? metadata["config.json"].release_id, targetCommit: sha }] };
  const revision = { kind: "revision", body: { sha, siblings } };
  return { entries, api: new Map([
    [api + "/refs", { kind: "refs", body: refs }],
    [api + "/revision/default", revision],
    [api + "/revision/" + sha, revision],
  ]) };
}

export async function modelServer(options = {}) {
  let opts = { files: {}, rate: 0, status: 0, cutAfter: 0, ...options };
  const requests = [];
  const sockets = new Set();
  const catalogue = options.files && !options.pin ? null : releaseCatalog(options.pin);
  const entries = Object.entries(catalogue?.entries ?? PINNED);
  const server = https.createServer(certificate(), (req, res) => {
    const host = (req.headers.host ?? "").split(":")[0];
    const url = new URL(req.url, `https://${host}`);
    const origin = req.headers.origin ?? null;
    // The preflight a request with Range may bring: allowed, as Hugging Face allows it.
    if (req.method === "OPTIONS") {
      requests.push({ host, path: url.pathname, file: null, range: null, origin, preflight: true });
      res.writeHead(200, { ...cors(host, origin), "Access-Control-Allow-Methods": "GET", "Access-Control-Allow-Headers": "range", "Access-Control-Max-Age": "86400" }).end();
      return;
    }
    const entry = entries.find(([, f]) => (host === f.host && f.path === url.pathname) || (host === CDN && f.cdn === url.pathname));
    const api = host === HF && catalogue?.api.get(url.pathname);
    const file = entry?.[0] ?? null;
    const catalog = api?.kind ?? (Object.hasOwn(metadata, file) ? "metadata" : null);
    requests.push({ host, path: url.pathname, file, range: req.headers.range ?? null, origin, catalog });
    const headers = { "Cache-Control": "no-store", ...cors(host, origin) };
    if (api) { res.writeHead(200, { ...headers, "Content-Type": "application/json" }).end(JSON.stringify(api.body)); return; }
    if (!entry) { res.writeHead(404, headers).end(); return; }
    if (opts.status) { res.writeHead(opts.status, headers).end(); return; }
    const [name, pinned] = entry;
    // The hub sends a large file on to its CDN.
    if (host === HF && pinned.cdn) { res.writeHead(302, { ...headers, Location: `https://${CDN}${pinned.cdn}?expires=${Date.now() + 3600e3}` }).end(); return; }
    const source = opts.files[name] ?? pinned.size;
    const total = typeof source === "string" ? statSync(source).size : source;
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    const start = range ? Number(range[1]) : 0;
    const end = range && range[2] ? Number(range[2]) : total - 1;
    res.writeHead(range ? 206 : 200, {
      ...headers, "Content-Type": "application/octet-stream", "Accept-Ranges": "bytes", "Content-Length": end - start + 1,
      ...(opts.etag && name === WEIGHTS ? { ETag: opts.etag } : {}),
      ...(range ? { "Content-Range": `bytes ${start}-${end}/${total}` } : {}),
    });
    if (pinned.data) { res.end(pinned.data.subarray(start, end + 1)); return; }
    const chunks = typeof source === "string" ? createReadStream(source, { start, end, highWaterMark: 1 << 20 }) : zeros(end - start + 1);
    void pump(chunks, res);
  });
  server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });

  /** `n` bytes of zeros, a megabyte at a time. */
  async function* zeros(n) {
    const block = Buffer.alloc(1 << 20);
    for (let left = n; left > 0; left -= block.length) yield left >= block.length ? block : block.subarray(0, left);
  }

  /** Stream `chunks` into the response at the set rate, dropping the connection where told. */
  async function pump(chunks, res) {
    let sent = 0;
    const began = Date.now();
    try {
      for await (let chunk of chunks) {
        if (res.destroyed) return;
        if (opts.cutAfter && sent + chunk.length > opts.cutAfter) {
          chunk = chunk.subarray(0, Math.max(0, opts.cutAfter - sent));
          if (chunk.length) res.write(chunk);
          res.destroy();
          return;
        }
        if (!res.write(chunk)) {
          await new Promise((resolve) => {
            const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
            res.on("drain", done); res.on("close", done);
          });
        }
        sent += chunk.length;
        if (opts.rate) {
          const due = began + (sent / opts.rate) * 1000;
          if (due > Date.now()) await new Promise((resolve) => setTimeout(resolve, due - Date.now()));
        }
      }
      res.end();
    } catch { res.destroy(); }
  }

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const map = [HF, "*.hf.co"].map((h) => `MAP ${h} 127.0.0.1:${port}`);
  return {
    port, requests,
    /** Chromium's switches that send Hugging Face here, and every other name nowhere. */
    args: [`--host-resolver-rules=${[...map, "MAP * ~NOTFOUND", "EXCLUDE localhost"].join(", ")}`, "--ignore-certificate-errors"],
    set(change) { opts = { ...opts, ...change }; },
    /** Drop every open connection, as a network that went away does. */
    drop() { for (const socket of sockets) socket.destroy(); },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}
