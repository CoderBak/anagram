import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRetryQueue } from "../../lib/capture/retryQueue";

describe("passage retries", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("gives each passage its own delay with one timer for the document", () => {
    const ready: string[] = [];
    const queue = createRetryQueue<string>(id => ready.push(id));
    expect(queue.defer("second attempt", 1)).toBe("pending");
    vi.advanceTimersByTime(250);
    expect(queue.defer("first attempt", 0)).toBe("pending");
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

  it("continues with increasingly spaced checks and caps the interval", () => {
    const ready = vi.fn();
    const queue = createRetryQueue<string>(ready);
    for (const [attempt, ms] of [[2, 15000], [3, 60000], [4, 300000], [27, 300000]] as const) {
      expect(queue.defer("unfinished", attempt)).toBe("recheck");
      vi.advanceTimersByTime(ms - 1);
      expect(ready).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(ready).toHaveBeenCalledExactlyOnceWith("unfinished");
      ready.mockClear();
    }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rechecks long waits on return, coalesces wake events and never retries a hidden page", () => {
    const ready = vi.fn();
    const queue = createRetryQueue<string>(ready);
    queue.defer("long", 7);
    queue.defer("short", 0);
    queue.pause();
    queue.wake();
    vi.advanceTimersByTime(50);
    expect(ready).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    queue.resume();
    queue.wake();
    expect(ready).not.toHaveBeenCalled(); // the page may still edit its text on resume
    vi.advanceTimersByTime(0);
    expect(ready).toHaveBeenCalledExactlyOnceWith("long");
    queue.defer("long", 8);
    queue.wake();
    vi.advanceTimersByTime(950);
    expect(ready.mock.calls).toEqual([["long"], ["short"]]);
    vi.advanceTimersByTime(5000);
    queue.wake();
    vi.advanceTimersByTime(0);
    expect(ready).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("honors elapsed wall time even when the laptop suspended its timers", () => {
    const ready = vi.fn();
    const queue = createRetryQueue<string>(ready);
    queue.defer("sleep", 1);
    vi.setSystemTime(Date.now() + 8 * 3_600_000);
    queue.wake();
    vi.advanceTimersByTime(0);
    expect(ready).toHaveBeenCalledExactlyOnceWith("sleep");
    queue.defer("clock-change", 1);
    vi.setSystemTime(Date.now() - 3_600_000);
    queue.wake();
    vi.advanceTimersByTime(0);
    expect(ready).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not mistake a health probe for a return, but remembers a return during an outage", () => {
    const ready = vi.fn();
    const queue = createRetryQueue<string>(ready);
    queue.defer("interrupted", 3);
    queue.pause();
    queue.resume();
    vi.advanceTimersByTime(10_000);
    expect(ready).not.toHaveBeenCalled();
    queue.pause();
    queue.wake();
    vi.advanceTimersByTime(10_000);
    expect(ready).not.toHaveBeenCalled();
    queue.resume();
    vi.advanceTimersByTime(0);
    expect(ready).toHaveBeenCalledExactlyOnceWith("interrupted");
    queue.defer("removed", 5);
    queue.pause();
    queue.wake();
    queue.clear();
    queue.resume();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels removed work and never schedules refused requests", () => {
    const ready = vi.fn();
    const queue = createRetryQueue<string>(ready);
    expect(queue.defer("refused", Infinity)).toBe(false);
    queue.wake();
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
