import type { FeedItem } from "./catalog-walk";
import { amount, element, imageUrl, pageUrl, plainText } from "./feed-format";
import type { FeedContext, FeedFormat } from "./feed-format";

/** Zboží.cz ITEM_ID: at most 50 characters of letters, digits, `_` and `-`. */
const ZBOZI_ID = /^[\w-]{1,50}$/u;

/**
 * Zboží.cz offer feed (https://napoveda.seznam.cz/cz/zbozi/specifikace-xml-pro-obchody/specifikace-xml-feedu/):
 * namespace `http://www.zbozi.cz/ns/offer/1.0`, one SHOPITEM per variant joined by ITEMGROUP_ID. DELIVERY_DATE 0 means
 * in stock, -1 that the shop does not know when an item out of stock arrives.
 */
export const zboziItem = (item: FeedItem, context: FeedContext): string => {
  if (!ZBOZI_ID.test(item.id)) {
    return "";
  }
  return [
    "<SHOPITEM>",
    element("ITEM_ID", item.id),
    element("PRODUCTNAME", item.title),
    element("PRODUCT", item.title),
    element("DESCRIPTION", plainText(item.description)),
    element("URL", pageUrl(item, context)),
    element("IMGURL", imageUrl(item, context)),
    element("PRICE_VAT", amount(item.priceMinor)),
    element("MANUFACTURER", item.brand),
    element("CATEGORYTEXT", item.categoryTrail.join(" | ")),
    element("DELIVERY_DATE", item.inStock ? "0" : "-1"),
    item.groupId !== undefined && ZBOZI_ID.test(item.groupId)
      ? element("ITEMGROUP_ID", item.groupId)
      : "",
    "</SHOPITEM>\n",
  ].join("");
};

export const zbozi: FeedFormat = {
  head: () =>
    '<?xml version="1.0" encoding="utf-8"?>\n<SHOP xmlns="http://www.zbozi.cz/ns/offer/1.0">\n',
  item: zboziItem,
  tail: () => "</SHOP>\n",
};
