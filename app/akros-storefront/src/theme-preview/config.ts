import { builtInBrands } from "@techsio/ui-kit/theme/built-in-brands";

// Presentation only: never use this choice in an OntOS request, brand profile or cart key.
export const THEME_QUERY = "theme";
export const THEME_COOKIE = "storefront-preview-theme";
export const THEME_HEADER = "x-storefront-preview-theme";
export const previewThemes = builtInBrands.map(({ key, label }) => ({ key, label }));

// DEV deployment opt-in, not NODE_ENV: the deployed DEV Next server also runs in production mode.
export const themePreviewEnabled = (env?: { readonly STOREFRONT_THEME_PREVIEW_ENABLED?: string }) =>
  (env === undefined
    ? process.env.STOREFRONT_THEME_PREVIEW_ENABLED
    : env.STOREFRONT_THEME_PREVIEW_ENABLED) === "true";

export const registeredTheme = (value: string) =>
  previewThemes.find(({ key }) => key === value)?.key;

export type ThemeChoice =
  | { kind: "disabled" }
  | { kind: "invalid" }
  | { kind: "selected"; remember: boolean; theme: string };

export const resolveThemeChoice = (
  enabled: boolean,
  searchParams: URLSearchParams,
  sessionTheme: string | undefined,
): ThemeChoice => {
  if (!enabled) {
    return { kind: "disabled" };
  }
  const values = searchParams.getAll(THEME_QUERY);
  if (values.length > 1) {
    return { kind: "invalid" };
  }
  const theme = registeredTheme(values[0] ?? sessionTheme ?? "akros");
  if (theme === undefined) {
    return { kind: "invalid" };
  }
  return { kind: "selected", remember: values.length === 1, theme };
};
