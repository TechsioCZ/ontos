import type { FeedItem } from "./catalog-walk";
import { amount, element, imageUrl, pageUrl, plainText } from "./feed-format";
import type { FeedContext, FeedFormat } from "./feed-format";

/** Heureka's ITEM_ID: at most 36 characters of letters, digits, `_` and `-`. */
const HEUREKA_ID = /^[\w-]{1,36}$/u;

/**
 * Heureka product feed (https://sluzby.heureka.cz/napoveda/xml-feed/): one SHOPITEM per variant, ITEMGROUP_ID joins the
 * variants of one product. PRICE_VAT is the gross price of the market; DELIVERY_DATE 0 means in stock, an empty value
 * that the shop does not know when an item out of stock arrives.
 */
export const heurekaItem = (item: FeedItem, context: FeedContext): string => {
  if (!HEUREKA_ID.test(item.id)) {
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
    item.inStock ? "<DELIVERY_DATE>0</DELIVERY_DATE>" : "<DELIVERY_DATE></DELIVERY_DATE>",
    item.groupId !== undefined && HEUREKA_ID.test(item.groupId)
      ? element("ITEMGROUP_ID", item.groupId)
      : "",
    "</SHOPITEM>\n",
  ].join("");
};

export const heureka: FeedFormat = {
  head: () => '<?xml version="1.0" encoding="utf-8"?>\n<SHOP>\n',
  item: heurekaItem,
  tail: () => "</SHOP>\n",
};
