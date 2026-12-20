import type { CSSStyleRule } from "happy-dom";
import { Window } from "happy-dom";
import { fileURLToPath } from "node:url";
import { getPostCssPlugins } from "next/dist/build/webpack/config/blocks/css/plugins";
import { describe, expect, it } from "@rstest/core";
import { readScopedDefaultTheme, themeImportRuntime } from "../../scripts/scoped-default-theme.mts";

const appDirectory = fileURLToPath(new URL("../../", import.meta.url));

describe("registered themes do not inherit the legacy raw AKROS palette", () => {
  it("executes the real token import and preserves all token values and their order", async () => {
    const { css, source } = await themeImportRuntime.runPromise(readScopedDefaultTheme);
    const window = new Window();
    try {
      const root = window.document.documentElement;
      const isStyleRule = (rule: InstanceType<typeof window.CSSRule>): rule is CSSStyleRule =>
        Object.prototype.isPrototypeOf.call(window.CSSStyleRule.prototype, rule);
      const declarations = (stylesheet: string) => {
        const sheet = new window.CSSStyleSheet();
        sheet.replaceSync(stylesheet);
        return sheet.cssRules.flatMap((rule) => {
          if (!isStyleRule(rule) || !root.matches(rule.selectorText)) {
            return [];
          }
          return Array.from({ length: rule.style.length }, (_, index) => {
            const name = rule.style.item(index);
            return [name, rule.style.getPropertyValue(name), rule.style.getPropertyPriority(name)];
          });
        });
      };
      const defaults = declarations(source);
      expect(defaults.length).toBeGreaterThan(0);
      expect(declarations(css)).toEqual(defaults);
      for (const theme of ["business", "akros", "n1"]) {
        root.dataset.theme = theme;
        expect(declarations(css)).toHaveLength(0);
      }
    } finally {
      await window.happyDOM.close();
    }
  });

  it("loads through Next's actual PostCSS configuration and plugin loader", async () => {
    const plugins = await getPostCssPlugins(appDirectory, []);
    const [loadPlugin] = plugins;
    if (loadPlugin === undefined || !("postcss" in loadPlugin) || loadPlugin.postcss !== true) {
      throw new TypeError("Next did not return its PostCSS plugin factory");
    }
    const plugin = loadPlugin();
    expect(plugin).toMatchObject({ postcssPlugin: "storefront-scoped-default-theme" });
  });
});
