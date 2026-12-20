// Happy DOM 21's DOMParser selects the preceding option when the last option has selected="".
// JSDOM is the existing standards-based form environment; retain both SSR markup and FormData checks.
import { afterEach, describe, expect, it, rstest } from "@rstest/core";
import { renderToStaticMarkup } from "react-dom/server";
import { SearchParamsContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { getRequestTheme } from "@/theme-preview/request";
import { ThemePreviewSelector } from "@/theme-preview/selector";
import { THEME_HEADER } from "@/theme-preview/config";
import { nextRequest } from "../support/next-request";

const params = new URLSearchParams("q=bolt&filter=one&filter=two&filter=one&theme=akros");

afterEach(() => {
  rstest.unstubAllEnvs();
});

describe("real request-backed SSR preview controls", () => {
  it.each(["akros", "business", "n1"])(
    "renders %s with working native form values and no module replacements",
    async (selectedTheme) => {
      rstest.stubEnv("STOREFRONT_THEME_PREVIEW_ENABLED", "true");
      const context = nextRequest(
        `https://ontos-akros.web-revolution.cz/cs/vyhledavani?${params}`,
        {
          headers: { [THEME_HEADER]: selectedTheme },
        },
      );
      try {
        await context.run(async () => {
          const theme = await getRequestTheme();
          expect(theme).toBe(selectedTheme);
          if (theme === undefined) {
            throw new TypeError("The real request did not resolve its registered theme");
          }
          const html = renderToStaticMarkup(
            <SearchParamsContext.Provider value={params}>
              <ThemePreviewSelector theme={theme} />
            </SearchParamsContext.Provider>,
          );
          const page = new DOMParser().parseFromString(html, "text/html");
          const form = page.forms.item(0);
          if (form === null) {
            throw new TypeError("The SSR selector did not produce its native form");
          }
          const values = new FormData(form);
          expect(form.method).toBe("get");
          expect(form.getAttribute("action")).toBeNull();
          expect(html).toContain(`value="${selectedTheme}" selected=""`);
          expect(page.querySelector("select")?.value).toBe(selectedTheme);
          expect(values.getAll("theme")).toEqual([selectedTheme]);
          expect(values.get("q")).toBe("bolt");
          expect(values.getAll("filter")).toEqual(["one", "two", "one"]);
          expect(page.querySelectorAll("option")).toHaveLength(3);
          expect(page.querySelector('button[type="submit"]')).not.toBeNull();
          expect(page.body.textContent).toContain("N1 is a token theme, not the N1 layout");
        });
      } finally {
        await context.close();
      }
    },
  );

  it("does not even access request headers when the deployment gate is disabled", async () => {
    rstest.stubEnv("STOREFRONT_THEME_PREVIEW_ENABLED", "false");
    expect(await getRequestTheme()).toBeUndefined();
  });

  it("defaults an enabled request without a preference to AKROS", async () => {
    rstest.stubEnv("STOREFRONT_THEME_PREVIEW_ENABLED", "true");
    const context = nextRequest();
    try {
      expect(await context.run(getRequestTheme)).toBe("akros");
    } finally {
      await context.close();
    }
  });
});
