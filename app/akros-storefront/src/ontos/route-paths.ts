/**
 * The storefront's page paths in every market language. The route tree (`src/app/…`) has one implementation of each
 * page at its Czech path; `/sk/…` and `/en/…` use the Slovak and English words, and the proxy rewrites them to that
 * page. Everything that builds, reads or redirects a page path derives from this one table: links (`localizeHref`),
 * the proxy, hreflang and canonical URLs, the language switcher and the payment redirects.
 *
 * Keys are Czech page paths (a nested page is listed with its parent's path); a path continues past its entry
 * unchanged (`/produkt/<slug>`, `/platba/mock?token=…`). A market language without its own words (`pl`) uses Czech.
 * Image routes (`/obrazky/…`) are media addresses, not pages, and stay as they are.
 */
export const ROUTE_PATHS = {
  "/blog": { en: "/blog", sk: "/blog" },
  "/detail-objednavky": { en: "/order-detail", sk: "/detail-objednavky" },
  "/dokonceni-registrace": { en: "/complete-registration", sk: "/dokoncenie-registracie" },
  "/doprava-a-platba": { en: "/shipping-and-payment", sk: "/doprava-a-platba" },
  "/faq": { en: "/faq", sk: "/faq" },
  "/gdpr": { en: "/privacy", sk: "/ochrana-osobnych-udajov" },
  "/historie-objednavek": { en: "/order-history", sk: "/historia-objednavok" },
  "/kategorie": { en: "/category", sk: "/kategoria" },
  "/kontakty": { en: "/contact", sk: "/kontakty" },
  "/kosik": { en: "/cart", sk: "/kosik" },
  "/kosik/dodaci-udaje": { en: "/cart/delivery-details", sk: "/kosik/dodacie-udaje" },
  "/kosik/doprava-platba": { en: "/cart/shipping-payment", sk: "/kosik/doprava-platba" },
  "/kosik/shrnuti": { en: "/cart/summary", sk: "/kosik/zhrnutie" },
  "/muj-ucet": { en: "/my-account", sk: "/moj-ucet" },
  "/muj-ucet/faktury": { en: "/my-account/invoices", sk: "/moj-ucet/faktury" },
  "/muj-ucet/prehled": { en: "/my-account/overview", sk: "/moj-ucet/prehlad" },
  "/muj-ucet/reklamace": { en: "/my-account/complaints", sk: "/moj-ucet/reklamacie" },
  "/novinky-a-akce": { en: "/news-and-offers", sk: "/novinky-a-akcie" },
  "/novinky-z-erp": { en: "/erp-news", sk: "/novinky-z-erp" },
  "/o-nas": { en: "/about-us", sk: "/o-nas" },
  "/obchodni-podminky": { en: "/terms-and-conditions", sk: "/obchodne-podmienky" },
  "/oblibene": { en: "/favorites", sk: "/oblubene" },
  "/obnova-hesla": { en: "/reset-password", sk: "/obnova-hesla" },
  "/overeni-emailu": { en: "/verify-email", sk: "/overenie-emailu" },
  "/partnersky-program": { en: "/partner-program", sk: "/partnersky-program" },
  "/platba": { en: "/payment", sk: "/platba" },
  "/pokladna": { en: "/checkout", sk: "/pokladna" },
  "/potvrzeni-objednavky": { en: "/order-confirmation", sk: "/potvrdenie-objednavky" },
  "/pozvanka": { en: "/invitation", sk: "/pozvanka" },
  "/prihlaseni": { en: "/login", sk: "/prihlasenie" },
  "/produkt": { en: "/product", sk: "/produkt" },
  "/registrace": { en: "/registration", sk: "/registracia" },
  "/reklamace": { en: "/complaints", sk: "/reklamacie" },
  "/sledovani-zasilky": { en: "/shipment-tracking", sk: "/sledovanie-zasielky" },
  "/trh-nedostupny": { en: "/market-unavailable", sk: "/trh-nedostupny" },
  "/vyhledavani": { en: "/search", sk: "/vyhladavanie" },
  "/zapomenute-heslo": { en: "/forgot-password", sk: "/zabudnute-heslo" },
} as const satisfies Readonly<
  Record<`/${string}`, { readonly en: `/${string}`; readonly sk: `/${string}` }>
>;

export type RouteLanguage = keyof (typeof ROUTE_PATHS)[keyof typeof ROUTE_PATHS];
const ROUTE_LANGUAGES: readonly RouteLanguage[] = ["en", "sk"];
const isRouteLanguage = (locale: string | undefined): locale is RouteLanguage =>
  ROUTE_LANGUAGES.some((language) => language === locale);

const entries = Object.entries(ROUTE_PATHS).map(([czech, localized]) => ({ czech, localized }));

/** `path` is `prefix` or continues below it (`/kosik/shrnuti` is under `/kosik`, `/kosikx` is not). */
const under = (path: string, prefix: string) => path === prefix || path.startsWith(`${prefix}/`);

/** The longest table path (in the form `formOf` gives) that `path` starts with, swapped for `targetOf`'s form. */
const swapPrefix = (
  path: string,
  formOf: (entry: (typeof entries)[number]) => string,
  targetOf: (entry: (typeof entries)[number]) => string,
): string | undefined => {
  const [match] = entries
    .filter((entry) => under(path, formOf(entry)))
    .toSorted((left, right) => formOf(right).length - formOf(left).length);
  return match === undefined ? undefined : `${targetOf(match)}${path.slice(formOf(match).length)}`;
};

const splitSuffix = (href: string) => {
  const index = href.search(/[?#]/u);
  return index === -1
    ? { path: href, suffix: "" }
    : { path: href.slice(0, index), suffix: href.slice(index) };
};

/** A Czech page path (with any query or hash) in `locale`'s words: `/kosik/shrnuti?x=1` → `/cart/summary?x=1`. */
export const localizePath = (href: string, locale: string | undefined): string => {
  if (!isRouteLanguage(locale)) {
    return href;
  }
  const { path, suffix } = splitSuffix(href);
  const localized = swapPrefix(
    path,
    (entry) => entry.czech,
    (entry) => entry.localized[locale],
  );
  return `${localized ?? path}${suffix}`;
};

/**
 * The page (its Czech path) that a public path of `locale` addresses: its own words, else the Czech words every
 * market accepted before (the proxy then moves them to `locale`'s words). A path outside the table is unchanged.
 */
export const internalPath = (path: string, locale: string | undefined): string => {
  if (!isRouteLanguage(locale)) {
    return path;
  }
  return (
    swapPrefix(
      path,
      (entry) => entry.localized[locale],
      (entry) => entry.czech,
    ) ?? path
  );
};
