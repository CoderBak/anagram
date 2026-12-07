import { sendDocumentMessage } from "../access/session";
import { ACTIONS, type BackendStatus } from "../messaging/protocol";
import type {ModelInfo} from "../contract";
import {fittedModel} from "../fitted/release";
import { modelText } from "../dom/text";
import { fitsWithoutCounting, readDetectorPassages, readInWindows, type Readable, type ScoreBlocks, type CountTokens } from "./windows";

async function activeCalibration(): Promise<ModelInfo | undefined> {
  const status = await sendDocumentMessage({ action: ACTIONS.GET_BACKEND_STATUS }) as BackendStatus | undefined;
  return status?.model ?? undefined;
}

/** The health read is cached in the background and never wakes an idle model. An engine
 * whose identity was lost on restart can identify itself with its first real result. */
export async function readParagraphs(items: Readable[], score: ScoreBlocks, count: CountTokens,
  calibration: () => Promise<ModelInfo | string | undefined> = activeCalibration) {
  if (items.every(item => !item.text.includes("\n\n") && modelText(item.text)===item.text && fitsWithoutCounting(item.text))) return readInWindows(items, score, count);
  const current = await calibration().catch(() => undefined);
  const fitted = typeof current === "object" && fittedModel(current);
  const format = typeof current === "object" ? current.calibration : current;
  const detector = !format || format === "none" || format === "anagram-detector/1";
  const read = () => readDetectorPassages(items, score, fitted);
  const legacy = () => readInWindows(items, score, count);
  const result = await (detector ? read() : legacy());
  // The user may switch models between the health read and the first score.
  for (const parts of result.values()) {
    if (!fitted && parts.some(({result})=>!!result.preprocessing))
      return readDetectorPassages(items,score,true);
    if (fitted && parts.some(({result})=>!result.degraded && !result.preprocessing))
      return parts.some(({result})=>result.probs.length!==3) ? legacy() : readDetectorPassages(items,score);
    if (parts.some(({ result: r }) => !r.degraded && !r.unsupported && (r.probs.length === 3) !== detector))
      return detector ? legacy() : read();
  }
  return result;
}
