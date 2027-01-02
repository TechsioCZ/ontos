import type { FeedItem } from "./catalog-walk";
import { amount, element, feedId, imageUrl, pageUrl, xmlText } from "./feed-format";
import type { FeedContext, FeedFormat } from "./feed-format";

/** Google Merchant Center limits (https://support.google.com/merchants/answer/7052112). */
const GOOGLE_ID = /^[\s\S]{1,50}$/u;
const TITLE_MAX = 150;
const DESCRIPTION_MAX = 5000;

/** At most `max` UTF-16 units; a pair cut in half loses its lone surrogate in `xmlText`. */
const clip = (value: string, max: number) => (value.length <= max ? value : value.slice(0, max));

/** Sales units Google knows as a measure. Goods sold by length or weight must show their unit price in the EU. */
const MEASURES = new Map([
  ["kg", "1kg"],
  ["m", "1m"],
]);

/**
 * The price is that of one unit. Where an order takes more of them, Google requires the least such an order costs
 * (https://support.google.com/merchants/answer/16989009), for every country the market sells to.
 */
const minimumOrderValue = (item: FeedItem, { countries }: FeedContext): string =>
  item.minimumQuantity > 1
    ? countries
        .map((country) =>
          [
            "<g:minimum_order_value>",
            element("g:country", country),
            element("g:price", `${amount(item)} ${item.currency}`),
            "</g:minimum_order_value>",
          ].join(""),
        )
        .join("")
    : "";

/**
 * Google Merchant Center product data in RSS 2.0 with the `g:` namespace. The price carries the market currency
 * (`123.45 CZK`, `5.10 EUR`) and is the unit price of the product page and its JSON-LD. OntOS holds no GTIN and no
 * manufacturer part number, so every item says `identifier_exists` no; `product_type` is the shop's own category path.
 * google_product_category is the mapped category of the feed's settings; without one it is left to Google, which assigns
 * it from the title and the product type.
 */
const availabilityOf = (item: FeedItem) => {
  if (item.inStock) {
    return "in_stock";
  }
  return item.backorder ? "backorder" : "out_of_stock";
};

export const googleItem = (item: FeedItem, context: FeedContext): string => {
  const title = clip(item.title, TITLE_MAX);
  const measure = MEASURES.get(item.unit);
  return [
    "<item>",
    element("g:id", feedId(item.id, GOOGLE_ID)),
    element("g:title", title),
    element("g:description", clip(item.description ?? title, DESCRIPTION_MAX)),
    element("g:link", pageUrl(item, context)),
    element("g:image_link", imageUrl(item, context)),
    element("g:availability", availabilityOf(item)),
    element(
      "g:price",
      `${amount({ currency: item.currency, priceMinor: item.unitPriceMinor })} ${item.currency}`,
    ),
    element("g:unit_pricing_measure", measure),
    element("g:unit_pricing_base_measure", measure),
    minimumOrderValue(item, context),
    element("g:condition", "new"),
    element("g:brand", item.brand),
    element("g:identifier_exists", "no"),
    item.groupId === undefined ? "" : element("g:item_group_id", feedId(item.groupId, GOOGLE_ID)),
    element("g:google_product_category", item.channelCategory),
    element("g:product_type", item.categoryTrail.join(" > ")),
    "</item>\n",
  ].join("");
};

export const google: FeedFormat = {
  head: (context) => {
    const home = `${context.origin}/${context.locale}`;
    return [
      '<?xml version="1.0" encoding="utf-8"?>\n',
      '<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">\n<channel>\n',
      `<title>${xmlText(context.brandName)}</title>\n`,
      `<link>${xmlText(home)}</link>\n`,
      `<description>${xmlText(context.channelDescription)}</description>\n`,
    ].join("");
  },
  item: googleItem,
  tail: () => "</channel>\n</rss>\n",
};
