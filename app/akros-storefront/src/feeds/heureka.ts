import type { FeedItem } from "./catalog-walk";
import { amount, element, feedId, imageUrl, pageUrl } from "./feed-format";
import type { FeedContext, FeedFormat } from "./feed-format";

/** Heureka's ITEM_ID: at most 36 characters of letters, digits, `_` and `-`. */
const HEUREKA_ID = /^[\w-]{1,36}$/u;

/**
 * Heureka product feed (https://sluzby.heureka.cz/napoveda/xml-feed/): one SHOPITEM per variant, ITEMGROUP_ID joins the
 * variants of one product. PRICE_VAT is the gross price of the market; DELIVERY_DATE 0 means in stock, an empty value
 * that the shop does not know when an item out of stock arrives.
 */
export const heurekaItem = (item: FeedItem, context: FeedContext): string =>
  [
    "<SHOPITEM>",
    element("ITEM_ID", feedId(item.id, HEUREKA_ID)),
    element("PRODUCTNAME", item.title),
    element("PRODUCT", item.title),
    element("DESCRIPTION", item.description),
    element("URL", pageUrl(item, context)),
    element("IMGURL", imageUrl(item, context)),
    element("PRICE_VAT", amount(item)),
    element("MANUFACTURER", item.brand),
    element("CATEGORYTEXT", item.channelCategory ?? item.categoryTrail.join(" | ")),
    item.inStock ? "<DELIVERY_DATE>0</DELIVERY_DATE>" : "<DELIVERY_DATE></DELIVERY_DATE>",
    item.groupId === undefined ? "" : element("ITEMGROUP_ID", feedId(item.groupId, HEUREKA_ID)),
    "</SHOPITEM>\n",
  ].join("");

export const heureka: FeedFormat = {
  head: () => '<?xml version="1.0" encoding="utf-8"?>\n<SHOP>\n',
  item: heurekaItem,
  tail: () => "</SHOP>\n",
};
