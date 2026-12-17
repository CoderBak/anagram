import nativeRelease from "../../native-release.json";
// Setup page, three numbered steps and how to read the marks: the engine and its model download
// (the engine card decides which engine this device runs, or lets the person choose, and its
// panel reports its own lifecycle, lib/ui/engineCard.ts), where Anagram reads, and keeping it in
// the toolbar, whose menu is where it is used from. Each step's number turns into a tick once
// the step is done, so the page says what is left at a glance.
import { browser } from "#imports";
import { contextAlive } from "../../lib/messaging/client";
import "../../lib/ui/basecoat-vega.cdn.min.css";
import { followSystemTheme } from "../../lib/ui/theme";
import { localizePage } from "../../lib/ui/localize";
import { mountExtensionUpdate } from "../../lib/ui/extensionUpdate";
import { linkSourceCode } from "../../lib/ui/sourceCode";
import { messageLocale } from "../../lib/i18n";
import { componentUpdateOffered } from "../../lib/ui/componentSettings";
import { mountDetectorPicker } from "../../lib/ui/detectorPicker";
import { engineReady, mountEngineCard } from "../../lib/ui/engineCard";
import { mountSetupAccess } from "./siteAccess";
import { mountPdfRows } from "../../lib/ui/pdfRows";
import { mountReadingPreferences } from "../../lib/ui/readingPreferences";
import { mountToolbarGuide } from "../../lib/ui/toolbarGuide";
import { adoptBandColorRules } from "../../lib/render/scale";
import "../../lib/ui/rows.css";

// Chrome can reload the extension while its automatic setup tab is still loading.
if (contextAlive()) {
  localizePage();
  mountExtensionUpdate(document.getElementById("extensionUpdate")!);
  followSystemTheme();
  linkSourceCode();
  // The four words' colours are the chips' and the marks' own.
  adoptBandColorRules();
  document.getElementById("version")!.textContent = `v${browser.runtime.getManifest().version}`;
  if (messageLocale() === "zh-CN") {
    (document.getElementById("guide") as HTMLAnchorElement).href = "https://github.com/CoderBak/anagram-plugin/blob/dev/docs/user-guide.zh-CN.md";
  }

  // Start with the first unfinished step. A reader can open either optional
  // step during the download and keep it open as setup progresses.
  const steps = ["engineCard", "whereCard", "pinCard"].map((id) => document.getElementById(id)!);
  const chosen = new Map<HTMLElement, boolean>();
  function layout(): void {
    const current = steps.find((step) => !step.classList.contains("done"));
    for (const step of steps) {
      const open = chosen.get(step) ?? (step === current);
      step.classList.toggle("open", open);
      step.querySelector(".step-toggle")!.setAttribute("aria-expanded", String(open));
    }
  }
  for (const step of steps) {
    const toggle = (): void => { chosen.set(step, !step.classList.contains("open")); layout(); };
    const header = step.querySelector("header")!;
    header.addEventListener("click", (e) => { if (!(e.target as Element).closest("button, a")) toggle(); });
    step.querySelector(".step-toggle")!.addEventListener("click", toggle);
  }
  // Sent to a step (the toolbar menu's "How to keep Anagram in the toolbar"): that step open, in view.
  function openAsked(): void {
    const asked = steps.find((step) => `#${step.id}` === location.hash);
    if (!asked) return;
    chosen.set(asked, true);
    layout();
    requestAnimationFrame(() => asked.scrollIntoView({ block: "start" }));
  }
  window.addEventListener("hashchange", openAsked);
  const done = (id: string, yes: boolean): void => {
    const step = document.getElementById(id)!;
    if (step.classList.contains("done") === yes) return;
    step.classList.toggle("done", yes);
    layout();
  };
  layout();
  openAsked();

  const where = document.getElementById("where")!;
  const whereCard = document.getElementById("whereCard")!;
  // A grant can finish while another step is loading. Keep the user's controls in view.
  document.getElementById("whereBody")!.addEventListener("focusin", () => chosen.set(whereCard, true));
  document.getElementById("whereBody")!.addEventListener("click", () => chosen.set(whereCard, true), { capture: true });
  mountSetupAccess(granted => done("whereCard", granted));
  mountPdfRows(where, { setup: true });
  mountReadingPreferences(document.getElementById("readingPreferences")!);
  mountToolbarGuide(document.getElementById("toolbarGuide")!);
  const installedDetector = document.getElementById("installedDetector")!;
  const updateDetector = mountDetectorPicker(installedDetector);
  mountEngineCard({
    title: document.getElementById("engineTitle")!,
    panelHost: document.getElementById("componentSettings")!,
    settings: false,
    // An engine that keeps dying is not done, whatever its last snapshot says.
    onUpdate: (engine, reply, crashed) => {
      installedDetector.hidden = reply?.kind !== "ok";
      if (reply) updateDetector(reply, engine);
      const ready = !crashed && engineReady(engine, reply);
      const native = engine === "native" && reply?.kind === "ok" ? reply.snapshot : null;
      const update = native && componentUpdateOffered(native, nativeRelease.version);
      if (native?.operation?.name === "update" && !chosen.has(steps[0]!)) chosen.set(steps[0]!, true);
      done("engineCard", ready && !update);
      document.getElementById("tryParagraph")!.hidden = !ready;
      document.getElementById("startHint")!.hidden = ready;
      document.getElementById("readyHint")!.hidden = !ready;
      document.getElementById("readyLabel")!.hidden = !ready || !!update;
    },
  });

  /** Chrome 130+ sends a pin-change event. Older builds can recheck on focus. */
  async function checkPin(): Promise<void> {
    const settings = await browser.action?.getUserSettings?.().catch(() => undefined);
    done("pinCard", settings?.isOnToolbar === true);
  }
  if (browser.action?.onUserSettingsChanged) {
    browser.action.onUserSettingsChanged.addListener(change => {
      if (change.isOnToolbar !== undefined) done("pinCard", change.isOnToolbar);
    });
  } else window.addEventListener("focus", () => void checkPin());
  void checkPin();
}
