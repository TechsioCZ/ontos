import { createHash } from "node:crypto";
import { parseFragment } from "parse5";
import type { DefaultTreeAdapterTypes } from "parse5";
import type { StoreCurrency } from "@/lib/format";
import { localizeHref } from "@/ontos/market-href";
import type { FeedItem } from "./catalog-walk";

/** What every feed of one market and origin is written with. */
export interface FeedContext {
  /** Store name (`AKROS`). */
  brandName: string;
  /** Store description. */
  channelDescription: string;
  /** ISO 3166-1 alpha-2 codes of the countries the market sells to. */
  countries: readonly string[];
  currency: StoreCurrency;
  locale: string;
  /** Public origin of the shop (`https://shop.example`), no trailing slash. */
  origin: string;
}

/** Preserve public IDs where allowed. Reserve a namespace for longer/unsupported IDs (e.g. Symmy UUIDs)
 * rather than dropping the offer or truncating away the part that distinguishes it. */
export const feedId = (id: string, allowed: RegExp): string =>
  allowed.test(id) && !id.startsWith("h_")
    ? id
    : `h_${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;

/** One feed format: the document head, one item and the tail. */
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

const fractionDigits = new Map<StoreCurrency, number>();

/** XML prices use a decimal point, no grouping and the offer currency's minor units. */
export const amount = ({
  currency,
  priceMinor,
}: Pick<FeedItem, "priceMinor" | "currency">): string => {
  let digits = fractionDigits.get(currency);
  if (digits === undefined) {
    digits = new Intl.NumberFormat("en", { currency, style: "currency" }).resolvedOptions()
      .maximumFractionDigits;
    if (digits === undefined) {
      throw new RangeError(`Missing minor unit for ${currency}`);
    }
    fractionDigits.set(currency, digits);
  }
  return (priceMinor / 10 ** digits).toFixed(digits);
};

/** The item's absolute page address in the market (`https://shop.example/cs/produkt/…`). */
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

/** Index visible copy, not markup, scripts or styles. Keep technical plain text (e.g. 2 < 3) intact. */
const visibleText = (value: string): string => {
  if (!value.includes("<") && !value.includes("&")) {
    return value;
  }
  const stack: DefaultTreeAdapterTypes.ChildNode[] = parseFragment(value).childNodes.toReversed();
  const parts: string[] = [];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node !== undefined && "value" in node) {
      parts.push(node.value);
    } else if (
      node !== undefined &&
      "tagName" in node &&
      !["script", "style", "template"].includes(node.tagName)
    ) {
      stack.push(...node.childNodes.toReversed());
    }
  }
  return parts.join(" ");
};

export const plainText = (value: string | undefined): string | undefined => {
  const text = visibleText(value ?? "")
    .replaceAll(/\s+/gu, " ")
    .trim();
  return text === "" ? undefined : text;
};
