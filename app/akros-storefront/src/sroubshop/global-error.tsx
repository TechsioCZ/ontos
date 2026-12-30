"use client";
import { GlobalErrorPage } from "@/ontos/global-error-page";
import { dictionaryFor, dictionaryLanguage } from "./dictionaries";

export const TranslatedGlobalError = ({ locale, reset }: { locale: string; reset: () => void }) => (
  <GlobalErrorPage
    dictionary={dictionaryFor(locale)}
    lang={dictionaryLanguage(locale)}
    reset={reset}
  />
);
