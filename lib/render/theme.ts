// lib/render/theme.ts — shared background-theme detection.
//
// Badges adapt per-anchor (a dark card on a light page gets a dark chip); the
// highlight palette can only switch PER PAGE — ::highlight() rules are global —
// so it keys off the page-level verdict.
//
// Colour parsing is culori's (complete CSS Color 4). Chrome keeps the AUTHORED colour
// space in computed values, so a page styled with oklch(), lab(), hwb() or
// color(display-p3 …) backgrounds serialises exactly that way — the hand-rolled
// rgb()/color(srgb) matcher this replaces read those as "unpainted" and picked the
// wrong palette. Luminance is WCAG relative luminance (linear light), not a
// gamma-encoded average.
import { domProperty, composedParent } from "../dom/element";
import {
  useMode,
  modeRgb,
  modeLrgb,
  modeLab,
  modeLch,
  modeOklab,
  modeOklch,
  modeP3,
  modeA98,
  modeProphoto,
  modeRec2020,
  modeXyz50,
  modeXyz65,
  type Rgb,
  wcagLuminance,
} from "culori/fn";

// Register only the spaces a computed background can serialise in (tree-shaken build):
// legacy sRGB syntaxes (hex, named, hsl, hwb) always compute to rgb(); the CSS Color 4
// spaces keep their authored form. lrgb is what wcagLuminance converts through.
const rgb = useMode(modeRgb);
useMode(modeLrgb);
useMode(modeLab);
useMode(modeLch);
useMode(modeOklab);
useMode(modeOklch);
useMode(modeP3);
useMode(modeA98);
useMode(modeProphoto);
useMode(modeRec2020);
useMode(modeXyz50);
useMode(modeXyz65);

/** WCAG relative luminance below which a surface counts as dark (≈ sRGB-encoded 0.42). */
const DARK_LUMINANCE = 0.15;
const LIGHT_CANVAS: Rgb = { mode: "rgb", r: 1, g: 1, b: 1 };
const DARK_CANVAS: Rgb = { mode: "rgb", r: 0, g: 0, b: 0 };

/** Composite solid CSS layers in display order before measuring luminance.
 * A black tint on white paper can still be a very light surface. */
function over(tint: Rgb, base: Rgb): Rgb {
  const a = tint.alpha ?? 1;
  return {
    mode: "rgb",
    r: tint.r * a + base.r * (1 - a),
    g: tint.g * a + base.g * (1 - a),
    b: tint.b * a + base.b * (1 - a),
  };
}

/** A slotted passage sees the slot's surface. A shadow tree can be transparent too. */
export function themeParent(node: Element): Element | null {
  return domProperty(node, "assignedSlot") ?? composedParent(node);
}

/** Share computed styles only within one read pass. The next pass may see a new theme. */
export function isDarkContext(el: Element, known?: Map<Element, Rgb>): boolean {
  const path: { node: Element; tint?: Rgb }[] = [];
  let base = LIGHT_CANVAS;
  for (let node: Element | null = el; node; node = themeParent(node)) {
    const hit = known?.get(node);
    if (hit) { base = hit; break; }
    const style = getComputedStyle(node);
    const css = style.backgroundColor;
    const paint = css === "rgba(0, 0, 0, 0)" || css === "transparent" ? undefined : rgb(css);
    if (paint && (paint.alpha ?? 1) >= 1) {
      base = paint;
      known?.set(node, base);
      break;
    }
    if (paint?.alpha) path.push({ node, tint: paint });
    else if (known) path.push({ node });
    if (node === document.documentElement) {
      // A transparent canvas follows the browser only where the site opted into dark.
      const schemes = style.colorScheme.split(/\s+/);
      if (schemes.includes("dark") && (!schemes.includes("light") || matchMedia("(prefers-color-scheme: dark)").matches)) base = DARK_CANVAS;
    }
  }
  for (let i = path.length - 1; i >= 0; i--) {
    const { node, tint } = path[i]!;
    if (tint) base = over(tint, base);
    known?.set(node, base);
  }
  return wcagLuminance(base) < DARK_LUMINANCE;
}

/** A single read pass shares the background under neighbouring passages. */
export function themeReader(): (el: Element) => boolean {
  const known = new Map<Element, Rgb>();
  return el => isDarkContext(el, known);
}

export function isDarkPage(): boolean {
  return isDarkContext(document.body ?? document.documentElement);
}

/** Page-wide changes, including the final colour after a site's animated switch.
 * No polling, and no second attribute observer over the entire article. */
export function watchPageTheme(refresh: (roots?: ReadonlySet<Element>) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let frame = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let global = false;
  const pending = new Set<Element>();
  function paint() {
    clearTimeout(timer);
    timer = undefined;
    frame = requestAnimationFrame(() => {
      frame = 0;
      refresh(global ? undefined : pending);
      pending.clear();
      global = false;
    });
  }
  const changed = (root?: Element, batch = false) => {
    // Background tabs can wait indefinitely for an animation frame. Never
    // retain an unbounded number of detached subtrees while waiting.
    if (!root || root === document.documentElement || root === document.body || document.hidden || pending.size >= 64) {
      global = true;
      pending.clear();
    } else if (!global) pending.add(root);
    if (frame) return;
    // A site can update an attribute for every scroll event. Check those in
    // batches, while explicit paint and transition events still get a frame.
    if (batch) timer ??= setTimeout(paint, 250);
    else paint();
  };
  const schedule = () => changed();
  const observer = new MutationObserver(records => {
    for (const record of records) {
      const target = record.target;
      if (target === document.documentElement && record.type === "childList") {
        // A site may replace just the head or body while navigating.
        observePage();
        schedule();
        break;
      }
      if (target === document.documentElement || target === document.body) {
        changed(undefined, record.attributeName !== "class" && record.attributeName !== "style");
        continue;
      }
      if (target instanceof HTMLStyleElement || target.parentElement instanceof HTMLStyleElement ||
          target instanceof HTMLLinkElement || (target instanceof HTMLMetaElement && target.name === "color-scheme") ||
          [...record.addedNodes, ...record.removedNodes].some(n => n instanceof HTMLStyleElement || n instanceof HTMLLinkElement || (n instanceof HTMLMetaElement && n.name === "color-scheme"))) {
        schedule();
        break;
      }
    }
  });
  function observePage(): void {
    observer.disconnect();
    if (!document.documentElement) return;
    observer.observe(document.documentElement, { attributes: true, childList: true });
    if (document.body) observer.observe(document.body, { attributes: true });
    if (document.head) observer.observe(document.head, {
      childList: true, subtree: true, characterData: true, attributeFilter: ["media", "disabled", "content"],
    });
  }
  observePage();
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", schedule, { signal });
  window.addEventListener("pageshow", schedule, { signal });
  const batch = () => changed(undefined, true);
  window.addEventListener("resize", batch, { signal });
  window.addEventListener("focus", batch, { signal });
  const loaded = (e: Event) => {
    if (e.target instanceof HTMLLinkElement && e.target.relList.contains("stylesheet")) {
      changed(e.currentTarget instanceof ShadowRoot ? e.currentTarget.host : undefined);
    }
  };
  const paintFinished = (e: Event) => {
    // A delayed reveal can still be invisible at the time of the DOM change.
    // Gecko and WebKit do not report paint changes to IntersectionObserver.
    if (e instanceof TransitionEvent) {
      const property = e.propertyName;
      if (property !== "background-color" && !property.startsWith("--") &&
          property !== "opacity" && property !== "visibility" && property !== "content-visibility") return;
    }
    if (e.target instanceof Element) changed(e.target);
  };
  const choiceChanged = (e: Event) => {
    // A :has(:checked) theme can change on an ancestor without a single
    // mutation. Only the type of control matters, never the form's values.
    const el = e.target;
    if (el instanceof HTMLSelectElement || (el instanceof HTMLInputElement && (el.type === "checkbox" || el.type === "radio"))) {
      changed(e.currentTarget instanceof ShadowRoot ? e.currentTarget.host : undefined);
    }
  };
  // These events don't reliably cross shadow boundaries.
  function watchRoot(root: Document | ShadowRoot): void {
    root.addEventListener("load", loaded, { signal, capture: true });
    root.addEventListener("change", choiceChanged, { signal, capture: true });
    root.addEventListener("reset", schedule, { signal, capture: true });
    for (const type of ["transitionend", "transitioncancel", "animationend", "animationcancel"]) {
      root.addEventListener(type, paintFinished, { signal, capture: true });
    }
  }
  watchRoot(document);
  function stop() {
    observer.disconnect();
    controller.abort();
    clearTimeout(timer);
    cancelAnimationFrame(frame);
  }
  return { changed, watchRoot, stop };
}
