"use client";
import type { Dictionary } from "@/i18n";
import { Unavailable } from "./unavailable";

/** The whole document when the root layout itself failed: no market, brand or stylesheet is known. */
export const GlobalErrorPage = ({
  dictionary,
  lang,
  reset,
}: {
  dictionary: Dictionary;
  lang: string;
  reset: () => void;
}) => (
  <html lang={lang}>
    <head>
      {/* Replaces the root layout, so no brand is known here: a brand-neutral title. */}
      <title>{`${dictionary.errorPages.unavailableTitle} | DEMO`}</title>
      <meta content="noindex, nofollow, noarchive" name="robots" />
    </head>
    <body style={{ margin: 0 }}>
      <Unavailable dictionary={dictionary} reset={reset} />
    </body>
  </html>
);
