import { expect, it, vi } from "vitest";
import { InferencePassQueue } from "../../lib/webengine/scheduling";

it("finishes the active pass, serves visible work, then resumes background work", async () => {
  const queue = new InferencePassQueue();
  const active = Promise.withResolvers<void>();
  const order: string[] = [];
  const first = queue.run("background", () => active.promise);
  const background = queue.run("background", async () => { order.push("resumed"); });
  const visible = queue.run("viewport", async () => { order.push("visible"); throw Error("cancelled"); });
  const rejected = expect(visible).rejects.toThrow("cancelled");
  active.resolve();
  await Promise.all([first, background, rejected]);
  expect(order).toEqual(["visible", "resumed"]);
});

it("admits a waiting background pass even with continuous visible work", async () => {
  const queue = new InferencePassQueue();
  const active = Promise.withResolvers<void>();
  const first = queue.run("viewport", () => active.promise);
  const order: string[] = [];
  const waiting = queue.run("background", async () => { order.push("background"); });
  const visible = Array.from({ length: 12 }, () => queue.run("viewport", async () => { order.push("visible"); }));
  active.resolve();
  await Promise.all([first, waiting, ...visible]);
  expect(order.indexOf("background")).toBeLessThanOrEqual(4);
});

it("drops a closed tab before its turn and keeps an active pass exclusive until it finishes", async () => {
  const queue = new InferencePassQueue();
  const active = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const firstTab = new AbortController(), closedTab = new AbortController();
  const order: string[] = [];
  const first = queue.run("background", async () => { started.resolve(); await active.promise; }, firstTab.signal);
  await started.promise;
  const abandoned = queue.run("viewport", async () => { order.push("closed"); }, closedTab.signal);
  const next = queue.run("viewport", async () => { order.push("visible"); });
  closedTab.abort();
  firstTab.abort();
  try {
    await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
    expect(order).toEqual([]);
  } finally { active.resolve(); }
  await Promise.all([first, next]);
  expect(order).toEqual(["visible"]);
});

it("still dispatches when the browser rejects a background scheduling task", async () => {
  const postTask = vi.fn().mockRejectedValue(new Error("Scheduling interrupted"));
  vi.stubGlobal("scheduler", { postTask });
  try {
    const queue = new InferencePassQueue();
    await expect(queue.run("viewport", async () => "scored", new AbortController().signal)).resolves.toBe("scored");
    expect(postTask).toHaveBeenCalledOnce();
  } finally { vi.unstubAllGlobals(); }
});
