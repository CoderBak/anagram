import { scoreCacheSecret } from "../settings/settings";

/** Kept separately from the verdict database. A copy of the database alone cannot be
 * searched using candidate passages. Generate once even when two workers start together. */
let signingKey: Promise<CryptoKey> | undefined;
function scoreSigningKey(): Promise<CryptoKey> {
  signingKey ??= loadScoreSigningKey().catch((error) => { signingKey = undefined; throw error; });
  return signingKey;
}

async function loadScoreSigningKey(): Promise<CryptoKey> {
  const load = async () => {
    let encoded = await scoreCacheSecret.getValue();
    if (encoded === null) {
      const random = crypto.getRandomValues(new Uint8Array(32));
      encoded = btoa(String.fromCharCode(...random));
      await scoreCacheSecret.setValue(encoded);
    }
    const bytes = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    if (bytes.length !== 32) throw new Error("Invalid score cache key");
    return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  };
  return navigator.locks ? navigator.locks.request("anagram-score-cache-key", load) : load();
}

export async function signedScoreKeys(keys: string[]): Promise<string[]> {
  const secret = await scoreSigningKey();
  const encoder = new TextEncoder();
  return Promise.all(keys.map(async (key) => {
    const digest = await crypto.subtle.sign("HMAC", secret, encoder.encode(key));
    return btoa(String.fromCharCode(...new Uint8Array(digest)));
  }));
}

