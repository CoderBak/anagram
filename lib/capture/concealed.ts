// A panel can open without a DOM mutation (a media query, popover or CSS
// rule). Observe only the containers that the text walk actually skipped.
import { domProperty } from "../dom/element";
import { themeParent } from "../render/theme";

export function watchConcealed(options: {
  rootMargin: string;
  delay: number;
  watchSurface(el: Element): void;
  changed(elements: Element[]): void;
}) {
  const collapsed = new WeakSet<Element>();
  const painted = new WeakMap<Element, boolean>();
  const ancestors = new WeakSet<Element>();
  const nearby = new Set<Element>();
  const animations = new WeakSet<Promise<Animation>>();
  let layout: IntersectionObserver | undefined;
  let paint: IntersectionObserver | undefined;
  let stopped = false;

  function paintChanged(el: Element): boolean {
    if (!domProperty(el, "isConnected")) { nearby.delete(el); return false; }
    const visible = Element.prototype.checkVisibility.call(el, { opacityProperty: true, visibilityProperty: true }) &&
      getComputedStyle(el).contentVisibility !== "hidden";
    if (painted.get(el) === visible) return false;
    painted.set(el, visible);
    return true;
  }

  // Keep the callbacks outside observe so they cannot retain the first panel.
  function moved(entries: IntersectionObserverEntry[], observer: IntersectionObserver): void {
    if (stopped) return;
    const changes: Element[] = [];
    for (const { target, isIntersecting, boundingClientRect } of entries) {
      if (!domProperty(target, "isConnected")) {
        nearby.delete(target);
        observer.unobserve(target);
        continue;
      }
      if (observer === paint) {
        if (!isIntersecting) { nearby.delete(target); continue; }
        nearby.add(target);
        if (paintChanged(target)) changes.push(target);
      } else if (isIntersecting) {
        if (collapsed.delete(target)) changes.push(target);
      } else if (!boundingClientRect.width && !boundingClientRect.height && !collapsed.has(target)) {
        // A box that just scrolled past the margin still has dimensions.
        collapsed.add(target);
        changes.push(target);
      }
    }
    if (changes.length) options.changed(changes);
  }

  function observe(el: Element, reason: "layout" | "paint"): void {
    if (reason === "layout") {
      collapsed.add(el);
      layout ??= new IntersectionObserver(moved, { rootMargin: options.rootMargin });
      layout.observe(el);
      return;
    }
    // Browsers that support visibility tracking can report even a silent
    // stylesheet edit. Use it as a hint, since occlusion alone is irrelevant.
    painted.set(el, false);
    const init = { rootMargin: options.rootMargin, trackVisibility: true, delay: options.delay };
    if (!paint) {
      paint = new IntersectionObserver(moved, init);
      // Some browsers give no notification when a CSSOM rule is removed.
      // Recheck the nearby panels when the reader stops scrolling.
      document.addEventListener("scrollend", afterScroll, true);
    }
    paint.observe(el);
    for (let at: Element | null = el; at && !ancestors.has(at); at = themeParent(at)) {
      ancestors.add(at);
      options.watchSurface(at);
    }
    // A script can animate opacity with the Web Animations API, without
    // emitting any CSS events. Never follow looping decorations.
    for (const animation of Element.prototype.getAnimations.call(el)) {
      if (animation.playState === "finished" || animation.playState === "idle" ||
          !Number.isFinite(animation.effect?.getComputedTiming().endTime)) continue;
      const finished = animation.finished;
      if (animations.has(finished)) continue;
      animations.add(finished);
      const reconsider = () => {
        if (!stopped && paintChanged(el)) options.changed([el]);
      };
      void finished.then(reconsider, reconsider);
    }
  }

  // Stylesheets, controls and attribute changes can affect paint alone.
  // Reuse the page's existing coalesced theme signals, including on browsers
  // without visibility tracking. A stable panel never causes a text walk.
  function refresh(roots?: ReadonlySet<Element>): void {
    if (!nearby.size || (roots && ![...roots].some(root => ancestors.has(root)))) return;
    const changes = [...nearby].filter(paintChanged);
    if (changes.length) options.changed(changes);
  }

  function afterScroll(): void { refresh(); }

  // A target removed before the observer's next notification can disappear
  // without an exit entry. Drop it in the same drain as its text.
  function prune(): void {
    for (const el of nearby) if (!domProperty(el, "isConnected")) nearby.delete(el);
  }

  function stop(): void {
    stopped = true;
    layout?.disconnect();
    paint?.disconnect();
    document.removeEventListener("scrollend", afterScroll, true);
    nearby.clear();
  }
  return { observe, refresh, prune, stop };
}
