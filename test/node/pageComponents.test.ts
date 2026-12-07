import postcss from "postcss";
import { expect, it } from "vitest";
import { pageComponents } from "../../scripts/pageComponents";

it("removes unused Vega widgets while preserving shared native-control selectors and specificity", async () => {
  const unused = [
    "[data-popover], [data-tooltip]",
    ":is(.sidebar nav, .select:not(select) [role=option])",
    ":is(.field > input[type=range], .input[type=range]):focus-visible",
    ":where(:is([data-tooltip], [data-popover]))",
  ];
  const shared = [
    ".btn:not([data-tooltip])",
    ":is(.field > select, .select:not(select)):disabled",
    "select.select:focus, [data-tooltip]",
    ":is(.input[type=radio], .input[type=checkbox]):checked",
  ];
  const css = `@layer components { ${[...unused, ...shared].map(s => s + "{color:red}").join("")} }`;
  const { root } = await postcss([pageComponents()]).process(css, {from: "basecoat-vega.cdn.min.css"});
  const selectors: string[] = [];
  root.walkRules(rule => { selectors.push(rule.selector); });
  expect(selectors).toEqual(shared);
});
