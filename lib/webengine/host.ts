// lib/webengine/host.ts — the engine's worker, seen as a port.
//
// lib/backend/nativeTransport.ts multiplexes requests over anything with a native port's
// four members (postMessage, disconnect, onMessage, onDisconnect). EngineHost is that
// for the worker: it starts vendor/engine/worker.min.mjs, sends it the initial message
// with the pin and the runtime's URLs, queues requests until the engine says it is up,
// and turns a crashed worker into a disconnect, after which the next request starts a
// fresh one. A worker that has let the model go while idle is ended quietly once no
// request waits on it and its last reply says it is still idle: that is the only way to
// give its WebAssembly memory back. The next request starts a fresh one that knows it is
// idle. It imports no extension API either; the caller hands it the URLs.
import type { NativePort } from "../backend/portTransport";
import { isRecord } from "../backend/nativeProtocol";
import { fail, isScoreCancellation, LOAD_WAIT_MS } from "./protocol";
import type { WorkerInit, WorkerMessage, WorkerReply } from "./worker";

// A forward pass gets two ordinary 30 s transport intervals. Waiting for a turn
// or loading the model consumes none of this time. The clock runs outside WASM.
const PASS_TIMEOUT_MS = 60_000;

type Init = Omit<WorkerInit, "type">;
export interface HostOptions {
  /** The worker script's URL. */
  workerUrl: string;
  /** What the worker is told first; a function where it has to be read (the chosen tier is in storage). */
  init: Init | (() => Init | Promise<Init>);
}

export class EngineHost implements NativePort {
  private worker: Worker | null = null;
  private ready = false;
  private startupTimer?: ReturnType<typeof setTimeout>;
  private watchdog?: ReturnType<typeof setTimeout>;
  private queue: Extract<WorkerMessage, { type: "request" }>[] = [];
  /** Requests the current worker has not answered yet: every request gets one reply. */
  private unanswered = 0;
  /** The worker said it let the model go while idle: end it when nothing waits on it. */
  private ending = false;
  /** The last worker was ended while idle: the next one starts so. */
  private idle = false;
  private idleSnapshot?: WorkerInit["idleSnapshot"];
  private readonly messageListeners = new Set<(value: unknown) => void>();
  private readonly disconnectListeners = new Set<() => void>();
  error?: { message?: string };

  constructor(private readonly options: HostOptions) {}

  readonly onMessage = { addListener: (fn: (value: unknown) => void): void => { this.messageListeners.add(fn); } };
  readonly onDisconnect = { addListener: (fn: () => void): void => { this.disconnectListeners.add(fn); } };

  /** Whether a worker is running. */
  get running(): boolean { return this.worker !== null; }

  private watch(worker: Worker, timeout: number, message: string): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      if (this.worker !== worker) return;
      this.error = { message };
      this.disconnect();
    }, timeout);
  }

  private start(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(this.options.workerUrl, { type: "module", name: "anagram-engine" });
    this.worker = worker;
    this.error = undefined;
    this.ready = false;
    this.startupTimer = this.watch(worker, LOAD_WAIT_MS, "The engine worker timed out during startup");
    worker.onmessage = (event: MessageEvent<WorkerReply>) => {
      if (this.worker !== worker) return;
      const message = event.data;
      if (message.type === "failed") {
        this.error = { message: message.message };
        this.disconnect();
      } else if (message.type === "ready") {
        clearTimeout(this.startupTimer);
        this.ready = true;
        const queued = this.queue;
        this.queue = [];
        for (const message of queued) worker.postMessage(message);
      } else if (message.type === "modelLoad") {
        clearTimeout(this.watchdog);
        if (message.running) this.watchdog = this.watch(worker, LOAD_WAIT_MS, "The engine worker timed out loading the model");
      } else if (message.type === "passStarted") {
        clearTimeout(this.watchdog);
        this.watchdog = this.watch(worker, PASS_TIMEOUT_MS, "The engine worker timed out during inference");
      } else if (message.type === "scoreProgress") {
        clearTimeout(this.watchdog);
        for (const listener of this.messageListeners) listener(message);
      } else if (message.type === "reply") {
        this.unanswered--;
        if (!message.idle) this.ending = false;
        for (const listener of this.messageListeners) listener(message.reply);
        this.endIfIdle(worker);
      } else if (message.type === "idle") {
        this.idleSnapshot = message.snapshot;
        this.ending = true;
        this.endIfIdle(worker);
      }
    };
    worker.onerror = (event) => {
      if (this.worker !== worker) return;
      this.error = { message: event.message || "The engine worker failed" };
      this.disconnect();
    };
    const idle = this.idle;
    const idleSnapshot = idle ? this.idleSnapshot : undefined;
    this.idleSnapshot = undefined;
    this.idle = false;
    const given = typeof this.options.init === "function" ? this.options.init() : this.options.init;
    const send = (init: Init): void => { if (this.worker === worker) worker.postMessage({ type: "init", ...init, idle, idleSnapshot } satisfies WorkerInit); };
    if (given instanceof Promise) void given.then(send, () => {
      if (this.worker === worker) this.disconnect();
    });
    else send(given);
    return worker;
  }

  private endIfIdle(worker: Worker): void {
    if (!this.ending || this.worker !== worker || this.unanswered > 0 || this.queue.length > 0) return;
    this.worker = null;
    this.ready = false;
    this.ending = false;
    this.idle = true;
    worker.terminate();
  }

  postMessage(message: unknown): void {
    if (isScoreCancellation(message)) {
      if (this.ready) this.worker?.postMessage(message);
      else {
        const at = this.queue.findIndex(({ request }) =>
          isRecord(request) && request.op === "score" && request.id === message.id);
        if (at >= 0) {
          this.queue.splice(at, 1);
          this.unanswered--;
          const reply = fail(message.id, "cancelled", "Score cancelled", 409);
          for (const listener of this.messageListeners) listener(reply);
        }
      }
      return;
    }
    const worker = this.start();
    this.unanswered++;
    const envelope = { type: "request" as const, request: message };
    if (this.ready) worker.postMessage(envelope);
    else this.queue.push(envelope);
  }

  /** Stop the worker; pending requests are the transport's to reject. */
  disconnect(): void {
    clearTimeout(this.startupTimer);
    clearTimeout(this.watchdog);
    const worker = this.worker;
    this.worker = null;
    this.ready = false;
    this.queue = [];
    this.unanswered = 0;
    this.ending = false;
    this.idleSnapshot = undefined;
    worker?.terminate();
    if (worker) for (const listener of this.disconnectListeners) listener();
  }
}
