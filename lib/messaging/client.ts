import { documentSessionId, sendScoringMessage } from "../access/session";
// lib/messaging/client.ts — content→SW client.
import { browser } from "#imports";
import { CONTRACT_LIMITS, modelDim, type ModelInfo, type ScoreBatchRequest, type ScoreResult, type TokenCounts } from "../contract";
import { ACTIONS } from "./protocol";
import type { CountTokensMessage, CountTokensReply, ScoreBatchMessage, ScoreBatchReply } from "./protocol";

/**
 * False once this content script's extension context has been invalidated
 * (extension reloaded/updated while the tab stayed open). Every runtime/storage
 * API throws from then on — callers use this to freeze quietly instead of
 * spamming "Extension context invalidated" into the page console.
 */
export function contextAlive(): boolean {
  try {
    return typeof browser.runtime?.id === "string";
  } catch {
    return false;
  }
}

export interface ScoreReply {
  results: ScoreResult[];
  /** Snapshot belonging to these results, never another concurrent request's model. */
  model?: ModelInfo;
  /** "down": the daemon is not answering; "unreachable": the worker itself did not answer;
   *  "refused": the worker turned the request down and would turn it down again. */
  backend: "up" | "down" | "unreachable" | "refused";
}

/** What the worker answers a message it will not take (entrypoints/background.ts). */
interface Refusal {
  ok: false;
  error?: string;
}

function refusalBackend(reply: Refusal): ScoreReply["backend"] {
  return reply.error === "invalid_request" || reply.error === "forbidden" ? "refused" : "unreachable";
}

/**
 * The session layer reconnects a restarted worker before dispatch. Retry a transport
 * exception once, but never resend a malformed request or an actual denial of access.
 */
export async function requestScores(req: ScoreBatchRequest, signal?: AbortSignal): Promise<ScoreReply> {
  const message: ScoreBatchMessage = { action: ACTIONS.SCORE_BATCH, req };
  const session = documentSessionId();
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted || session !== documentSessionId()) return { results: [], backend: "unreachable" };
    try {
      const reply = (await sendScoringMessage(message, signal)) as
        | ScoreBatchReply
        | Refusal
        | undefined;
      if (reply && "ok" in reply) return { results: [], backend: refusalBackend(reply) };
      const model = reply?.model && reply.backend === "up" ? { ...reply.model } : undefined;
      // A real verdict without its producer cannot be safely cached or combined.
      if (!model && reply?.results?.some((result) => !result.degraded))
        return { results: [], backend: "unreachable" };
      return { results: reply?.results ?? [], backend: reply?.backend ?? "unreachable", ...(model ? {model} : {}) };
    } catch {
      /* the transport failed: retried below */
    }
    if (attempt >= 1 || signal?.aborted || session !== documentSessionId()) return { results: [], backend: "unreachable" };
    await new Promise((r) => setTimeout(r, 300));
  }
}

/** Most texts and characters one count request carries: what the worker takes. */
const { token_texts: COUNT_TEXTS, token_chars: COUNT_CHARS } = CONTRACT_LIMITS;

/** Counts for every text, or null, and what the answer says about the engine — in the
 *  terms of a score reply, so a page meets a stopped engine the same way either way. */
export interface CountReply {
  counts: TokenCounts | null;
  backend: ScoreReply["backend"];
}

/**
 * How many model tokens each text is, alone and following a space, asked of the engine
 * through the worker in requests the worker takes, one after another. Null counts when any
 * of them went unanswered; the text is then Unavailable, like one whose score failed.
 */
export async function requestTokenCounts(texts: string[], expectedModel?: ModelInfo, signal?: AbortSignal): Promise<CountReply> {
  const counts: TokenCounts = { alone: [], following: [] };
  for (let at = 0; at < texts.length; ) {
    let end = at;
    let chars = 0;
    while (end < texts.length && end - at < COUNT_TEXTS && (end === at || chars + texts[end]!.length <= COUNT_CHARS)) {
      chars += texts[end]!.length;
      end++;
    }
    const slice = texts.slice(at, end);
    const message: CountTokensMessage = { action: ACTIONS.COUNT_TOKENS, texts: slice };
    try {
      const reply = (await sendScoringMessage(message, signal)) as CountTokensReply | Refusal | undefined;
      if (reply && "ok" in reply) return { counts: null, backend: refusalBackend(reply) };
      const got = reply?.counts;
      if (!got || !Array.isArray(got.alone) || !Array.isArray(got.following) ||
        got.alone.length !== slice.length || got.following.length !== slice.length)
        return { counts: null, backend: reply?.backend === "down" ? "down" : reply ? "up" : "unreachable" };
      if (expectedModel && (!reply?.model || modelDim(reply.model) !== modelDim(expectedModel))) return { counts: null, backend: "up" };
      if (at && counts.window !== got.window) return { counts: null, backend: "up" };
      counts.window = got.window;
      counts.alone.push(...got.alone);
      counts.following.push(...got.following);
    } catch {
      return { counts: null, backend: "unreachable" };
    }
    at = end;
  }
  return { counts, backend: "up" };
}
