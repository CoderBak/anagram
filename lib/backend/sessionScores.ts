// A bounded session cache shared by worker lifetimes. A bucket can hold four
// distinct verdicts. Its rows contain only signed keys and compact model output.
import { browser } from "#imports";
import { signedScoreKeys } from "./scoreCacheKeys";
import type { Stored } from "./swCache";

const PREFIX = "anagram:session-score:2:";
const BUCKETS = 512;
const WAYS = 4;
const BUCKET_BYTES = 6144;
const keys = Array.from({length: BUCKETS}, (_, i) => PREFIX + i);
const encoder = new TextEncoder();
type Packed = Omit<Stored, "sl"> & {labels?: string; length?: number};
function slot(key: string): string {
  const bytes = atob(key);
  return keys[((bytes.charCodeAt(0) << 8) | bytes.charCodeAt(1)) & (BUCKETS - 1)]!;
}

function pack(row: Stored, key: string): Packed {
  const {sl, ...rest} = row;
  if (!sl) return {...rest, key};
  const bytes = new Uint8Array(Math.ceil(sl.length / 4));
  for (let i = 0; i < sl.length; i++) bytes[i >> 2]! |= sl[i]! << ((i % 4) * 2);
  return {...rest, key, labels: btoa(Array.from(bytes, b => String.fromCharCode(b)).join("")), length: sl.length};
}
function unpack(row: Packed, key: string): Stored {
  const {labels, length, ...rest} = row;
  if (labels === undefined) return {...rest, key};
  const bytes = atob(labels);
  if (length === undefined || !Number.isSafeInteger(length) || length < 0 || Math.ceil(length / 4) !== bytes.length)
    throw new Error("Invalid cached sentence labels");
  return {...rest, key, sl: Array.from({length}, (_, i) => (bytes.charCodeAt(i >> 2) >> ((i % 4) * 2)) & 3)};
}

export const sessionScores = {
  get available(): boolean { return !!browser.storage.session; },
  async get(wanted: string[]): Promise<Array<Stored | undefined>> {
    const area = browser.storage.session;
    if (!area) return wanted.map(() => undefined);
    const signed = await signedScoreKeys(wanted);
    const buckets = await area.get([...new Set(signed.map(slot))]);
    return signed.map((key, i) => {
      const rows = buckets?.[slot(key)] as Packed[] | undefined;
      const row = rows?.find(r => r.key === key);
      return row && unpack(row, wanted[i]!);
    });
  },
  // swCache serializes these read/modify/write batches with clears and mode changes.
  async put(batch: Stored[]): Promise<boolean> {
    const area = browser.storage.session;
    if (!area) return false;
    const signed = await signedScoreKeys(batch.map(row => row.key));
    const buckets = await area.get([...new Set(signed.map(slot))]) as Record<string, Packed[]>;
    const changed: Record<string, Packed[]> = {};
    for (const [i, row] of batch.entries()) {
      const key = signed[i]!, bucket = slot(key);
      const next = pack(row, key);
      if (encoder.encode(JSON.stringify(next)).length + 2 > BUCKET_BYTES) continue;
      const entries = (buckets[bucket] ?? []).filter(r => r.key !== key);
      entries.push(next);
      while (entries.length > WAYS || encoder.encode(JSON.stringify(entries)).length > BUCKET_BYTES) entries.shift();
      changed[bucket] = buckets[bucket] = entries;
    }
    if (Object.keys(changed).length) await area.set(changed);
    return true;
  },
  async keysSince(cutoff: number): Promise<string[]> {
    const rows = await browser.storage.session?.get(keys);
    return (Object.values(rows ?? {}) as Packed[][]).filter(Array.isArray).flat().filter(row => row.t >= cutoff).map(row => row.key);
  },
  async clear(): Promise<void> {
    await browser.storage.session?.remove(keys);
  },
};
