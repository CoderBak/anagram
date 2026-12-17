// lib/ui/engineCard.ts — the engine card of the setup page and of Settings.
//
// With an engine in use it is that engine's panel: the local engine's (./componentSettings.ts,
// the install command and the component's lifecycle) or the in-browser engine's
// (./inBrowserEngine.ts, its download). Before one is chosen the device decides
// (lib/device.ts): the in-browser engine's download starts by itself where there is no
// choice; two cards offer both on supported CPU-only desktops, and nothing downloads until one is picked; the local engine alone where the
// browser cannot run the model; a plain message where the device cannot afford it. Picking
// the local engine asks the browser for Native Messaging first, in the click; a refusal
// comes back to the choice with a line saying so.
//
// In Settings the panel's own line of controls carries the switch between engines, both ways,
// and offers to delete what the in-browser engine left on disk once the local engine is in
// use. On the setup page, while the local engine keeps crashing, the panel offers the
// in-browser engine beside Retry.
import { browser } from "#imports";
import { t, type MessageKey } from "../i18n";
import { defaultRelease, detectorBytes, type DetectorRelease } from "../detectorReleases";
import { mountSetupDetector } from "./detectorPicker";
import { decide, type Decision } from "../device";
import { chooseEngine, engineChoice, readEngine, requestNative, type Engine } from "../backend/engineChoice";
import { ACTIONS } from "../messaging/protocol";
import { storedModelBytes } from "../webengine/autoSetup";
import type { ComponentReply } from "../backend/nativeClient";
import { readDeviceInputs } from "./deviceInputs";
import * as nativePanel from "./componentSettings";
import * as inBrowserPanel from "./inBrowserEngine";
import { formatSize } from "./size";
import { IS_SAFARI } from "../surface";
import "./engineCard.css";

export interface EngineCardOptions {
  /** The card's heading, renamed for the engine or choice on display. */
  title?: HTMLElement;
  /** Where the engine's panel goes (#componentSettings). */
  panelHost: HTMLElement;
  /** Settings: the switch beside the panel's controls. The setup page: the crash fallback beside Retry. */
  settings: boolean;
  /** Every status the panel reads, with the engine it belongs to; null while there is none. */
  /** `crashed`: the engine is set up and keeps dying (its card says it needs attention). */
  onUpdate?: (engine: Engine | null, reply: ComponentReply | null, crashed?: boolean) => void;
}


function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (className) el.className = className;
  return el;
}

function button(key: MessageKey, variant?: string, ...subs: string[]): HTMLButtonElement {
  const b = element("button", t(key, ...subs), "btn");
  b.type = "button";
  b.dataset.size = "sm";
  if (variant) b.dataset.variant = variant;
  return b;
}

/** Whether the ready panel's snapshot says the engine can score. */
export function engineReady(engine: Engine | null, reply: ComponentReply | null): boolean {
  if (!engine || reply?.kind !== "ok") return false;
  return (engine === "native" ? nativePanel : inBrowserPanel).componentReady(reply.snapshot);
}

/** The engine's state in a few words, for Settings' version line. */
export function engineLabel(engine: Engine | null, reply: ComponentReply | null): string {
  if (!engine || !reply) return t("engineNotSetUp");
  return (engine === "native" ? nativePanel : inBrowserPanel).componentConnectionLabel(reply);
}

export function mountEngineCard(options: EngineCardOptions): { refresh(): void } {
  const { title, panelHost, settings } = options;

  // ---- the choice -----------------------------------------------------------------------
  const choice = element("div", undefined, "engine-choice"); choice.hidden = true;
  const cards = element("div", undefined, "engine-choice-cards");
  const oneClick = element("section", undefined, "engine-choice-card"); oneClick.dataset.engine = "inbrowser";
  const oneClickTitle = element("h3", t("engineTitle"));
  oneClickTitle.id = "engine-choice-inbrowser";
  const oneClickTight = element("p", t("engineTight"), "engine-note"); oneClickTight.hidden = true;
  const oneClickButton = button("engineOneClickButton", undefined, formatSize(detectorBytes(defaultRelease)));
  oneClickButton.id = "engine-pick-inbrowser";
  oneClickButton.setAttribute("aria-describedby", "engine-choice-inbrowser");
  oneClick.setAttribute("aria-labelledby", oneClickTitle.id);
  const oneClickRow = element("div", undefined, "engine-choice-row");
  const size = element("span", "", "download-size");
  size.id = "setup-download-size";
  const download = element("div", undefined, "download-action");
  download.append(size, oneClickButton);
  oneClickRow.append(oneClickTitle, settings ? oneClickButton : download);
  if (!settings) {
    oneClickButton.setAttribute("aria-describedby", oneClickTitle.id + " " + size.id);
  }
  oneClick.append(oneClickRow);
  if (settings) oneClick.append(element("p", t("engineOneClickWhat")));
  oneClick.append(oneClickTight);
  const terminal = element("section", undefined, "engine-choice-card"); terminal.dataset.engine = "native";
  const terminalTitle = element("h3", t("componentTitle")); terminalTitle.id = "engine-choice-native";
  const terminalWhat = element("p");
  const terminalInstructions = element("span");
  const source = element("a", t("componentViewScript"), "installer-source");
  source.target = "_blank"; source.rel = "noopener noreferrer";
  terminalWhat.append(terminalInstructions, " ", source);
  const terminalButton = button("engineTerminalButton", "outline");
  terminalButton.id = "engine-pick-native";
  terminalButton.setAttribute("aria-describedby", "engine-choice-native");
  terminal.setAttribute("aria-labelledby", terminalTitle.id);
  const terminalRow = element("div", undefined, "engine-choice-row");
  terminalRow.append(terminalTitle, terminalButton);
  terminal.append(terminalRow, terminalWhat);
  cards.append(oneClick, terminal);
  const refused = element("p", "", "engine-error"); refused.setAttribute("role", "alert"); refused.hidden = true;
  choice.append(cards, refused);

  const cannot = element("p", "", "engine-cannot"); cannot.hidden = true;
  const tight = element("p", t("engineTight"), "engine-note engine-tight"); tight.hidden = true;

  // ---- Settings: switching, and what the in-browser engine left behind ------------------------
  // Both go into the panel's line of controls (`extra`), so they sit beside its own.
  const deleteLeftover = button("engineLeftoverDelete", "outline", ""); deleteLeftover.id = "engine-delete-leftover"; deleteLeftover.dataset.size = "sm"; deleteLeftover.hidden = true;
  const switchButton = button("engineSwitchToInBrowser", "outline"); switchButton.id = "engine-switch"; switchButton.dataset.size = "sm"; switchButton.hidden = true;
  const switchError = element("p", "", "engine-error"); switchError.setAttribute("role", "alert"); switchError.hidden = true;

  // The setup page's crash fallback, handed to the local engine's panel to show beside Retry.
  const fallback = button("engineSwitchToInBrowser", "outline"); fallback.id = "engine-crash-switch"; fallback.dataset.size = "sm";

  const modelRow = element("div", undefined, "setup-model");
  modelRow.hidden = true;
  const checking = element("p", t("onbChecking"), "note setup-checking");
  if (settings) panelHost.before(modelRow, choice, cannot);
  else {
    // The catalog's own status is inside the collapsed Model options.
    checking.setAttribute("role", "status");
    const modelOptions = element("details", undefined, "breakdown setup-options");
    modelOptions.append(element("summary", t("setupModelOptions")), modelRow);
    panelHost.before(checking, choice, cannot, modelOptions);
  }
  panelHost.after(tight, switchError);
  const safariNote = element("p", t("safariEngineTabNote"), "engine-note");
  safariNote.hidden = true;
  if (IS_SAFARI) panelHost.before(safariNote);

  let engine: Engine | null = null;
  let decision: Decision | null = null;
  /** The model tier the engine itself says it runs (its status), once it has said. */
  let engineTier: "fp32" | "fp16" | null = null;
  let panel: { refresh(): void; destroy(): void } | undefined;
  let busy = false;

  const setTitle = (key: MessageKey): void => { if (title) { title.textContent = t(key); title.dataset.i18n = key; } };

  /** What this device can run, read once. */
  let selected: DetectorRelease | null = defaultRelease;
  let inputs: ReturnType<typeof readDeviceInputs> | undefined;
  const deviceInputs = () => inputs ??= readDeviceInputs();
  const device = async (): Promise<Decision> => {
    return decision = decide(await deviceInputs(), detectorBytes(selected ?? defaultRelease), selected?.minBrowserMemoryGiB);
  };
  const loadModels = mountSetupDetector(modelRow, pin => {
    selected = pin;
    decision = null;
    paintBusy();
    if (pin) void device().then(d => { if (!engine && selected === pin) showChoice(d); }, setupError);
  });

  function show(next: Engine): void {
    checking.remove();
    engine = next;
    modelRow.hidden = true;
    safariNote.hidden = !IS_SAFARI || next !== "inbrowser";
    choice.hidden = cannot.hidden = true;
    setTitle(next === "native" ? "componentTitle" : "engineTitle");
    panel?.destroy();
    panelHost.replaceChildren();
    panelHost.hidden = false;
    const switchAction = settings ? switchButton : next === "native" && decision && decision.path !== null ? fallback : undefined;
    engineTier = null;
    panel = (next === "native" ? nativePanel : inBrowserPanel).mountComponentSettings(panelHost, (reply, crashed) => {
      if (reply.kind === "ok" && next === "inbrowser") { const before = engineTier; engineTier = reply.snapshot.tier ?? null; if (engineTier !== before) paintTight(); }
      options.onUpdate?.(next, reply, crashed === true);
    }, { switchAction, settings, extra: settings ? [deleteLeftover] : [] });
    if (settings && title) {
      const status = panelHost.querySelector<HTMLElement>(".component-status")!;
      const identity = element("div", undefined, "setting-identity");
      const heading = title.closest<HTMLElement>(".panel-title") ?? title;
      status.before(identity);
      identity.append(heading, status);
    }
    paintTight();
    void paintSwitch().catch(setupError);
  }

  /** The in-browser engine on 4 GB: the computer may slow down while it scores. Not under the
   *  lighter model, which says its own line (lib/ui/inBrowserEngine.ts); but a lighter model that
   *  did not run here leaves FP32 in its place, and on 4 GB that is the note again. */
  function paintTight(): void {
    tight.hidden = !(engine === "inbrowser" && decision?.tight);
  }

  function showChoice(d: Decision): void {
    checking.remove();
    engine = null;
    modelRow.hidden = false;
    safariNote.hidden = true;
    if (settings && title) choice.before(title.closest<HTMLElement>(".panel-title") ?? title);
    panel?.destroy(); panel = undefined;
    panelHost.replaceChildren(); panelHost.hidden = true;
    tight.hidden = switchError.hidden = true;
    if (d.offer === "cannot-run") {
      const modelOptions = modelRow.closest("details");
      if (d.reason === "model-memory" && modelOptions) modelOptions.open = true;
      setTitle("engineCannotTitle");
      cannot.textContent = t(d.reason === "model-memory" ? "detectorNeedsMemory" : d.reason === "browser" ? "safariBrowserRequired" : d.reason === "webgpu" ? "safariWebGpuRequired" : "engineCannotRun");
      cannot.hidden = false; choice.hidden = true;
    } else {
      // Where the model does not fit but the local engine installs: one way to run it.
      setTitle(d.offer === "terminal-only" ? "componentTitle" : d.offer === "auto-inbrowser" ? (settings ? "engineTitle" : "onbStartTitle") : "engineChooseTitle");
      cannot.hidden = true; choice.hidden = false;
      oneClick.hidden = d.offer === "terminal-only";
      terminal.hidden = d.offer === "auto-inbrowser";
      // The lighter model says so where it is offered; FP32 on 4 GB says the computer may slow down.
      const bytes = detectorBytes(selected ?? defaultRelease);
      size.textContent = formatSize(bytes);
      oneClickButton.textContent = settings ? t("engineOneClickButton", size.textContent) : t("onbDownload");
      oneClickTitle.textContent = t(settings ? "engineTitle" : "onbOnDevice");
      oneClickTight.textContent = d.suggestedMemoryGiB ? t("modelMemoryHint", String(d.suggestedMemoryGiB)) : t("engineTight");
      oneClickTight.hidden = !d.tight && !d.suggestedMemoryGiB;
      source.href = nativePanel.installerSourceUrl(d.os === "windows");
      terminalInstructions.textContent = d.reason === "cpu" ? t("engineCpuChoice", d.os === "windows" ? "PowerShell" : "Terminal")
        : d.reason === "intel-mac" && d.native ? t("engineMacGpuChoice", "Terminal")
        : t(d.os === "windows" ? "engineTerminalWhatWindows" : "engineTerminalWhat");
      if (d.offer === "terminal-only" || (d.reason === "intel-mac" && d.native)) { delete terminalButton.dataset.variant; } else terminalButton.dataset.variant = "outline";
    }
    options.onUpdate?.(null, null);
  }

  async function pickInBrowser(setup: "now" | "auto"): Promise<void> {
    if (busy) return;
    busy = true; paintBusy();
    const issue = choice.hidden && engine ? switchError : refused;
    issue.hidden = true;
    const source = engine ? (settings ? switchButton : fallback) : oneClickButton;
    const label = source.textContent;
    source.textContent = t("componentStarting");
    try {
      // The model tier this device gets goes with the pick: the engine starts on it.
      const pin = selected;
      const d = decision ?? await device().catch(() => null);
      if (!engine && (selected !== pin || !selected || d?.offer === "cannot-run" || d?.offer === "terminal-only")) return;
      const reply = await chooseEngine("inbrowser", setup, d?.tier ? { tier: d.tier, fallback: d.fallback !== null } : undefined, engine ? undefined : selected ?? undefined);
      if (!reply.ok) { issue.textContent = t("engineSwitchFailed"); issue.hidden = false; return; }
      show("inbrowser");
    } finally { source.textContent = label; busy = false; paintBusy(); }
  }

  /** The local engine: Native Messaging first, asked inside this click; then its panel. */
  function pickNative(onRefused: (text: string) => void): void {
    if (busy) return;
    busy = true; paintBusy();
    void requestNative().then(async (granted) => {
      if (!granted) { onRefused(t("engineNativeRefused")); return; }
      const reply = await chooseEngine("native", undefined, undefined, engine ? undefined : selected ?? undefined);
      if (!reply.ok) { onRefused(t(reply.error === "permission" ? "engineNativeRefused" : "engineSwitchFailed")); return; }
      show("native");
    }).finally(() => { busy = false; paintBusy(); });
  }

  function paintBusy(): void {
    modelRow.querySelector("select")!.disabled = busy;
    oneClickButton.disabled = terminalButton.disabled = busy || !selected;
    switchButton.disabled = fallback.disabled = deleteLeftover.disabled = busy;
  }

  async function paintSwitch(): Promise<void> {
    if (!settings || !engine) { switchButton.hidden = deleteLeftover.hidden = true; return; }
    const d = await device();
    const current = engine;
    // To the in-browser engine where the device runs it; to the local one where it installs.
    const offered = current === "native" ? d.path !== null : d.native;
    switchButton.textContent = t(current === "native" ? "engineSwitchToInBrowser" : "engineSwitchToNative");
    switchButton.hidden = !offered;
    const bytes = current === "native" ? await storedModelBytes() : 0;
    if (engine !== current) return;
    deleteLeftover.hidden = bytes <= 0;
    deleteLeftover.textContent = bytes > 0 ? t("engineLeftoverDelete", formatSize(bytes)) : "";
  }

  oneClickButton.addEventListener("click", () => void pickInBrowser("now"));
  terminalButton.addEventListener("click", () => pickNative((text) => { refused.textContent = text; refused.hidden = false; }));
  fallback.addEventListener("click", () => void pickInBrowser("now"));
  switchButton.addEventListener("click", () => {
    switchError.hidden = true;
    if (engine === "inbrowser") pickNative((text) => { switchError.textContent = text; switchError.hidden = false; });
    else void pickInBrowser("now");
  });
  deleteLeftover.addEventListener("click", () => {
    if (busy) return;
    busy = true; paintBusy();
    void browser.runtime.sendMessage({ action: ACTIONS.DELETE_INBROWSER_MODEL }).then((reply: { ok?: boolean } | undefined) => {
      switchError.textContent = reply?.ok ? "" : t("engineSwitchFailed");
      switchError.hidden = !!reply?.ok;
    }, () => { switchError.textContent = t("engineSwitchFailed"); switchError.hidden = false; })
      .finally(() => { busy = false; paintBusy(); void paintSwitch().catch(setupError); });
  });

  function setupError(): void {
    checking.remove();
    switchError.textContent = t("optReadFailed");
    switchError.hidden = false;
  }

  let generation = 0;
  async function start(change?: Engine | null): Promise<void> {
    const current = ++generation;
    const chosen = change === undefined ? await readEngine() : change;
    if (generation !== current) return;
    if (chosen) {
      // The crash fallback needs to know the device runs the in-browser engine.
      if (chosen === "native" && !settings) await device().catch(() => null);
      if (generation !== current) return;
      show(chosen);
      void device().then(paintTight, () => undefined);
      return;
    }
    // A slow catalog should not postpone the independent local checks.
    const catalog = await loadModels(deviceInputs());
    if (generation !== current) return;
    selected = catalog.pin;
    const d = await device();
    if (generation !== current) return;
    if (change === undefined && d.offer === "auto-inbrowser" && !d.suggestedMemoryGiB && !catalog.multiple) {
      await pickInBrowser("auto");
      if (engine || generation !== current) return;
    }
    showChoice(d);
  }
  // A late catalog reply must not reopen the picker after the user has chosen
  // an engine in another tab. Our own clicks finish in pickNative/pickInBrowser.
  engineChoice.watch(next => {
    if (!busy && engine !== next) void start(next).catch(setupError);
  });
  void start().catch(setupError);

  return {
    refresh: () => { if (panel) panel.refresh(); else void start().catch(setupError); },
  };
}
