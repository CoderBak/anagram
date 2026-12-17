import type { Observers } from "../../lib/capture/observers";

/** Detached capture tests have no viewport or mutation source. */
export function fakeObservers(overrides: Partial<Observers> = {}): Observers {
  return {
    editing: new Set<Element>(),
    start() {}, stop() {}, observeUnit() {}, observeRoot() {}, watchReveal() {}, watchSurface() {},
    dropUnit() {}, reobserve() {}, placed: () => true,
    ...overrides,
  };
}
