// test/node/scheduler.test.ts — the 3-lane scheduler's idle signal and pause/resume.
import { describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import { createScheduler } from "../../lib/capture/scheduler";
import type { Unit } from "../../lib/types";

const unit = (i: number, text = `paragraph number ${i} `.repeat(12)): Unit =>
  ({ id: `u${i}`, parts: [], text, wordCount: 36, formulas: 0, order: i, topElement: null as never, container: null as never, isScored: false });
/** The scheduler moves units and hands back whatever send() answers — here, just the id. */
const score = (u: Unit): { id: string } => ({ id: u.id });
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("scheduler", () => {
  it.each(["article", "div", "section", "live-copy"])("bounds 10,000 paragraph replacements inside an unmarked <%s>", async tag => {
    const { document } = parseHTML(`<html><body><${tag}></${tag}></body></html>`);
    const message = document.querySelector(tag)!;
    function revision(i: number): Unit {
      const p = document.createElement("p");
      p.textContent = String(i);
      message.replaceChildren(p);
      return { ...unit(i), parts: [{ container: p, nodes: [p.firstChild as Text] }], container: p };
    }
    const started: string[] = [];
    let finish!: () => void;
    const s = createScheduler({
      batchCharBudget: 1, maxInFlight: 4, render() {},
      async send(units, lane) {
        started.push(lane + "/" + units[0]!.id);
        await new Promise<void>(resolve => { finish = resolve; });
        return units.map(score);
      },
    });
    s.enqueue(revision(0), "viewport");
    await tick();
    let peak = 0;
    for (let i = 1; i <= 10_000; i++) {
      const u = revision(i);
      s.requeue(u, "near");
      s.enqueue(u, "background"); // idle prefetch cannot demote the pending revision
      peak = Math.max(peak, s.pendingCount());
    }
    expect(peak).toBe(2);
    expect(started).toEqual(["viewport/u0"]);
    finish();
    await tick();
    expect(started).toEqual(["viewport/u0", "near/u10000"]);
    finish();
    await tick();
    expect(s.pendingCount()).toBe(0);
  });

  it("keeps both passages when a formerly single-child wrapper gains a lead paragraph", async () => {
    const { document } = parseHTML("<html><body><main><div><p>first</p></div><aside></aside></main></body></html>");
    const box = document.querySelector("div")!;
    const p = box.firstElementChild!;
    const forText = (i: number, el: Element): Unit => ({
      ...unit(i), parts: [{ container: el, nodes: [el.firstChild as Text] }], container: el,
    });
    const sent: string[] = [];
    const s = createScheduler({
      batchCharBudget: 800, maxInFlight: 1, render() {},
      async send(units) { sent.push(...units.map(u => u.id)); return units.map(score); },
    });
    s.pause();
    s.enqueue(forText(1, p), "near");
    box.prepend(document.createTextNode("new lead"));
    s.enqueue(forText(2, box), "viewport");
    s.resume();
    await vi.waitFor(() => expect(sent).toEqual(["u2", "u1"]), { timeout: 250, interval: 5 });
  });

  it("drops a stale middle span even when the first and last nodes are still mounted", () => {
    const { document } = parseHTML("<html><body><p>before<em>removed</em>after</p></body></html>");
    const p = document.querySelector("p")!;
    const nodes = [p.firstChild, p.querySelector("em")!.firstChild, p.lastChild] as Text[];
    p.querySelector("em")!.remove();
    const s = createScheduler({ batchCharBudget: 800, maxInFlight: 1, render() {}, async send() { return []; } });
    s.pause();
    s.enqueue({ ...unit(1), parts: [{ container: p, nodes }] }, "viewport");
    expect(s.pendingCount()).toBe(0);
  });

  it("preserves independent runs and drops just the withdrawn revision, even in a paused lane", async () => {
    const { document } = parseHTML("<html><body><article data-message-id='one'><p>same<br>same</p><p>same</p></article></body></html>");
    const [p, other] = Array.from(document.querySelectorAll("p"));
    const make = (i: number, container: Element, node = container.firstChild): Unit => ({
      ...unit(i, "same"), parts: [{ container, nodes: [node as Text] }], container,
    });
    const a = make(1, p!), b = make(2, p!, p!.lastChild), c = make(3, other!);
    const sent: string[] = [];
    const s = createScheduler({
      batchCharBudget: 800, maxInFlight: 4, render() {},
      async send(units) { sent.push(...units.map(u => u.id)); return units.map(score); },
    });
    s.pause();
    for (const u of [a, b, c]) s.enqueue(u, "viewport");
    const revised = make(4, p!);
    s.enqueue(revised, "viewport");
    s.withdraw(a); // a late removal of an old revision cannot remove the new one
    s.withdraw(c);
    s.resume();
    await tick();
    expect(sent).toEqual(["u4", "u2"]);
  });

  it("ignores detached text in a late visibility report and while waiting to dispatch", async () => {
    const { document } = parseHTML("<html><body><article data-message-id='reply'><p>draft</p></article></body></html>");
    const p = document.querySelector("p")!;
    const revision = (i: number): Unit => ({
      ...unit(i), parts: [{ container: p, nodes: [p.firstChild as Text] }], container: p,
    });
    const sent: string[][] = [];
    const s = createScheduler({
      batchCharBudget: 1, maxInFlight: 4, render() {},
      async send(units) { sent.push(units.map(u => u.id)); return units.map(score); },
    });
    const first = revision(1);
    p.textContent = "second";
    s.requeue(first, "viewport"); // the observer arrived after the text changed
    expect(s.pendingCount()).toBe(0);
    s.pause();
    s.enqueue(revision(2), "viewport");
    p.textContent = "final";
    s.enqueue(unit(3), "near"); // the stale viewport item must not block other lanes
    s.resume();
    await tick();
    expect(sent).toEqual([["u3"]]);
    s.requeue(revision(4), "viewport");
    await tick();
    expect(sent).toEqual([["u3"], ["u4"]]);
    expect(s.pendingCount()).toBe(0);
  });

  it("drops a waiting paragraph removed just before the active score finishes", async () => {
    const { document } = parseHTML("<html><body><article data-message-id='reply'><p>draft</p></article></body></html>");
    const p = document.querySelector("p")!;
    const sent: string[] = [];
    const active = Promise.withResolvers<void>();
    const s = createScheduler({
      batchCharBudget: 1, maxInFlight: 4, render() {},
      async send(units) { sent.push(...units.map(u => u.id)); await active.promise; return units.map(score); },
    });
    const parts = [{ container: p, nodes: [p.firstChild as Text] }];
    s.enqueue({ ...unit(1), parts }, "viewport");
    await tick();
    s.enqueue({ ...unit(2), parts }, "viewport");
    p.remove(); // the wrapper still exists and capture has not heard the removal yet
    active.resolve();
    await tick();
    expect(sent).toEqual(["u1"]);
    expect(s.pendingCount()).toBe(0);
  });

  it("retiring a view drops its waiting revision while the old request still occupies a slot", async () => {
    const { document } = parseHTML("<html><body><p>chat</p></body></html>");
    const p = document.querySelector("p")!;
    const revision = (i: number): Unit => ({...unit(i), parts: [{container: p, nodes: [p.firstChild as Text]}]});
    const finishes: Array<() => void> = [];
    const renders: string[] = [];
    const s = createScheduler({
      batchCharBudget: 1, maxInFlight: 1,
      async send(units) { await new Promise<void>(resolve => finishes.push(resolve)); return units.map(score); },
      render(verdicts) { renders.push(...verdicts.map(v => v.id)); },
    });
    s.enqueue(revision(1), "viewport");
    await tick();
    s.enqueue(revision(2), "viewport");
    s.bumpEpoch();
    s.enqueue(revision(3), "viewport");
    await tick();
    expect(finishes).toHaveLength(1);
    expect(s.pendingCount()).toBe(2);
    finishes.shift()!();
    await tick();
    finishes.shift()!();
    await tick();
    expect(renders).toEqual(["u3"]);
    expect(s.pendingCount()).toBe(0);
  });

  it("fires onIdle only once every batch has fully settled, with pendingCount() 0", async () => {
    const idleSeen: number[] = [];
    const rendered: string[] = [];
    let s: ReturnType<typeof createScheduler>;
    s = createScheduler({
      batchCharBudget: 800,
      maxInFlight: 2,
      async send(units) {
        await tick();
        return units.map(score);
      },
      render(verdicts) {
        for (const v of verdicts) rendered.push(v.id);
        // Inside render() the batch is still in flight — this used to be where the
        // orchestrator checked for idleness, and it never saw zero.
        expect(s.pendingCount()).toBeGreaterThan(0);
      },
      onIdle: () => idleSeen.push(s.pendingCount()),
    });
    for (let i = 0; i < 7; i++) s.enqueue(unit(i), "background");
    await new Promise((r) => setTimeout(r, 200));
    expect(rendered.length).toBe(7);
    expect(idleSeen).toEqual([0]);
  });

  it("pause() holds dispatch and resume() drains the queue", async () => {
    const sent: string[] = [];
    const s = createScheduler({
      batchCharBudget: 800,
      maxInFlight: 2,
      async send(units) {
        sent.push(...units.map((u) => u.id));
        return units.map(score);
      },
      render() {},
    });
    s.pause();
    s.enqueue(unit(1), "viewport");
    await tick();
    expect(sent).toEqual([]);
    expect(s.pendingCount()).toBe(1);
    s.resume();
    await new Promise((r) => setTimeout(r, 30));
    expect(sent).toEqual(["u1"]);
    expect(s.pendingCount()).toBe(0);
  });

  it("upgrades a queued unit to a higher lane and never dispatches it twice", async () => {
    const lanes: string[] = [];
    const s = createScheduler({
      batchCharBudget: 80, // one unit per batch
      maxInFlight: 1,
      async send(units, lane) {
        lanes.push(`${lane}:${units.map((u) => u.id).join(",")}`);
        await tick();
        return units.map(score);
      },
      render() {},
    });
    s.enqueue(unit(1), "background");
    s.enqueue(unit(2), "background");
    s.enqueue(unit(3), "background");
    s.enqueue(unit(3), "viewport"); // upgrade
    await new Promise((r) => setTimeout(r, 120));
    // The pump runs in a microtask, after all four enqueues: the upgraded unit wins
    // the first slot, the background units follow in order, u3 is sent exactly once.
    expect(lanes).toEqual(["viewport:u3", "background:u1", "background:u2"]);
  });

  it("requeue moves a waiting unit down as well as up, and leaves one in flight alone", async () => {
    const lanes: string[] = [];
    const s = createScheduler({
      batchCharBudget: 80, // one unit per batch
      maxInFlight: 1,
      async send(units, lane) {
        lanes.push(`${lane}:${units.map((u) => u.id).join(",")}`);
        await tick();
        return units.map(score);
      },
      render() {},
    });
    // A fast scroll: three paragraphs were on screen for a moment each.
    s.enqueue(unit(1), "viewport");
    s.enqueue(unit(2), "viewport");
    s.enqueue(unit(3), "viewport");
    s.enqueue(unit(4), "background");
    await Promise.resolve(); // the pump has sent u1
    s.requeue(unit(1), "background"); // in flight: nothing recalls it
    s.requeue(unit(2), "background"); // scrolled far past
    s.requeue(unit(3), "near"); // just above where the reader stopped
    s.enqueue(unit(5), "viewport"); // where the reader stopped
    s.enqueue(unit(3), "background"); // the idle prefetch never pulls anything down
    await new Promise((r) => setTimeout(r, 120));
    expect(lanes).toEqual(["viewport:u1", "viewport:u5", "near:u3", "background:u4", "background:u2"]);
    expect(s.pendingCount()).toBe(0);
  });

  it("charges a long unit for all of its windows: it travels whole, in a batch of its own", async () => {
    const batches: string[] = [];
    const s = createScheduler({
      batchCharBudget: 6000,
      maxInFlight: 1,
      async send(units) {
        batches.push(units.map((u) => u.id).join(","));
        await tick();
        return units.map(score);
      },
      render() {},
    });
    // 10 000 characters are six windows. Priced at the 4096 characters that used to be
    // the most ever sent for a unit, it would have taken the short units behind it along,
    // to wait for six forward passes of somebody else's text.
    s.enqueue(unit(1), "background");
    s.enqueue(unit(2, "x".repeat(10_000)), "background");
    s.enqueue(unit(3), "background");
    s.enqueue(unit(4), "background");
    await new Promise((r) => setTimeout(r, 120));
    expect(batches).toEqual(["u1", "u2", "u3,u4"]);
  });

  it("asks a lane's budget given as a function at each batch: the PDF reader's pace changes it as it goes", async () => {
    const batches: string[] = [];
    const asked: number[] = [];
    let budget = 1; // one unit, as a slow engine's background lane
    const s = createScheduler({
      batchCharBudget: { background: () => { asked.push(budget); return budget; } },
      maxInFlight: 1,
      async send(units) {
        batches.push(units.map((u) => u.id).join(","));
        budget = 10_000; // the engine turned out fast
        await tick();
        return units.map(score);
      },
      render() {},
    });
    for (let i = 1; i <= 4; i++) s.enqueue(unit(i), "background");
    await new Promise((r) => setTimeout(r, 60));
    expect(batches).toEqual(["u1", "u2,u3,u4"]);
    expect(asked).toEqual([1, 10_000]);
  });
  it("holds the background lane for as long as its pace says, and nothing else", async () => {
    const sent: string[] = [];
    let restUntil = 0;
    const s = createScheduler({
      batchCharBudget: 1,
      maxInFlight: 4,
      async send(units, lane) {
        sent.push(`${lane}:${units.map((u) => u.id).join(",")}`);
        // After each background batch the lane rests 40 ms (lib/capture/pace.ts's duty cycle).
        if (lane === "background") restUntil = Date.now() + 40;
        return units.map(score);
      },
      render() {},
      backgroundDelay: () => Math.max(0, restUntil - Date.now()),
    });
    s.enqueue(unit(1), "background");
    s.enqueue(unit(2), "background");
    await tick();
    expect(sent).toEqual(["background:u1"]);
    // On screen and near go at once, rest or no rest.
    s.enqueue(unit(3), "viewport");
    s.enqueue(unit(4), "near");
    await tick();
    expect(sent).toEqual(["background:u1", "viewport:u3", "near:u4"]);
    expect(s.pendingCount()).toBe(1);
    // The rest is up: the lane is looked at again by itself.
    await new Promise((r) => setTimeout(r, 60));
    expect(sent).toEqual(["background:u1", "viewport:u3", "near:u4", "background:u2"]);
  });

  it("holds the on-screen and near lanes while the page is flung past, and the background keeps its own pace", async () => {
    const sent: string[] = [];
    let flungUntil = Date.now() + 40;
    const s = createScheduler({
      batchCharBudget: 1,
      maxInFlight: 4,
      async send(units, lane) { sent.push(`${lane}:${units.map((u) => u.id).join(",")}`); return units.map(score); },
      render() {},
      foregroundDelay: () => Math.max(0, flungUntil - Date.now()),
    });
    s.enqueue(unit(1), "viewport");
    s.enqueue(unit(2), "near");
    s.enqueue(unit(3), "background");
    await tick();
    // The background was never the on-screen lanes' to hold.
    expect(sent).toEqual(["background:u3"]);
    await new Promise((r) => setTimeout(r, 60));
    expect(sent).toEqual(["background:u3", "viewport:u1", "near:u2"]);
    flungUntil = 0;
  });

  it("looks again at a lane held with no end in sight, and lets nothing of it go after stop()", async () => {
    vi.useFakeTimers();
    try {
      const sent: string[] = [];
      let hold = Infinity;
      const s = createScheduler({
        batchCharBudget: 1,
        maxInFlight: 4,
        async send(units) { sent.push(...units.map((u) => u.id)); return units.map(score); },
        render() {},
        backgroundDelay: () => hold,
      });
      s.enqueue(unit(1), "background");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent).toEqual([]);
      hold = 0; // plugged in, say
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sent).toEqual(["u1"]);
      hold = Infinity;
      s.enqueue(unit(2), "background");
      await vi.advanceTimersByTimeAsync(1);
      s.stop();
      hold = 0;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sent).toEqual(["u1"]);
    } finally {
      vi.useRealTimers();
    }
  });
});
