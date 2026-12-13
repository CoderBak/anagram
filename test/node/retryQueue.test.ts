import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRetryQueue } from "../../lib/capture/retryQueue";

describe("passage retries", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("gives each passage its own delay with one timer for the document", () => {
    const ready: string[] = [];
    const queue = createRetryQueue<string>(id => ready.push(id));
    expect(queue.defer("second attempt", 1)).toBe(true);
    vi.advanceTimersByTime(250);
    expect(queue.defer("first attempt", 0)).toBe(true);
    vi.advanceTimersByTime(500);
    queue.defer("first attempt", 0); // duplicate, keep its original deadline
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(499);
    expect(ready).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(ready).toEqual(["first attempt"]);
    expect(queue.has("first attempt")).toBe(false);
    vi.advanceTimersByTime(750);
    expect(ready).toEqual(["first attempt", "second attempt"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps overdue work while paused, including misses arriving after the pause", () => {
    const ready: number[] = [];
    const queue = createRetryQueue<number>(id => ready.push(id));
    queue.defer(0, 0);
    queue.pause();
    for (let id = 1; id <= 100; id++) queue.defer(id, 1);
    queue.drop(0);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(30_000);
    expect(ready).toEqual([]);
    queue.resume();
    queue.resume();
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(0);
    expect(ready).toEqual(Array.from({length: 100}, (_, i) => i + 1));
    expect([...queue.items()]).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels removed work and never schedules exhausted or refused requests", () => {
    const ready = vi.fn();
    const queue = createRetryQueue<string>(ready);
    expect(queue.defer("persistent", 2)).toBe(false);
    expect(queue.defer("refused", Infinity)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    queue.defer("edited", 0);
    queue.drop("edited");
    expect(vi.getTimerCount()).toBe(0);
    queue.defer("removed", 0);
    queue.defer("route changed", 1);
    queue.drop("removed");
    vi.advanceTimersByTime(1500);
    expect([...queue.items()]).toEqual(["route changed"]);
    queue.clear();
    expect(vi.getTimerCount()).toBe(0);
    vi.runAllTimers();
    expect(ready).not.toHaveBeenCalled();
  });
});
