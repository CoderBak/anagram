// Synchronous hashing also works in a content script on an insecure page.
// Keep one chunk at a time when verifying or resuming a model file.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

export function sha256Hex(data: Uint8Array): string {
  return bytesToHex(sha256(data));
}

export class Sha256 {
  private hash = sha256.create();

  update(data: Uint8Array): this {
    this.hash.update(data);
    return this;
  }

  digest(): string {
    return bytesToHex(this.hash.digest());
  }

  reset(): void {
    this.hash.destroy();
    this.hash = sha256.create();
  }
}
