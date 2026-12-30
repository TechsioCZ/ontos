import "server-only";
import { brandLocale } from "@/brand";
import { getStoreLocale } from "@/ontos/active-market";

/** The brand language of this request (`cs`, `sk`, `en`; other markets read English). Never throws, so metadata stays safe. */
export const contentLocale = async () => brandLocale(await getStoreLocale());
