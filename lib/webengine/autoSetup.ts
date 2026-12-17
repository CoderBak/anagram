// lib/webengine/autoSetup.ts — the model's download, started by itself when the in-browser
// engine is the one in use.
//
// On a device with no choice (lib/device.ts) adding the extension is the whole of setup: the
// setup page, which opens on install, makes the in-browser engine the one in use and the
// background asks it for `models.download`; the page shows the download running, with Pause
// and Cancel. On a device with a choice the person's pick does the same, as asked. On an
// update the background does it when the in-browser engine is in use and a download was
// under way, or the model is not there and nobody chose otherwise. What
// the person chose is in the engine's state file, read here from the extension's storage
// before the engine is started (starting it would load a model that is there): never after
// Cancel or Delete model files, a pause, a failed download or a stopped engine. A plain
// browser restart fires no onInstalled, so it starts nothing; a download the browser closed
// on carries on when the engine next starts, as it always has. Nor does it start while the
// browser asks sites to save data, or when the storage estimate leaves too little room: the
// setup page then offers Set up and says why (lib/ui/inBrowserEngine.ts).
import { restoreRelease, validRelease, type DetectorRelease } from "../detectorReleases";
import { roomShort } from "../backend/engineSetup";
import type { NativeReply } from "../backend/nativeProtocol";
import { pinnedFiles, type ModelTier } from "./pin";
import { DIRECTORY } from "./storage";

/** lib/webengine/engine.ts's state file: what the engine saved about the download. */
const STATE_FILE = "state.json";
/** How long the setup page waits for the engine to take the request before it opens anyway. */
const OPEN_AFTER_MS = 10_000;

/** The part of the engine's saved state that says what the person chose. */
export interface SavedSetup {
  release?: DetectorRelease;
  pending_release?: DetectorRelease;
  download_paused?: boolean;
  download_failed?: boolean;
  engine_stopped?: boolean;
  models_deleted?: boolean;
  /** The pinned hashes of the files verified so far, by name. */
  verified?: Record<string, string>;
}

/** Why the download did not start by itself. */
export type Skipped = "not_wanted" | "save_data" | "no_room" | "unreadable";

/**
 * Whether the saved state lets the download start by itself: some pinned file is not there
 * yet (nothing downloaded, or a download under way), and the person neither cancelled nor
 * deleted it, paused it, left a failed one or stopped the engine. No state file is a fresh
 * install.
 */
export function wantsDownload(saved: SavedSetup | null, files: ReadonlyArray<{ name: string; sha256: string }> = pinnedFiles()): boolean {
  if (!saved) return true;
  if (saved.models_deleted || saved.download_paused || saved.download_failed || saved.engine_stopped) return false;
  return files.some((f) => saved.verified?.[f.name] !== f.sha256);
}

/** Save-Data first, then room: what keeps a wanted download from starting by itself. */
export function blockedBy(env: { saveData?: boolean; quota?: number; usage?: number }, needed: number): "save_data" | "no_room" | null {
  if (env.saveData === true) return "save_data";
  return roomShort(env, needed) !== null ? "no_room" : null;
}

/** Inventory the files independently of the state. Settings must still offer cleanup
 *  when an interrupted write left the state file unreadable. */
async function inventory() {
  let dir: FileSystemDirectoryHandle;
  let state: FileSystemFileHandle | undefined;
  const sizes: Record<string, number> = {};
  try {
    dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(DIRECTORY);
  } catch (error) {
    if ((error as { name?: string }).name === "NotFoundError") return { state, sizes };
    throw error;
  }
  for await (const [name, handle] of (dir as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
    if (handle.kind !== "file") continue;
    const file = handle as FileSystemFileHandle;
    if (name === STATE_FILE) state = file;
    else sizes[name] = (await file.getFile()).size;
  }
  return { state, sizes };
}

/** Missing state means a fresh install. Invalid state must block automatic setup. */
async function readSaved() {
  const { state, sizes } = await inventory();
  if (!state) return { saved: null, sizes };
  const value: unknown = JSON.parse(await (await state.getFile()).text());
  if (!value || typeof value !== "object" || Array.isArray(value)) return "unreadable";
  const saved = value as SavedSetup;
  if (saved.release !== undefined) saved.release = restoreRelease(saved.release);
  if (saved.pending_release !== undefined) saved.pending_release = restoreRelease(saved.pending_release);
  return { saved, sizes };
}

/** Remove the engine's directory, its model files and its state, as if it had never been set
 *  up. Only while the engine is not running (lib/webengine/client.ts closeWebEngine). */
export async function deleteEngineFiles(): Promise<void> {
  const root = await navigator.storage.getDirectory();
  try { await root.removeEntry(DIRECTORY, { recursive: true }); }
  catch (error) { if ((error as { name?: string }).name !== "NotFoundError") throw error; }
}

/** The bytes of the engine's model files and downloads, read without starting it; 0 when unreadable. */
export async function storedModelBytes(): Promise<number> {
  try {
    const { sizes } = await inventory();
    return Object.values(sizes).reduce((total, size) => total + size, 0);
  } catch { return 0; }
}

/**
 * On install or update: start the model's download when it is wanted and nothing stands in
 * the way. Resolves once the engine has taken the request, or after OPEN_AFTER_MS, with
 * "started" or why not; never rejects.
 */
export async function startSetupByItself(request: (op: "models.download" | "models.select", payload?: {release: DetectorRelease}) => Promise<NativeReply>, { asked = false, tier = "fp32", release, explicitRelease = false }: { asked?: boolean; tier?: ModelTier; release?: DetectorRelease; explicitRelease?: boolean } = {}):
  Promise<"started" | "unavailable" | Skipped> {
  try {
    const read = await readSaved();
    if (read === "unreadable") return "unreadable";
    // Asked for (the person picked the engine): whatever they chose before, and whatever the
    // browser says about saving data. Room is still room.
    const saved = read.saved?.pending_release ?? read.saved?.release;
    const switchRelease = explicitRelease && release && saved && release.revision !== saved.revision;
    const selection = switchRelease ? release : saved ?? release;
    if (selection && !validRelease(selection)) return "unreadable";
    const files = pinnedFiles(tier, selection);
    if (!asked && read.saved?.verified?.["model.onnx"] && !selection) return "not_wanted";
    if (!asked && !wantsDownload(read.saved, files)) return "not_wanted";
    const needed = files.reduce((n,f) => {
      if(read.saved?.verified?.[f.name] === f.sha256 && read.sizes[f.name] === f.size_bytes) return n;
      const partial=read.sizes[f.name+".part"] ?? 0;
      return n+f.size_bytes-(partial<=f.size_bytes ? partial : 0);
    },0);
    let estimate: { quota?: number; usage?: number } = {};
    try { estimate = await navigator.storage.estimate(); } catch { /* no estimate: room is not known to be short */ }
    const connection = (navigator as { connection?: { saveData?: boolean } }).connection;
    const blocked = blockedBy({ saveData: !asked && connection?.saveData, ...estimate }, needed);
    if (blocked) return blocked;
    const operation = switchRelease ? request("models.select", {release}) : request("models.download");
    const taken = operation.then(reply => reply.ok ? "started" as const : "unavailable" as const, () => "unavailable" as const);
    return await Promise.race([taken, new Promise<"started">((resolve) => setTimeout(() => resolve("started"), OPEN_AFTER_MS))]);
  } catch {
    return "unreadable";
  }
}
