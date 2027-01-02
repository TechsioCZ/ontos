import "server-only";
import { ResolvedHomepageSectionsResponseSchema } from "@app/merchandise-storefront-contracts/homepage-sections/resolution";
import type {
  HomepageSectionCard,
  ResolvedHomepageSectionsResponse,
} from "@app/merchandise-storefront-contracts/homepage-sections/resolution";
import { displayNameOf } from "@app/merchandise-storefront-contracts/localized-names";
import { MAX_STOREFRONT_CART_LINES } from "@app/merchandise-storefront-contracts/order-quantity";
import type { Operation } from "@ontos/storefront-runtime";
import { Array as Arr, Console, Schema } from "effect";
import type { ProductGridItem } from "@/components/product-grid";
import type { StoreCurrency } from "@/lib/format";
import { buildVariantSelectionHref } from "@/lib/product-variant-links";
import { portalCookie, requestPortal } from "./account";
import { getActiveMarketEntry, getMoney, getStoreLocale, marketReadsFor } from "./active-market";
import { safeImage } from "./catalog-projection";
import { readCartProducts } from "./catalog-server";
import type { CatalogProductVariant } from "./catalog-types";
import { OntosError, storefrontRead } from "./gateway";
import type { Shopper } from "./gateway";
import { imagePlaceholder, productMediaPath } from "./media-path";
import { storefrontRuntime } from "./runtime";

/** The homepage waits this long for its sections, then shows its featured products, read meanwhile. */
const SECTIONS_WAIT_MS = 2000;

export interface HomepageSection {
  readonly cards: ProductGridItem[];
  readonly id: string;
  readonly name: string;
}
export interface HomepageSections {
  readonly sections: readonly HomepageSection[];
  /** The portal no longer admits the session this request carries: these are a guest's sections. */
  readonly sessionRefused: boolean;
}

const decodeAnswer = Schema.decodeUnknownEffect(ResolvedHomepageSectionsResponseSchema);

const askSections = async (operation: Operation, signal: AbortSignal, shopper?: Shopper) => {
  const { marketId } = await getActiveMarketEntry(marketReadsFor(operation));
  const query = new URLSearchParams({ marketId });
  const body = await storefrontRead(
    `/merchandise/homepage-sections?${query.toString()}`,
    undefined,
    { operation, shopper, signal },
  );
  return await storefrontRuntime.runPromise(operation.run(decodeAnswer(body)));
};

const askForVisitor = async (operation: Operation) => {
  const signal = AbortSignal.timeout(SECTIONS_WAIT_MS);
  const portal = await requestPortal();
  const cookie = portalCookie(portal.cookie);
  if (cookie === "") {
    return {
      answer: await askSections(operation, signal),
      sessionRefused: false,
      signedIn: false,
    };
  }
  try {
    const shopper = { cookie, origin: portal.origin };
    return {
      answer: await askSections(operation, signal, shopper),
      sessionRefused: false,
      signedIn: true,
    };
  } catch (error) {
    if (!OntosError.is(error) || error.code !== "CUSTOMER_SESSION_INVALID") {
      throw error;
    }
    return { answer: await askSections(operation, signal), sessionRefused: true, signedIn: false };
  }
};

const isOnlyVariant = ({ variant }: HomepageSectionCard) =>
  String(variant.variantId) === String(variant.productId);

type OwnUnit = Pick<
  CatalogProductVariant,
  "customerPrice" | "priceMinor" | "priceUnavailableReason"
>;
interface OwnPrices {
  readonly sessionRefused: boolean;
  readonly units: ReadonlyMap<string, OwnUnit>;
}

/** The signed-in customer's own prices of the priced cards linked to Catalog, by variant; read anew for this request. */
const readOwnPrices = async (
  { sections }: ResolvedHomepageSectionsResponse,
  operation: Operation,
): Promise<OwnPrices> => {
  const linked = sections.flatMap(({ cards }) =>
    cards.filter(
      ({ catalogVariantId, price }) => catalogVariantId !== undefined && price !== undefined,
    ),
  );
  const units = new Map<string, OwnUnit>();
  let sessionRefused = false;
  try {
    const pages = await Promise.all(
      Arr.chunksOf(linked, MAX_STOREFRONT_CART_LINES).map(
        async (cards) =>
          await readCartProducts(
            cards.map((card) => ({
              productId: card.variant.productId,
              ...(!isOnlyVariant(card) && { variantId: card.variant.variantId }),
            })),
            { operation },
          ),
      ),
    );
    for (const page of pages) {
      sessionRefused ||= page.sessionRefused === true;
      for (const product of page.products) {
        units.set(product.id, product);
        for (const variant of product.detail.variants) {
          units.set(variant.id, variant);
        }
      }
    }
  } catch (error) {
    operation.check();
    storefrontRuntime.runSync(
      Console.error(
        `[ontos] homepage sections: customer prices unread (${String(error)}); shown without an amount`,
      ),
    );
  }
  return { sessionRefused, units };
};

type CardPrice = Pick<
  ProductGridItem,
  | "customerPrice"
  | "originalPriceMinor"
  | "priceExcludingVatMinor"
  | "priceMinor"
  | "priceUnavailableReason"
  | "priceUnit"
>;
const NO_PRICE: CardPrice = { priceMinor: 0, priceUnavailableReason: "missing-price" };

/** The shared price never stands in for a signed-in customer's own one that could not be read. */
const priceOf = (
  { catalogVariantId, price, variant }: HomepageSectionCard,
  own: OwnPrices | undefined,
): CardPrice => {
  if (price === undefined) {
    return NO_PRICE;
  }
  if (own !== undefined && !own.sessionRefused && catalogVariantId !== undefined) {
    const unit = own.units.get(variant.variantId);
    if (unit === undefined || (unit.priceUnavailableReason ?? "") !== "") {
      return NO_PRICE;
    }
    if (unit.customerPrice !== undefined) {
      return {
        customerPrice: unit.customerPrice,
        priceExcludingVatMinor: unit.customerPrice.netMinor,
        priceMinor: unit.priceMinor,
        priceUnit: price.unit,
      };
    }
  }
  return {
    priceExcludingVatMinor: price.netMinor,
    priceMinor: price.grossMinor,
    priceUnit: price.unit,
    ...(price.originalGrossMinor !== undefined && { originalPriceMinor: price.originalGrossMinor }),
  };
};

const slugOfPath = (detailPath: string) =>
  decodeURIComponent(
    new URL(detailPath, "https://storefront.invalid").pathname.slice("/produkt/".length),
  );

/** One concrete variant as a card of the shop's grid: confirmed in stock by the owner, linked to exactly itself. */
const toGridItem = (
  card: HomepageSectionCard,
  locale: string,
  currency: StoreCurrency,
  own: OwnPrices | undefined,
): ProductGridItem => {
  const { productId, variantId } = card.variant;
  const productName = displayNameOf(
    { localized: card.localizedProductName, name: card.productName },
    locale,
  );
  const variantName =
    card.variantName === undefined
      ? undefined
      : displayNameOf({ localized: card.localizedVariantName, name: card.variantName }, locale);
  const name = variantName ?? productName;
  const slug = slugOfPath(card.detailPath);
  const parameters = card.parameters.map(({ label, unit, value }) =>
    `${label}: ${value} ${unit}`.trim(),
  );
  const imageSrc = card.imageSrc ?? "";
  return {
    currency: card.price?.currency ?? currency,
    description: [...(variantName === undefined ? [] : [productName]), ...parameters].join(" · "),
    detailHref: buildVariantSelectionHref(slug, isOnlyVariant(card) ? [] : [variantId]),
    hasVariants: false,
    id: productId,
    imageAlt: card.imageAlt ?? name,
    imageSrc: productMediaPath(productId, imageSrc) ?? safeImage(imageSrc) ?? imagePlaceholder,
    isAction: false,
    isNew: false,
    isRecommended: false,
    isSale: false,
    name,
    priceIsFrom: false,
    productName,
    sku: card.variantCode,
    slug,
    stock: { kind: "variants", status: "in-stock" },
    ...priceOf(card, own),
    ...(!isOnlyVariant(card) && { variantId }),
  };
};

/**
 * The homepage sections this visitor sees now, maybe none; null when none is active or the read failed. Stock,
 * eligibility, price and schedule are the owner's at this request: the answer is one customer's and never enters the
 * shared catalogue reads.
 */
export const readHomepageSections = async (
  operation: Operation,
): Promise<HomepageSections | null> => {
  try {
    const { answer, sessionRefused, signedIn } = await askForVisitor(operation);
    if (!answer.configured) {
      return null;
    }
    const [own, locale, { currency }] = await Promise.all([
      signedIn ? readOwnPrices(answer, operation) : undefined,
      getStoreLocale(),
      getMoney(),
    ]);
    return {
      sections: answer.sections.map(({ cards, id, name }) => ({
        cards: cards.map((card) => toGridItem(card, locale, currency, own)),
        id,
        name,
      })),
      sessionRefused: sessionRefused || own?.sessionRefused === true,
    };
  } catch (error) {
    operation.check();
    storefrontRuntime.runSync(
      Console.error(`[ontos] homepage sections unread (${String(error)}); shown without them`),
    );
    return null;
  }
};
