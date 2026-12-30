import type { PerLocale } from "./types";

/** AKROS sells only in Czechia: its one text is the answer for every chrome language. */
export const inCzech = <T>(text: T): PerLocale<T> => ({ cs: text, en: text, sk: text });
