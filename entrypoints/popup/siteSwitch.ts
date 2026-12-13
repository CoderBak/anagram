import { t } from "../../lib/i18n";
import type { SiteRule } from "../../lib/settings/settings";
import { isInherited } from "../../lib/settings/siteSwitch";

/** Explain the wider scope only when another domain supplies the rule. */
export function inheritedRuleNote(host: string, rule: SiteRule | null): string {
  return rule && isInherited(host, rule) ? t("popupInheritedRule", rule.host) : "";
}
