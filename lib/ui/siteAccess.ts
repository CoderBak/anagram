// The website permission is shared by Settings and setup. The browser owns its state.
import { browser } from "#imports";
import { t, tn } from "../i18n";
import { ALL_SITES } from "../access/patterns";
import { accessSummary, requestAccess, withdrawAccess } from "../access/grant";
import { switchInput } from "./switchInput";
import "./rows.css";

export function mountSiteAccess(host: HTMLElement, { hint = false }: { hint?: boolean } = {}): void {
  const row = document.createElement("div"); row.className = "row"; row.id = "site-access";
  const toggle = switchInput("accessAll");
  toggle.disabled = true;
  const label = document.createElement("label"); label.htmlFor = toggle.id; label.textContent = t("accessAllowAll");
  const body = document.createElement("div"); body.className = "row-body"; body.append(toggle);
  const note = document.createElement("p"); note.className = "row-note"; note.id = "accessHint";
  note.hidden = true; note.textContent = t("accessHint");
  const error = document.createElement("p"); error.className = "row-error"; error.hidden = true; error.setAttribute("role", "alert");
  row.append(label, body, note, error);

  // With the global switch off, readers can still see and remove individually granted sites.
  const individual = document.createElement("div"); individual.className = "row"; individual.hidden = true;
  const count = document.createElement("span"); count.className = "row-label";
  const actions = document.createElement("div"); actions.className = "row-body";
  const remove = document.createElement("button"); remove.type = "button"; remove.className = "btn";
  remove.dataset.variant = "outline"; remove.dataset.size = "sm"; remove.textContent = t("accessWithdraw");
  actions.append(remove); individual.append(count, actions);
  host.append(row, individual);

  let revision = 0;
  let busy = false;
  let granted = false;
  let sites: string[] = [];
  async function refresh(): Promise<void> {
    const current = ++revision;
    const summary = await accessSummary();
    if (current !== revision) return;
    granted = toggle.checked = summary.all;
    sites = summary.sites;
    toggle.disabled = remove.disabled = busy;
    individual.hidden = granted || !sites.length;
    count.textContent = tn("accessSites", sites.length);
    note.hidden = !hint || granted;
    if (note.hidden) toggle.removeAttribute("aria-describedby");
    else toggle.setAttribute("aria-describedby", note.id);
  }

  async function confirm(change: Promise<boolean>, removing: boolean): Promise<void> {
    busy = toggle.disabled = remove.disabled = true;
    error.hidden = true;
    toggle.checked = granted;
    try {
      const accepted = await change;
      if (!accepted && removing) {
        error.textContent = t("accessRemoveFailed");
        error.hidden = false;
      }
    } catch {
      error.textContent = t("optSaveFailed");
      error.hidden = false;
    } finally {
      busy = false;
      await refresh();
    }
  }
  toggle.addEventListener("change", () => {
    const adding = toggle.checked;
    // Request directly in the gesture, before awaiting or reading any settings.
    const change = adding ? requestAccess(ALL_SITES) : withdrawAccess(ALL_SITES);
    void confirm(change, !adding);
  });
  remove.addEventListener("click", () => void confirm(withdrawAccess(sites), true));
  browser.permissions.onAdded.addListener(() => void refresh());
  browser.permissions.onRemoved.addListener(() => void refresh());
  void refresh();
}
