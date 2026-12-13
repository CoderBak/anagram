// lib/ui/boundSetting.ts — a Settings switch or select bound straight to one stored setting.
//
// The control shows what storage holds and writes whatever the user picks. A write that
// storage refuses puts the control back to what storage still holds, so the page never
// claims a setting that did not take. Announce the failure beside that control.
import { t } from "../i18n";
import { createLogger } from "../log";

const log = createLogger("options");

type Stored<T> = { getValue(): Promise<T>; setValue(value: T): Promise<void> };
type Control = { addEventListener(type: "change", listener: () => void): void };

function bind<T>(el: Control, item: Stored<T>, read: () => T, show: (value: T) => void): () => Promise<void> {
  let revision = 0;
  let confirmed: T | undefined;
  let feedback: HTMLElement | undefined;
  function report(failure: "read" | "save" | null, error?: unknown): void {
    if (!failure) { feedback?.remove(); feedback = undefined; return; }
    const row = typeof HTMLElement !== "undefined" && el instanceof HTMLElement && el.closest(".row, .field");
    if (!row) { log.error(`could not ${failure} a setting`, error); return; }
    log.warn(`could not ${failure} a setting`, error);
    if (!feedback) {
      feedback = document.createElement("p");
      feedback.className = "row-error";
      feedback.setAttribute("role", "alert");
      row.append(feedback);
    }
    feedback.textContent = t(failure === "read" ? "optReadFailed" : "optSaveFailed");
  }
  const load = async (failedWrite?: { error: unknown }): Promise<void> => {
    const requested = ++revision;
    try {
      const value = await item.getValue();
      if (requested !== revision) return;
      confirmed = value;
      show(value);
      report(failedWrite ? "save" : null, failedWrite?.error);
    } catch (error) {
      if (requested !== revision) return;
      if (confirmed !== undefined) show(confirmed);
      report("read", error);
    }
  };
  void load();
  el.addEventListener("change", () => {
    const requested = ++revision;
    const value = read();
    void item.setValue(value).then(() => {
      if (requested === revision) { confirmed = value; report(null); }
    }, (error) => {
      if (requested === revision) return load({ error });
    });
  });
  return () => load();
}

export function bindToggle(el: Control & { checked: boolean }, item: Stored<boolean>): () => Promise<void> {
  return bind(el, item, () => el.checked, (v) => { el.checked = v; });
}

export function bindSelect<T extends string>(el: Control & { value: string }, item: Stored<T>): () => Promise<void> {
  return bind(el, item, () => el.value as T, (v) => { el.value = v; });
}
