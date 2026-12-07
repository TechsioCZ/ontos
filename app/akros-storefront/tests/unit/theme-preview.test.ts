// @vitest-environment node
import { describe, expect, it } from "vitest";
import { builtInBrands } from "@techsio/ui-kit/theme/built-in-brands";
import {
  previewThemes,
  registeredTheme,
  resolveThemeChoice,
  themePreviewEnabled,
} from "@/theme-preview/config";

const choose = (query = "", sessionTheme?: string, enabled = true) =>
  resolveThemeChoice(enabled, new URLSearchParams(query), sessionTheme);

describe("DEV theme preview is presentation-only and request-scoped", () => {
  it("uses the real registered themes, not separate storefront brands or layouts", () => {
    expect(previewThemes).toEqual(builtInBrands.map(({ key, label }) => ({ key, label })));
    expect(previewThemes.map(({ key }) => key).toSorted()).toEqual(["akros", "business", "n1"]);
    expect(registeredTheme("sroubshop")).toBeUndefined();
  });

  it("requires the exact explicit deployment opt-in, including on production-mode DEV servers", () => {
    for (const value of [undefined, "false", "1", "TRUE", " true "]) {
      expect(themePreviewEnabled({ STOREFRONT_THEME_PREVIEW_ENABLED: value })).toBe(false);
    }
    const deployedEnv = { NODE_ENV: "production", STOREFRONT_THEME_PREVIEW_ENABLED: "true" };
    expect(themePreviewEnabled(deployedEnv)).toBe(true);
    expect(choose("theme=n1", "business", false)).toEqual({ kind: "disabled" });
    expect(choose("theme=invalid", "invalid", false)).toEqual({ kind: "disabled" });
  });

  it("defaults only an absent preference to AKROS, then honours the session or explicit URL", () => {
    expect(choose()).toEqual({ kind: "selected", remember: false, theme: "akros" });
    expect(choose("", "business")).toEqual({
      kind: "selected",
      remember: false,
      theme: "business",
    });
    expect(choose("theme=n1", "business")).toEqual({
      kind: "selected",
      remember: true,
      theme: "n1",
    });
    expect(choose("theme=akros", "invalid")).toEqual({
      kind: "selected",
      remember: true,
      theme: "akros",
    });
  });

  it("rejects unknown, empty and ambiguous choices rather than silently substituting another theme", () => {
    for (const query of [
      "theme=unknown",
      "theme=",
      "theme=N1",
      "theme=n1&theme=akros",
      "theme=n1&theme=n1",
      "theme=__proto__",
      "theme=%3Cscript%3E",
    ]) {
      expect(choose(query)).toEqual({ kind: "invalid" });
    }
    expect(choose("", "unknown")).toEqual({ kind: "invalid" });
  });

  it("does not mutate environment, request parameters or any commerce identity", () => {
    const env = Object.freeze({ STOREFRONT_THEME_PREVIEW_ENABLED: "true" });
    const search = new URLSearchParams("q=screw&variant=123&theme=n1&page=2");
    const before = search.toString();
    expect(resolveThemeChoice(themePreviewEnabled(env), search, "akros")).toEqual({
      kind: "selected",
      remember: true,
      theme: "n1",
    });
    expect(search.toString()).toBe(before);
    expect(env).toEqual({ STOREFRONT_THEME_PREVIEW_ENABLED: "true" });
    expect(choose("theme=business")).toEqual({
      kind: "selected",
      remember: true,
      theme: "business",
    });
    expect(choose()).toEqual({ kind: "selected", remember: false, theme: "akros" });
  });
});
