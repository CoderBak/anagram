import { browser, storage } from "#imports";
import { t, type MessageKey } from "../i18n";
import { settings } from "../settings/settings";
import { CALIBRATION } from "../contract";
import { ACTIONS, type BackendStatus } from "../messaging/protocol";
import { detectorThreshold, type FlagFrom } from "../render/flagLevel";
import { bindSelect } from "./boundSetting";

export function mountReadingPreferences(host: HTMLElement): void {
  function field(id: string, title: MessageKey, choices: [string, MessageKey][]): HTMLSelectElement {
    const label = document.createElement("label");
    label.htmlFor = id;
    label.textContent = t(title);
    const select = document.createElement("select");
    select.id = id;
    select.className = "select";
    for (const [value, key] of choices) select.add(new Option(t(key), value));
    const group = document.createElement("div");
    group.className = "field";
    group.append(label, select);
    host.append(group);
    return select;
  }

  const flagFrom = field("flagFrom", "optFlagFrom", [["light", "optFlagLight"], ["ai", "optFlagAi"]]);
  const displayMode = field("displayMode", "optChips", [["all", "optEveryParagraph"], ["flagged", "popupFlaggedOnly"]]);
  const underline = field("underline", "optUnderline", [
    ["flagged", "optUnderlineFlagged"], ["all", "optEveryParagraph"], ["off", "optUnderlineOff"],
  ]);

  settings.displayMode.watch(bindSelect(displayMode, settings.displayMode));
  let legacy = false;
  const refreshFlag = bindSelect<FlagFrom>(flagFrom, {
    getValue: async () => {
      const [previous, current] = await Promise.all([settings.flagFrom.getValue(), settings.detectorFlagFrom.getValue()]);
      return legacy ? previous : detectorThreshold(previous, current);
    },
    setValue: async (value) => {
      if (!legacy) return settings.detectorFlagFrom.setValue(value === "light" ? "light" : "ai");
      const previous = await settings.flagFrom.getValue();
      if (await settings.detectorFlagFrom.getValue() === null) {
        await storage.setItems([{ key: settings.detectorFlagFrom.key, value: detectorThreshold(previous, null) },
          { key: settings.flagFrom.key, value }]);
      } else await settings.flagFrom.setValue(value);
    },
  });
  settings.flagFrom.watch(refreshFlag);
  settings.detectorFlagFrom.watch(refreshFlag);
  let revision = 0;
  flagFrom.disabled = true;
  async function refreshModel(): Promise<void> {
    const request = ++revision;
    const status = await browser.runtime.sendMessage({ action: ACTIONS.GET_BACKEND_STATUS }).catch(() => null) as BackendStatus | null;
    if (request !== revision) return;
    flagFrom.disabled = false;
    const next = status?.model?.calibration === CALIBRATION;
    if (legacy === next) return;
    legacy = next;
    flagFrom.replaceChildren(...(legacy ? [
      new Option(t("optFlagLegacyLight"), "light"), new Option(t("optFlagLegacyHeavy"), "heavy"), new Option(t("optFlagAi"), "ai"),
    ] : [new Option(t("optFlagLight"), "light"), new Option(t("optFlagAi"), "ai")]));
    await refreshFlag();
  }
  void refreshModel();
  window.addEventListener("focus", refreshModel);
  flagFrom.addEventListener("focus", refreshModel);
  const refreshUnderlines = bindSelect<"flagged" | "all" | "off">(underline, {
    getValue: async () => {
      const [enabled, scope] = await Promise.all([settings.showHighlights.getValue(), settings.underlineScope.getValue()]);
      return enabled ? scope : "off";
    },
    setValue: (value) => value === "off" ? settings.showHighlights.setValue(false) : storage.setItems([
      { key: settings.underlineScope.key, value },
      { key: settings.showHighlights.key, value: true },
    ]),
  });
  settings.showHighlights.watch(refreshUnderlines);
  settings.underlineScope.watch(refreshUnderlines);
}
