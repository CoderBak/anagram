// Extension pages use these Vega components. Keep the original reset, theme, media
// queries, native elements and shared form selectors when building their stylesheet.
import type { Plugin } from "postcss";
import selectorParser from "postcss-selector-parser";

const components = new Set(["btn", "card", "field", "fieldset", "input", "label", "select",
  "table", "table-container", "textarea", "progress", "badge"]);

const unusedWidgets = new Set(["sidebar", "combobox", "input-group", "dialog", "alert-dialog"]);
const parser = selectorParser();

/** Only inspect requirements in positive selectors. A shared form rule can have a
 * native control in one branch and an unused widget in another. */
function requiresUnusedWidget(selector: selectorParser.Selector): boolean {
  return selector.nodes.some((node, i) => {
    if (node.type === "class") return unusedWidgets.has(node.value) ||
      (node.value === "select" && selector.nodes[i + 1]?.toString() === ":not(select)");
    if (node.type === "attribute") return node.attribute === "data-popover" || node.attribute === "data-tooltip" ||
      (node.operator === "=" && ((node.attribute === "type" && node.value === "range") ||
        (node.attribute === "role" && node.value === "radiogroup")));
    return node.type === "pseudo" && (node.value === ":is" || node.value === ":where") &&
      node.nodes.every(requiresUnusedWidget);
  });
}

export function pageComponents(): Plugin {
  return {
    postcssPlugin: "anagram-page-components",
    Once(root) {
      if (!root.source?.input.file?.endsWith("basecoat-vega.cdn.min.css")) return;
      root.walkAtRules("layer", layer => {
        if (layer.params !== "components") return;
        layer.walkRules(rule => {
          if (parser.astSync(rule.selector).nodes.every(selector =>
            (selector.first?.type === "class" && !components.has(selector.first.value)) ||
            requiresUnusedWidget(selector))) rule.remove();
        });
        layer.walkAtRules(rule => { if (rule.nodes?.length === 0) rule.remove(); });
      });
    },
  };
}
