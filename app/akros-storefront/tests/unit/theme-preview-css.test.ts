// @vitest-environment node
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { getPostCssPlugins } from "next/dist/build/webpack/config/blocks/css/plugins";
import { describe, expect, it } from "vitest";
import { readScopedDefaultTheme, themeImportRuntime } from "../../scripts/scoped-default-theme.mts";

const appDirectory = fileURLToPath(new URL("../../", import.meta.url));

describe("registered themes do not inherit the legacy raw AKROS palette", () => {
  it("executes the real token import and preserves all token values and their order", async () => {
    const { css, file, source } = await themeImportRuntime.runPromise(readScopedDefaultTheme);
    const original = await readFile(file, "utf-8");
    expect(source).toBe(original);
    expect(css).toBe(original.replace(":root {", ":root:where(:not([data-theme])) {"));
    expect(css).not.toContain(":root {");
    expect(css).toContain(":root:where(:not([data-theme])) {");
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

  it("uses the kit's actual scoped brand registry without editing or copying it", async () => {
    const css = await readFile(
      new URL(import.meta.resolve("@techsio/ui-kit/tokens/figma/brand-overrides")),
      "utf-8",
    );
    for (const theme of ["business", "akros", "n1"]) {
      expect(css).toContain(`[data-theme="${theme}"]`);
    }
  });
});
