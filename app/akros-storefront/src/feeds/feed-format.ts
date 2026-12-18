import type { StoreCurrency } from "@/lib/format";
import { localizeHref } from "@/ontos/market-locale";
import type { FeedItem } from "./catalog-walk";

/** What every feed of one market and origin is written with. */
export interface FeedContext {
  /** Store name (`AKROS`). */
  brandName: string;
  /** Store description in the market language. */
  channelDescription: string;
  currency: StoreCurrency;
  locale: string;
  /** Public origin of the shop (`https://shop.example`), no trailing slash. */
  origin: string;
}

/** One feed format: the document head, one item (empty when the format cannot list it) and the tail. */
export interface FeedFormat {
  head: (context: FeedContext) => string;
  item: (item: FeedItem, context: FeedContext) => string;
  tail: (context: FeedContext) => string;
}

// XML 1.0 forbids C0 controls other than tab, line feed and carriage return, and lone surrogates.
const INVALID_XML = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;
const ESCAPES = new Map([
  ["'", "&apos;"],
  ['"', "&quot;"],
  ["&", "&amp;"],
  ["<", "&lt;"],
  [">", "&gt;"],
]);

/** Text content or attribute value, escaped and stripped of characters XML cannot carry. */
export const xmlText = (value: string): string =>
  value
    .replaceAll(INVALID_XML, "")
    .replaceAll(/["&'<>]/gu, (character) => ESCAPES.get(character) ?? "");

/** `<NAME>text</NAME>`, or nothing when the value is absent or blank. */
export const element = (name: string, value: string | undefined): string =>
  value === undefined || value.trim() === "" ? "" : `<${name}>${xmlText(value.trim())}</${name}>`;

/** Minor units as a decimal amount with two places (`12345` → `123.45`). */
export const amount = (minor: number): string => (minor / 100).toFixed(2);

/** The item's page in the market: absolute, in the market's own page words (`/sk/produkt/…`). */
export const pageUrl = (item: FeedItem, context: FeedContext): string =>
  `${context.origin}${localizeHref(item.path, context.locale)}`;

/** Absolute image URL; same-origin photo paths (`/obrazky/…`) get the shop origin. */
export const imageUrl = (item: FeedItem, context: FeedContext): string | undefined => {
  const { imageSrc } = item;
  if (imageSrc?.startsWith("/") === true) {
    return `${context.origin}${imageSrc}`;
  }
  return imageSrc;
};

/** A description's paragraphs and lines joined into one line. */
export const plainText = (value: string | undefined): string | undefined => {
  const text = (value ?? "")
    .split(/\s/u)
    .filter((word) => word !== "")
    .join(" ");
  return text === "" ? undefined : text;
};
