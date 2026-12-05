import "server-only";
import { headers } from "next/headers";
import { registeredTheme, themePreviewEnabled, THEME_HEADER } from "./config";

/** Read only the proxy's request-scoped presentation choice, never commerce identity. */
export const getRequestTheme = async () => {
  const requestHeaders = themePreviewEnabled() ? await headers() : null;
  return requestHeaders === null
    ? undefined
    : registeredTheme(requestHeaders.get(THEME_HEADER) ?? "akros");
};
