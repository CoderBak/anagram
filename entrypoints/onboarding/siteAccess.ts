import { browser } from "#imports";
import { t, tn } from "../../lib/i18n";
import { accessSummary, requestAccess } from "../../lib/access/grant";
import { ALL_SITES, sitePattern } from "../../lib/access/patterns";

/** A pasted page or bare hostname grants only that website, never a wildcard. */
function websitePattern(input: string): string | null {
  const address = input.trim();
  if (!address || /^[/?#]/.test(address) || address.includes("\\")) return null;
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(address) ? address : `https://${address}`);
    // Chromium can serialize a literal "*" as "%2A" inside a hostname.
    if (url.username || url.password || !/^[a-z0-9._-]+$/i.test(url.hostname)) return null;
    return sitePattern(url.href);
  } catch { return null; }
}

export function mountSetupAccess(onAccess: (granted: boolean) => void): void {
  const all = document.querySelector<HTMLButtonElement>("#allowAllSites")!;
  const add = document.querySelector<HTMLButtonElement>("#addSite")!;
  const form = document.querySelector<HTMLFormElement>("#grantSite")!;
  const address = document.querySelector<HTMLInputElement>("#siteAddress")!;
  const submit = document.querySelector<HTMLButtonElement>("#allowSite")!;
  const status = document.getElementById("siteStatus")!;
  const manage = document.getElementById("manageAccess")!;
  const message = document.getElementById("grantMessage")!;
  let pending = false;
  let revision = 0;

  function showForm(open: boolean): void {
    add.setAttribute("aria-expanded", String(open));
    form.hidden = !open;
    if (open) address.focus();
  }

  async function refresh(): Promise<void> {
    const current = ++revision;
    const access = await accessSummary();
    if (current !== revision) return;
    const hasAccess = access.all || access.sites.length > 0;
    all.hidden = add.hidden = access.all;
    manage.hidden = !hasAccess;
    if (access.all) showForm(false);
    let summary = "";
    if (access.all) summary = t("onbAllAllowed");
    else if (access.sites.length === 1) summary = t("onbSiteAllowed", access.sites[0]!.replace(/\/\*$/, ""));
    else if (hasAccess) summary = tn("accessSites", access.sites.length);
    if (status.textContent !== summary) status.textContent = summary;
    all.disabled = add.disabled = submit.disabled = address.disabled = pending;
    onAccess(hasAccess);
  }

  async function grant(origins: string[]): Promise<void> {
    if (pending) return;
    // The permission prompt must open in the original button click or form submission.
    const result = requestAccess(origins);
    pending = true;
    all.disabled = add.disabled = submit.disabled = address.disabled = true;
    message.hidden = true;
    const accepted = await result;
    pending = false;
    if (accepted) {
      form.reset();
      showForm(false);
    } else {
      message.textContent = t("onbAccessDeclined");
      message.hidden = false;
    }
    await refresh();
    if (document.activeElement !== document.body && !document.getElementById("site-access")!.contains(document.activeElement)) return;
    if (!form.hidden) address.focus();
    else if (all.hidden) manage.focus();
    else if (accepted) add.focus();
    else all.focus();
  }

  all.addEventListener("click", () => void grant(ALL_SITES));
  add.addEventListener("click", () => {
    message.hidden = true;
    showForm(form.hidden);
  });
  address.addEventListener("input", () => address.setCustomValidity(""));
  form.addEventListener("submit", event => {
    event.preventDefault();
    const origin = websitePattern(address.value);
    if (origin) void grant([origin]);
    else {
      address.setCustomValidity(t("onbInvalidSite"));
      address.reportValidity();
    }
  });
  browser.permissions.onAdded.addListener(() => void refresh());
  browser.permissions.onRemoved.addListener(() => void refresh());
  void refresh();
}
