/** Root segments served by AKROS routes before the dynamic page route. */
const storefrontRoutes = new Set([
  'api',
  'blog',
  'commerce-customer-context-api',
  'detail-objednavky',
  'dokonceni-registrace',
  'historie-objednavek',
  'kategorie',
  'kosik',
  'muj-ucet',
  'novinky-a-akce',
  'novinky-z-erp',
  'oblibene',
  'obnova-hesla',
  'obrazky',
  'overeni-emailu',
  'platba',
  'pokladna',
  'potvrzeni-objednavky',
  'pozvanka',
  'prihlaseni',
  'produkt',
  'registrace',
  'sledovani-zasilky',
  'trh-nedostupny',
  'vyhledavani',
  'zapomenute-heslo',
]);

/** The company storefront and its forms rely on these permanent paths. */
const fixedPages = new Set([
  'doprava-a-platba',
  'faq',
  'formular-pro-odstoupeni',
  'gdpr',
  'kontakty',
  'moznosti-vyroby',
  'o-nas',
  'obchodni-podminky',
  'obchodni-podminky-rozcestnik',
  'partnersky-program',
  'reklamace',
]);

export const pageRouteBlocked = (destination: string, source: string | undefined) =>
  (destination !== 'faq' && /^[a-z]{2,3}$/u.test(destination)) ||
  storefrontRoutes.has(destination) ||
  (source !== undefined && fixedPages.has(source));
