// lib/webengine/tierStore.ts — the tier choice in the extension's storage (lib/webengine/tier.ts).
// Background and pages only: the offscreen document has no storage, and reads its address.
import { restoreRelease } from "../detectorReleases";
import { defineItem } from "../settings/item";
import type { TierChoice } from "./tier";

const stored = defineItem<TierChoice | null>("local:engineTier", { fallback: null });
export const engineTierChoice = {
  setValue: stored.setValue,
  async getValue() {
    const choice = await stored.getValue();
    if (!choice?.release) return choice;
    return { ...choice, release: restoreRelease(choice.release) };
  },
};
