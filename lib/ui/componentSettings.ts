import nativeRelease from "../../native-release.json";
// The local-engine panel shared by the setup page and Settings: one status line, a
// progress bar while models download, one contextual button, and in Settings the engine's
// controls in one line (update, stop, delete model files, uninstall, idle unload). Mounting
// only reads status; downloads belong to the engine. Its configuration list and benchmark
// have no place here: setup never asks for one and the engine picks its own.
import { showPageModal } from "./modal";
import { prependActionIcon } from "./actionIcon";
import { engineManagement } from "./disclosure";
import { browser } from "#imports";
import type { PublicPath } from "wxt/browser";
import { t, tn, messageLocale, type MessageKey } from "../i18n";
import { requestComponent, finishNativeUninstall, type ComponentSnapshot } from "../backend/nativeClient";
import { runtimeReady } from "../backend/runtimeClient";
import { componentIsBehind } from "../backend/scoreProtocol";
import { formatSize } from "./size";
import { progressBar } from "./progressBar";
import { restoreRelease } from "../detectorReleases";
import { nativeSetupRelease } from "../backend/engineChoice";
import { installationCommand } from "./installationCommand";
import { safariBridge } from "../backend/safariBridge";
import { ACTIONS, type BackendStatus } from "../messaging/protocol";
import "./componentSettings.css";

export type ComponentReply = Awaited<ReturnType<typeof requestComponent>>;
type Operation = "models.download" | "models.pause" | "models.delete" | "engine.stop" | "engine.resume" | "engine.settings" | "component.update" | "component.uninstall";
const stateKeys: Record<ComponentSnapshot["state"], MessageKey> = {
  starting: "componentStarting", needs_models: "componentNeedsModels", downloading: "componentDownloading",
  paused: "componentPaused", loading: "componentStarting", benchmarking: "componentStarting",
  ready: "componentReady", idle: "componentReady", stopped: "componentStopped",
  updating: "componentUpdating", uninstalling: "componentRemoving", error: "componentNeedsAttention",
};

/** Read-only source packaged with the same build that supplies the command's checksum. */
export function installerSourceUrl(windows: boolean): string {
  return browser.runtime.getURL((windows ? "/installer-source/install.ps1.html" : "/installer-source/install.sh.html") as PublicPath);
}

export function componentStateLabel(s: ComponentSnapshot): string {
  if (s.error?.code === "busy") return t("componentInUse");
  if (s.operation?.status === "scheduled") return t("componentSystemWindow");
  if (s.operation?.status === "running") return t(s.operation.name === "update" ? "componentUpdating" : "componentRemoving");
  if (s.state === "downloading" && s.download.phase === "verifying") return t("componentVerifyingModels");
  return t(stateKeys[s.state]);
}

export function componentConnectionLabel(reply: ComponentReply): string {
  return reply.kind === "ok" ? componentStateLabel(reply.snapshot) : t(reply.code === "busy" ? "componentInUse" : "componentNotInstalled");
}

/** An idle-unload option: "Never", or how many minutes the model stays loaded unused. */
/** What either engine's card offers for unloading an idle model, the default first. */
export const IDLE_CHOICES = [300, 60, 900, 0] as const;
/** How often either engine's card asks after its engine: while it works, once it is ready, and
 *  otherwise. */
export const POLL_MS = { busy: 1_000, ready: 15_000, other: 3_000 } as const;

export function idleUnloadLabel(seconds: number): string {
  return seconds ? tn("componentIdleMinutes", seconds / 60) : t("componentIdleNever");
}

export function componentReady(s: ComponentSnapshot): boolean {
  return !componentBusy(s) && s.runtime !== null &&
    ((s.state === "ready" && runtimeReady(s.runtime)) || (s.state === "idle" && s.runtime.selected_id !== null));
}

export function componentBusy(s: ComponentSnapshot): boolean {
  return s.operation?.status === "running" || s.operation?.status === "scheduled" || ["starting", "downloading", "loading", "benchmarking", "updating", "uninstalling"].includes(s.state);
}

export function componentUpdateOffered(s: ComponentSnapshot, targetVersion: string): boolean {
  return componentIsBehind(s.version, targetVersion) || s.error?.code === "incompatible" || s.operation?.name === "update" && s.operation.status === "failed";
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (className) el.className = className;
  return el;
}

/** The engine switch sits with installation, with Retry after a crash, or with Settings controls. */
export function mountComponentSettings(host: HTMLElement, onUpdate?: (reply: ComponentReply, crashed?: boolean) => void, { switchAction, settings: inSettings = false, extra = [] }: { switchAction?: HTMLButtonElement; settings?: boolean; extra?: HTMLElement[] } = {}): { refresh(): void; destroy(): void } {
  host.classList.add("component-settings");
  delete host.dataset.engine;
  const makeButton = (key: MessageKey, handler: () => void, variant = "outline"): HTMLButtonElement => {
    const button = element("button", t(key), "btn"); button.type = "button"; button.dataset.variant = variant; button.dataset.size = "sm";
    button.addEventListener("click", handler); return button;
  };
  const summary = element("p", t("componentStarting"), "component-status"); summary.setAttribute("role", "status");

  const statusRow = element("div", undefined, "component-status-row"); statusRow.append(summary);

  const targetVersion = nativeRelease.version;
  const updateInfo = element("p", undefined, "component-version");
  updateInfo.setAttribute("role", "status"); updateInfo.hidden = true;

  // Not installed: the one-sentence instruction, the command, Copy and View script.
  const install = element("section", undefined, "component-install"); install.id = "install"; install.hidden = true;
  const intro = element("p"); intro.setAttribute("role", "status");
  const releaseNotice = element("p", t("componentUnreleased"), "component-notice");
  releaseNotice.hidden = import.meta.env.VITE_ANAGRAM_RELEASE_BUILD === "1";
  const commandBox = element("pre", undefined, "component-command");
  const command = element("code"); command.id = "install-cmd"; command.tabIndex = -1; commandBox.append(command);
  commandBox.id = "install-details"; commandBox.hidden = true;
  const script = element("a", t("componentViewScript"), "btn"); script.dataset.variant = "ghost"; script.dataset.size = "sm";
  script.target = "_blank"; script.rel = "noopener noreferrer";
  const preview = makeButton("componentShowCommand", () => showCommand(commandBox.hidden), "ghost");
  const previewLabel = element("span", t("componentShowCommand"));
  preview.replaceChildren(previewLabel);
  preview.id = "install-preview";
  preview.setAttribute("aria-controls", commandBox.id);
  preview.setAttribute("aria-expanded", "false");
  function showCommand(open: boolean): void {
    commandBox.hidden = copyActions.hidden = !open;
    if (!open) intro.textContent = installIntro;
    preview.setAttribute("aria-expanded", String(open));
    previewLabel.textContent = t(open ? "componentHideCommand" : "componentShowCommand");
  }
  let installIntro = "";
  let shell: "posix" | "windows" = "posix";
  const copy = makeButton("componentCopyInstall", () => {
    void (async () => {
      try {
        await navigator.clipboard.writeText(command.textContent ?? "");
        intro.textContent = t(shell === "windows" ? "componentCopiedWindows" : "componentCopiedPosix");
      } catch {
        showCommand(true);
        requestAnimationFrame(() => {
          if (commandBox.hidden || !command.isConnected) return;
          command.focus();
          const range = document.createRange();
          range.selectNodeContents(command);
          const selection = window.getSelection();
          selection?.removeAllRanges(); selection?.addRange(range);
        });
        intro.textContent = t("componentCopyFailed");
      }
    })();
  }, "primary"); copy.id = "install-copy"; copy.disabled = true; delete copy.dataset.variant;
  copy.replaceChildren(element("span", t("componentCopyInstall")));
  prependActionIcon(copy, "copy");
  const commandActions = element("div", undefined, "component-actions");
  commandActions.hidden = true; commandActions.append(preview, script);
  const copyActions = element("div", undefined, "component-actions");
  copyActions.hidden = true; copyActions.append(copy);
  install.append(intro, releaseNotice, commandActions, commandBox, copyActions);

  const bar = progressBar(); bar.el.hidden = true;
  const percent = element("span", "", "engine-percent"); percent.hidden = true;
  const progressText = element("p", undefined, "engine-progress"); progressText.hidden = true;
  const error = element("p", undefined, "component-error"); error.setAttribute("role", "alert"); error.hidden = true;
  const details = element("p", undefined, "component-details"); details.hidden = true;

  // The one contextual button, and the receipt-flow button after an uninstall, beside the bar.
  const actions = element("div", undefined, "component-actions");
  let primaryOp: Operation | "status" | "retry" | undefined;
  const primary = makeButton("panelRetry", () => {
    if (primaryOp === "retry") { void retryEngine(); return; }
    if (primaryOp === "models.pause") pausing = true;
    run(primaryOp === "status" ? undefined : primaryOp);
  });
  primary.id = "component-primary"; primary.hidden = true;
  const finishRemoval = makeButton("componentRemoveExtension", () => void finishUninstall()); finishRemoval.hidden = true;
  actions.append(primary, finishRemoval);
  const barRow = element("div", undefined, "engine-bar-row"); barRow.append(updateInfo, bar.el, percent, actions);

  // Settings: the engine's controls in one line.
  const controls = element("div", undefined, "component-inline"); controls.hidden = true;
  const update = makeButton("componentUpdate", () => run("component.update"));
  const stop = makeButton("componentStop", () => run("engine.stop"));
  const removeModels = makeButton("componentDeleteModels", () => confirm("models.delete"));
  const uninstall = makeButton("componentUninstall", () => confirm("component.uninstall"));
  const idleLabel = element("label", t("componentIdleSetting")); idleLabel.htmlFor = "idleUnload";
  const idleSelect = element("select", undefined, "select"); idleSelect.id = "idleUnload";
  for (const seconds of IDLE_CHOICES) {
    const option = element("option", idleUnloadLabel(seconds));
    option.value = String(seconds); idleSelect.append(option);
  }
  idleSelect.addEventListener("change", () => run("engine.settings"));
  const idleField = element("span", undefined, "inline-field"); idleField.hidden = true; idleField.append(idleLabel, idleSelect);
  controls.append(...extra, update, stop, removeModels, uninstall, idleField);

  const dialog = element("dialog", undefined, "component-dialog");
  const dialogTitle = element("h3"); dialogTitle.id = "component-confirm-title";
  const dialogText = element("p"); dialogText.id = "component-confirm-text";
  dialog.setAttribute("aria-labelledby", dialogTitle.id); dialog.setAttribute("aria-describedby", dialogText.id);
  const dialogActions = element("div", undefined, "component-actions");
  const cancelConfirm = makeButton("buttonCancel", () => dialog.close());
  const acceptConfirm = makeButton("buttonCancel", () => {
    const op = confirming; dialog.close();
    if (op && snapshot && !acting && !componentBusy(snapshot)) run(op);
  });
  cancelConfirm.autofocus = true;
  dialogActions.append(cancelConfirm, acceptConfirm); dialog.append(dialogTitle, dialogText, dialogActions);
  const management = engineManagement(statusRow, controls, inSettings);
  host.replaceChildren(statusRow, install, barRow, progressText, error, details, management, dialog);

  let snapshot: ComponentSnapshot | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  // `pending`: a request is out; `acting`: it is one the reader asked for. Only an action
  // disables the buttons: a status read every second did, and they faded out and back each time.
  let destroyed = false, pending = false, acting = false, everConnected = false, pausing = false, retryable = false;
  /** What the reader asked for while a status read was out: it runs when the read is back. */
  let queued: Operation | "retry" | undefined;
  /** The worker gave up on an engine that kept dying while it scored (lib/backend/nativeTransport.ts):
   *  the component may say it is ready, and that is not the whole story. */
  let crashed = false;
  let actionError = "", actionDetail = "";
  let awaitingUninstall = false, awaitingUpdate = false, removingExtension = false, scheduledCleanup = false, scheduledUpdate = false;
  let updatedVersion: string | null = null;
  let manualUpdate = false;
  let completedUninstallReceipt: string | null = null;
  let attemptedReceipt: string | null = null;
  let confirming: "models.delete" | "component.uninstall" | undefined;

  void Promise.all([browser.runtime.getPlatformInfo(), safariBridge(), nativeSetupRelease.getValue()]).then(([platform, bridge, detector]) => {
    const instruction = installationCommand(platform.os, import.meta.env.BROWSER === "safari" ? "safari" : import.meta.env.BROWSER === "firefox" ? "firefox" : "chrome",
      browser.runtime.id, targetVersion, messageLocale() === "zh-CN" ? "zh_CN" : "en", import.meta.env.ANAGRAM_INSTALLERS, bridge?.home, detector && restoreRelease(detector));
    if (destroyed) return;
    if (!instruction) { intro.textContent = t("componentUnsupportedPlatform"); commandActions.hidden = releaseNotice.hidden = true; return; }
    shell = instruction.platform;
    const windows = shell === "windows";
    const folder = windows ? "%LOCALAPPDATA%\\Anagram" : bridge?.home || "~/.anagram";
    installIntro = t(windows ? "componentInstallIntroWindows" : "componentInstallIntro", folder);
    intro.textContent = installIntro;
    command.textContent = instruction.command;
    script.href = installerSourceUrl(windows);
    commandActions.hidden = false;
    copy.disabled = import.meta.env.VITE_ANAGRAM_RELEASE_BUILD !== "1";
  }).catch(() => { intro.textContent = t("componentUnsupportedPlatform"); commandActions.hidden = releaseNotice.hidden = true; });

  function confirm(op: "models.delete" | "component.uninstall"): void {
    if (!snapshot || acting || componentBusy(snapshot)) return;
    confirming = op;
    const deleting = op === "models.delete";
    dialogTitle.textContent = t(deleting ? "componentDeleteModels" : "componentUninstall");
    dialogText.textContent = t(deleting ? "componentDeleteConfirm" : "componentUninstallConfirm", formatSize(snapshot.storage.models_bytes), snapshot.home);
    acceptConfirm.textContent = t(deleting ? "componentDeleteModels" : "componentUninstall");
    showPageModal(dialog);
  }

  /** The one thing to do about the current state, or nothing. */
  function primaryAction(s: ComponentSnapshot | undefined): [MessageKey, Operation | "status" | "retry"] | null {
    if (!s) return retryable ? ["panelRetry", "status"] : null;
    if (s.error?.code === "busy" || s.operation?.status === "running" || s.operation?.status === "scheduled") return null;
    if (crashed) return ["panelRetry", "retry"];
    if (s.download.status === "running") return ["componentPauseDownload", "models.pause"];
    if (s.download.status === "paused") return ["componentResumeDownload", "models.download"];
    if (s.download.status === "failed") return ["panelRetry", "models.download"];
    if (awaitingUpdate || manualUpdate) return null;
    if (!componentBusy(s) && componentUpdateOffered(s, targetVersion)) return ["componentUpdate", "component.update"];
    if (s.state === "needs_models") return ["componentDownloadModels", "models.download"];
    if (s.state === "stopped") return ["componentResume", "engine.resume"];
    if (s.state === "error") return ["panelRetry", "engine.resume"];
    return null;
  }

  function buttons(): void {
    const s = snapshot, busy = awaitingUpdate || (s ? componentBusy(s) || s.error?.code === "busy" : false);
    const terminal = completedUninstallReceipt !== null;
    const action = terminal ? null : primaryAction(s);
    primary.hidden = !action;
    if (action) { primary.textContent = t(action[0]); primaryOp = action[1]; }
    primary.disabled = acting || (primaryOp === "models.pause" && pausing);
    idleSelect.disabled = acting || busy || !s;
    stop.hidden = !s || !["loading", "benchmarking", "ready", "idle"].includes(s.state);
    removeModels.hidden = uninstall.hidden = !s;
    update.hidden = manualUpdate || !s || !componentUpdateOffered(s, targetVersion) || action?.[1] === "component.update" || awaitingUpdate;
    update.disabled = uninstall.disabled = acting || busy;
    removeModels.disabled = acting || busy || !s || s.storage.models_bytes === 0;
    stop.disabled = acting || awaitingUpdate || s?.error?.code === "busy" || s?.operation?.status === "running" || s?.operation?.status === "scheduled";
    finishRemoval.hidden = !terminal; finishRemoval.disabled = removingExtension;
    if (switchAction) {
      const parent = install.hidden ? (inSettings && !crashed ? controls : actions) : statusRow;
      if (switchAction.parentElement !== parent) {
        if (parent === controls) controls.prepend(switchAction);
        else parent.append(switchAction);
        switchAction.dataset.variant = parent === statusRow ? "ghost" : "outline";
      }
      if (!inSettings) switchAction.hidden = terminal || (install.hidden && !crashed);
    }
    // Settings only: the controls in one line, with the engine switch beside them.
    idleField.hidden = idleField.hidden || !s;
    controls.hidden = !inSettings || terminal;
    const actionRow = bar.el.hidden && updateInfo.hidden ? statusRow : barRow;
    if (actions.parentElement !== actionRow) {
      const focus = document.activeElement;
      actionRow.append(actions);
      if (focus instanceof HTMLElement && actions.contains(focus) && !focus.hidden) focus.focus({ preventScroll: true });
    }
    barRow.hidden = actionRow === statusRow;
  }

  function paint(reply: ComponentReply): void {
    if (reply.kind !== "ok") {
      snapshot = undefined;
      const inUse = reply.code === "busy";
      retryable = !inUse && (everConnected || reply.kind === "invalid" || !!actionError);
      const said = t(scheduledCleanup || scheduledUpdate ? "componentSystemWindow" : awaitingUninstall ? "componentRemoving" : awaitingUpdate ? "componentUpdating" : inUse ? "componentInUse" : reply.kind === "invalid" || everConnected ? "componentNeedsAttention" : "componentNotInstalled");
      summary.textContent = said;
      install.hidden = everConnected || awaitingUpdate || awaitingUninstall || inUse || reply.kind === "invalid";
      updateInfo.hidden = true;
      bar.el.hidden = percent.hidden = progressText.hidden = idleField.hidden = true;
      error.textContent = actionError; error.hidden = !actionError;
      // A host that was never reached is simply not installed; its transport message is noise.
      details.textContent = actionDetail || (everConnected || reply.kind === "invalid" ? reply.message ?? "" : "");
      details.hidden = !details.textContent;
      buttons(); onUpdate?.(reply, crashed); return;
    }
    const s = reply.snapshot; snapshot = s; everConnected = true;
    if (s.download.status !== "running") pausing = false;
    if (s.operation?.name === "uninstall" && s.operation.status === "completed" && s.operation.receipt) completedUninstallReceipt = s.operation.receipt;
    if (s.operation?.name === "uninstall" && s.operation.status === "scheduled") scheduledCleanup = true;
    scheduledUpdate = s.operation?.name === "update" && s.operation.status === "scheduled";
    if (s.operation?.status === "failed") awaitingUninstall = awaitingUpdate = scheduledCleanup = scheduledUpdate = false;
    if (awaitingUpdate && s.operation?.name !== "update" && s.state !== "updating") {
      awaitingUpdate = false;
      if (s.version === targetVersion) {
        updatedVersion = s.version;
        actionError = actionDetail = "";
      }
    }
    updateInfo.textContent = s.version && componentIsBehind(s.version, targetVersion) ? t("componentVersionUpdate", s.version, targetVersion)
      : updatedVersion && updatedVersion === s.version ? t("componentVersionUpdated", updatedVersion) : "";
    updateInfo.hidden = !updateInfo.textContent;
    const downloading = ["running", "paused", "failed"].includes(s.download.status);
    const label = completedUninstallReceipt ? t("componentCleanupDone") : awaitingUpdate && s.operation?.status === "completed" ? t("componentUpdating") : crashed ? t("componentNeedsAttention") : componentStateLabel(s);
    summary.textContent = label;
    if (manualUpdate && !componentUpdateOffered(s, targetVersion)) {
      manualUpdate = false;
      actionError = actionDetail = "";
    }
    install.hidden = !manualUpdate;
    idleField.hidden = !s.settings;
    // A status poll can finish while a selection is waiting to be submitted.
    if (s.settings && queued !== "engine.settings") {
      const value = String(s.settings.idle_unload_s);
      if (![...idleSelect.options].some((o) => o.value === value)) {
        const option = element("option", idleUnloadLabel(s.settings.idle_unload_s)); option.value = value; idleSelect.append(option);
      }
      idleSelect.value = value;
    }
    const counting = downloading && !completedUninstallReceipt;
    bar.el.hidden = !counting;
    percent.hidden = progressText.hidden = !counting || s.download.total_bytes <= 0;
    if (counting) {
      const total = s.download.total_bytes;
      bar.set(total > 0 ? Math.min(s.download.bytes_received, total) / total : null, s.download.status === "paused" ? "paused" : s.download.status === "failed" ? "failed" : "running", t("componentDownloading"));
      if (total > 0) {
        percent.textContent = `${Math.min(100, Math.floor((s.download.bytes_received * 100) / total))}%`;
        progressText.textContent = t("componentDownloadBytes", formatSize(s.download.bytes_received), formatSize(total));
      }
    }
    error.textContent = actionError || (crashed ? t("componentEngineCrashed") : s.error || s.download.error ? t("componentFailed") : "");
    error.hidden = !error.textContent;
    details.textContent = actionDetail || s.error?.message || s.download.error || ""; details.hidden = !details.textContent;
    buttons(); onUpdate?.(reply, crashed);
    if (completedUninstallReceipt && attemptedReceipt !== completedUninstallReceipt) void finishUninstall();
  }

  async function finishUninstall(): Promise<void> {
    const receipt = completedUninstallReceipt;
    if (!receipt || removingExtension) return;
    removingExtension = true; attemptedReceipt = receipt; buttons();
    try {
      const result = await finishNativeUninstall(receipt);
      if (!result.ok) { actionError = t("componentExtensionRemovalFailed"); actionDetail = result.error ?? ""; }
    } catch { actionError = t("componentExtensionRemovalFailed"); }
    finally {
      removingExtension = false;
      error.textContent = actionError; error.hidden = !actionError; buttons();
    }
  }

  function schedule(): void {
    if (timer !== undefined) clearTimeout(timer);
    if (!destroyed && document.visibilityState === "visible" && !completedUninstallReceipt) {
      const ms = awaitingUpdate || snapshot && componentBusy(snapshot) ? POLL_MS.busy : snapshot && componentReady(snapshot) ? POLL_MS.ready : POLL_MS.other;
      timer = setTimeout(() => void poll(), ms);
    }
  }

  async function poll(op?: Operation): Promise<void> {
    if (destroyed || pending || (!op && document.visibilityState !== "visible")) return;
    pending = true; acting = op !== undefined; buttons();
    const ac = new AbortController(); controller = ac;
    try {
      const payload = op === "engine.settings" ? {idle_unload_s: Number(idleSelect.value)} : op === "models.delete" || op === "component.uninstall" ? {confirm: true}
        : op === "component.update" ? {version: targetVersion} : undefined;
      const reply = await requestComponent(op ?? "status", payload, ac.signal);
      crashed = reply.kind === "ok" && await engineCrashed();
      if (destroyed || ac.signal.aborted) return;
      if (reply.kind === "rejected" && op) {
        pausing = false; awaitingUpdate = awaitingUninstall = false;
        // Older components accept only an unversioned update. Use the verified
        // installer so a browser-only release keeps its compatible native target.
        if (op === "component.update" && reply.code === "invalid_request") {
          manualUpdate = true;
          install.hidden = false;
          showCommand(true);
          actionError = t("componentManualUpdate");
          actionDetail = "";
        } else {
          actionError = t("componentFailed"); actionDetail = reply.message ?? "";
        }
        error.textContent = actionError; error.hidden = false; details.textContent = actionDetail; details.hidden = !actionDetail;
      } else {
        if (op && reply.kind !== "ok") { actionError = t("componentFailed"); pausing = false; }
        paint(reply);
      }
    } catch { if (!destroyed && !ac.signal.aborted) paint({ kind: "unavailable" }); }
    finally {
      pending = acting = false; controller = undefined; buttons();
      const next = queued; queued = undefined;
      if (next === "retry") { if (!destroyed) void retryEngine(); } else if (next && !destroyed) run(next); else schedule();
    }
  }

  async function engineCrashed(): Promise<boolean> {
    try {
      const status = await browser.runtime.sendMessage({action: ACTIONS.GET_BACKEND_STATUS}) as BackendStatus | undefined;
      return status?.server.code === "engine_crashed";
    } catch { return false; }
  }

  /** Retry: the worker may start the engine again (a probe is a Retry), then read it all again. */
  async function retryEngine(): Promise<void> {
    if (destroyed) return;
    if (pending) { queued = "retry"; return; }
    pending = acting = true; buttons();
    try { await browser.runtime.sendMessage({action: ACTIONS.GET_BACKEND_STATUS, probe: true}); } catch { /* the poll says */ }
    pending = acting = false;
    run();
  }

  function run(op?: Operation): void {
    if (destroyed) return;
    if (pending) { if (op) queued = op; return; }
    if (timer !== undefined) clearTimeout(timer);
    actionError = actionDetail = "";
    if (op === "component.uninstall") awaitingUninstall = true;
    if (op === "component.update") { awaitingUpdate = true; updatedVersion = null; }
    void poll(op);
  }
  const visibility = (): void => {
    if (document.visibilityState === "visible") run();
    else { if (timer !== undefined) clearTimeout(timer); controller?.abort(); }
  };
  document.addEventListener("visibilitychange", visibility);
  buttons(); void poll();
  return { refresh: () => run(), destroy() {
    destroyed = true; controller?.abort(); if (timer !== undefined) clearTimeout(timer);
    if (dialog.open) dialog.close(); document.removeEventListener("visibilitychange", visibility);
  } };
}
