import type { FeedItem } from "./catalog-walk";
import { amount, element, feedId, imageUrl, pageUrl } from "./feed-format";
import type { FeedContext, FeedFormat } from "./feed-format";

/** Zboží.cz ITEM_ID: at most 50 characters of letters, digits, `_` and `-`. */
const ZBOZI_ID = /^[\w-]{1,50}$/u;

/**
 * Zboží.cz offer feed (https://napoveda.zbozi.cz/xml-feed/specifikace/):
 * namespace `http://www.zbozi.cz/ns/offer/1.0`, one SHOPITEM per variant joined by ITEMGROUP_ID. DELIVERY_DATE 0 means
 * in stock, -1 that the shop does not know when an item out of stock arrives.
 */
export const zboziItem = (item: FeedItem, context: FeedContext): string =>
  [
    "<SHOPITEM>",
    element("ITEM_ID", feedId(item.id, ZBOZI_ID)),
    element("PRODUCTNAME", item.title),
    element("PRODUCT", item.title),
    // Zboží recommends 250–1024 characters. Do not pad shorter descriptions.
    element("DESCRIPTION", item.description?.slice(0, 1024)),
    element("URL", pageUrl(item, context)),
    element("IMGURL", imageUrl(item, context)),
    element("PRICE_VAT", amount(item)),
    element("MANUFACTURER", item.brand),
    element("CATEGORYTEXT", item.channelCategory ?? item.categoryTrail.join(" | ")),
    element("DELIVERY_DATE", item.inStock ? "0" : "-1"),
    item.groupId === undefined ? "" : element("ITEMGROUP_ID", feedId(item.groupId, ZBOZI_ID)),
    "</SHOPITEM>\n",
  ].join("");

export const zbozi: FeedFormat = {
  head: () =>
    '<?xml version="1.0" encoding="utf-8"?>\n<SHOP xmlns="http://www.zbozi.cz/ns/offer/1.0">\n',
  item: zboziItem,
  tail: () => "</SHOP>\n",
};
