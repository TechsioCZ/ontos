// The wording of storefront order e-mails in each language a shopper can order in. Shipping and payment are named by
// method code, as the storefront names them (akros-storefront i18n `checkout.methods`): the order stores Czech labels
// for staff and the ERP, which a Slovak or English shopper must not read.
import { Schema } from 'effect';
import type { AkrosOrderDocumentKind, AkrosOrderPaymentMethod, AkrosOrderShippingMethod } from './contract.ts';
import type { AkrosOrderEmailEvent as Event } from './templates.ts';

/** The languages order e-mails are written in: those of the storefront's dictionaries. */
export const OrderEmailLanguageSchema = Schema.Literals(['cs', 'en', 'sk']);
export type OrderEmailLanguage = typeof OrderEmailLanguageSchema.Type;

export interface OrderEmailCopy {
  readonly address: string;
  readonly availabilityAtOrder: (total: string, inStock: string, backordered: string) => string;
  readonly billing: string;
  readonly carrierStatus: string;
  readonly company: string;
  readonly contactPerson: string;
  readonly currentStatus: string;
  readonly customer: string;
  readonly delivery: string;
  readonly deliveryAddress: string;
  readonly deliveryInstruction: string;
  readonly deliveryPreference: (together: boolean) => string;
  readonly demoNote: string;
  readonly dic: string;
  /** The e-mail sent once per ERP document of the order when its PDF arrives. */
  readonly document: {
    readonly download: string;
    readonly kinds: Readonly<Record<AkrosOrderDocumentKind, string>>;
    readonly lead: (orderNumber: string, document: string) => string;
    readonly subject: (brand: string, document: string, orderNumber: string) => string;
  };
  readonly email: string;
  readonly greeting: string;
  readonly ico: string;
  readonly inclVat: string;
  readonly item: string;
  readonly items: string;
  readonly lead: Readonly<Record<Exclude<Event, 'SHIPPED'>, (number: string) => string>> & {
    /** `via`: the shipping method's name in parentheses with a leading space, or empty. */
    readonly SHIPPED: (number: string, via: string, pickup: boolean) => string;
  };
  readonly lineGross: string;
  readonly lineNet: string;
  readonly numberLocale: string;
  readonly orderInfo: string;
  readonly orderNote: string;
  readonly orderNumberLabel: string;
  readonly orderOverview: string;
  readonly payment: string;
  readonly paymentMethods: Readonly<Record<AkrosOrderPaymentMethod, string>>;
  readonly paymentReview: {
    readonly advanceNote: string;
    readonly lead: (number: string) => string;
    readonly status: string;
    readonly subject: (brand: string, number: string) => string;
  };
  readonly pendingFreight: {
    readonly cod: string;
    readonly estimate: (minimum: string) => string;
    readonly goodsExclVat: string;
    readonly goodsInclVat: string;
  };
  readonly phone: string;
  readonly pickupStatus: string;
  readonly price: string;
  readonly productCode: string;
  readonly productName: string;
  readonly quantity: string;
  readonly quantityAtOrder: string;
  readonly reason: string;
  readonly received: string;
  readonly regards: string;
  readonly shipping: string;
  readonly shippingMethods: Readonly<Record<AkrosOrderShippingMethod, string>>;
  readonly shop: (brand: string) => string;
  readonly statuses: Readonly<Record<Exclude<Event, 'SHIPPED'>, string>>;
  readonly subject: Readonly<Record<Exclude<Event, 'SHIPPED'>, (brand: string, number: string) => string>> & {
    readonly SHIPPED: (brand: string, number: string, pickup: boolean) => string;
  };
  readonly summary: string;
  readonly supplier: string;
  readonly team: (brand: string) => string;
  readonly totalExclVat: string;
  readonly totalInclVat: string;
  readonly unitPrice: string;
  readonly vat: string;
}

const cs: OrderEmailCopy = {
  address: 'Adresa',
  availabilityAtOrder: (total, inStock, backordered) =>
    `${total} celkem · ${inStock} skladem · ${backordered} na objednání`,
  billing: 'Nakupující – fakturační adresa',
  carrierStatus: 'Předáno dopravci',
  company: 'Společnost',
  contactPerson: 'Kontaktní osoba',
  currentStatus: 'Aktuální stav',
  customer: 'Nakupující',
  delivery: 'Nakupující – doručovací adresa',
  deliveryAddress: 'Doručovací adresa',
  deliveryInstruction: 'Pokyn k dodání',
  deliveryPreference: (together) => (together ? 'Odeslat objednávku najednou' : 'Částečné dodání povoleno'),
  demoNote:
    'Ukázkové prostředí OntOS (DEMO): zboží se nevychystává, nepředává dopravci ani nedoručuje a nic se neplatí.',
  dic: 'DIČ',
  document: {
    download: 'Stáhnout PDF',
    kinds: {
      CREDIT_NOTE: 'Dobropis',
      DELIVERY_NOTE: 'Dodací list',
      DEPOSIT_INVOICE: 'Zálohová faktura',
      INVOICE: 'Faktura',
    },
    lead: (orderNumber, document) =>
      `K vaší objednávce č. ${orderNumber} je připraven doklad ${document}. Stáhnete si ho v PDF odkazem níže.`,
    subject: (brand, document, orderNumber) => `${brand} – ${document} k objednávce ${orderNumber}`,
  },
  email: 'E-mail',
  greeting: 'Dobrý den,',
  ico: 'IČ',
  inclVat: 'vč. DPH',
  item: 'Položka',
  items: 'Položky objednávky',
  lead: {
    CANCELLED: (number) => `Objednávka č. ${number} byla stornována.`,
    CONFIRMED: (number) => `Vaši objednávku č. ${number} jsme přijali ke zpracování a připravujeme ji k expedici.`,
    DELIVERED: (number) => `Objednávka č. ${number} je dokončená. Děkujeme za nákup.`,
    ORDER_CREATED: (number) => `Děkujeme za vaši objednávku č. ${number}. Přijali jsme ji a předali ke zpracování.`,
    PAYMENT_CONFIRMED: (number) => `Přijali jsme platbu za objednávku č. ${number}.`,
    PAYMENT_PENDING: (number) => `Čekáme na platbu za objednávku č. ${number}.`,
    SHIPPED: (number, via, pickup) =>
      pickup
        ? `Objednávka č. ${number} je připravena k vyzvednutí${via}.`
        : `Objednávku č. ${number} jsme předali dopravci${via}.`,
  },
  lineGross: 'Cena s DPH',
  lineNet: 'Cena bez DPH',
  numberLocale: 'cs-CZ',
  orderInfo: 'Bližší informace o objednávce',
  orderNote: 'Poznámka k objednávce',
  orderNumberLabel: 'číslo',
  orderOverview: 'Přehled objednávky',
  payment: 'Platba',
  paymentMethods: {
    BANK_TRANSFER_ADVANCE: 'Bankovní převod',
    CASH_AT_STORE: 'Platba v prodejně při převzetí',
    CASH_ON_DELIVERY: 'Dobírka (platba při převzetí)',
    ONLINE_GATEWAY: 'Platba kartou',
  },
  paymentReview: {
    advanceNote: 'Pokyny k platbě vám obchodník pošle po ověření ceny a dostupnosti zboží.',
    lead: (number) => `Za objednávku č. ${number} zatím není třeba nic platit.`,
    status: 'Ověřujeme objednávku',
    subject: (brand, number) => `${brand} – ověřujeme objednávku ${number}`,
  },
  pendingFreight: {
    cod: 'Dobírka',
    estimate: (minimum) => `od ${minimum} vč. DPH. Přesnou cenu dopravy potvrdíme dodatečně.`,
    goodsExclVat: 'Zboží bez DPH',
    goodsInclVat: 'Zboží vč. DPH',
  },
  phone: 'Telefon',
  pickupStatus: 'Připraveno k vyzvednutí',
  price: 'Cena',
  productCode: 'Kód produktu',
  productName: 'Název',
  quantity: 'Množství',
  quantityAtOrder: 'Množství při objednání',
  reason: 'Důvod:',
  received: 'Přijali jsme vaši objednávku',
  regards: 'S pozdravem',
  shipping: 'Doprava',
  shippingMethods: {
    CESKA_POSTA: 'Česká pošta – doručení na adresu',
    DPD: 'DPD – doručení na adresu',
    OSOBNI_ODBER: 'Osobní odběr',
    PPL: 'PPL – doručení na adresu',
    TOPTRANS: 'Toptrans – doručení na adresu (paletová a nadrozměrná zásilka)',
    ZASILKOVNA: 'Zásilkovna – výdejní místo',
  },
  shop: (brand) => `Obchod ${brand}`,
  statuses: {
    CANCELLED: 'Stornovaná',
    CONFIRMED: 'Zpracovává se',
    DELIVERED: 'Dokončená',
    ORDER_CREATED: 'Nová',
    PAYMENT_CONFIRMED: 'Platba přijata',
    PAYMENT_PENDING: 'Čekáme na platbu',
  },
  subject: {
    CANCELLED: (brand, number) => `${brand} – objednávka ${number} byla stornována`,
    CONFIRMED: (brand, number) => `${brand} – objednávka ${number} se zpracovává`,
    DELIVERED: (brand, number) => `${brand} – objednávka ${number} je dokončená`,
    ORDER_CREATED: (brand, number) => `${brand} – přijali jsme vaši objednávku ${number}`,
    PAYMENT_CONFIRMED: (brand, number) => `${brand} – Přijali jsme platbu za objednávku č. ${number}`,
    PAYMENT_PENDING: (brand, number) => `${brand} – Čekáme na platbu za objednávku č. ${number}`,
    SHIPPED: (brand, number, pickup) =>
      pickup
        ? `${brand} – objednávka ${number} je připravena k vyzvednutí`
        : `${brand} – objednávka ${number} byla předána dopravci`,
  },
  summary: 'Shrnutí objednávky',
  supplier: 'Dodavatel',
  team: (brand) => `Tým e-shopu ${brand}`,
  totalExclVat: 'Celkem bez DPH',
  totalInclVat: 'Celkem vč. DPH',
  unitPrice: 'Cena za kus vč. DPH',
  vat: 'DPH',
};

const sk: OrderEmailCopy = {
  address: 'Adresa',
  availabilityAtOrder: (total, inStock, backordered) =>
    `${total} celkom · ${inStock} skladom · ${backordered} na objednávku`,
  billing: 'Nakupujúci – fakturačná adresa',
  carrierStatus: 'Odovzdané dopravcovi',
  company: 'Spoločnosť',
  contactPerson: 'Kontaktná osoba',
  currentStatus: 'Aktuálny stav',
  customer: 'Nakupujúci',
  delivery: 'Nakupujúci – dodacia adresa',
  deliveryAddress: 'Doručovacia adresa',
  deliveryInstruction: 'Pokyn k dodaniu',
  deliveryPreference: (together) => (together ? 'Odoslať objednávku naraz' : 'Čiastočné dodanie povolené'),
  demoNote:
    'Ukážkové prostredie OntOS (DEMO): tovar sa nevychystáva, neodovzdáva dopravcovi ani nedoručuje a nič sa neplatí.',
  dic: 'DIČ',
  document: {
    download: 'Stiahnuť PDF',
    kinds: {
      CREDIT_NOTE: 'Dobropis',
      DELIVERY_NOTE: 'Dodací list',
      DEPOSIT_INVOICE: 'Zálohová faktúra',
      INVOICE: 'Faktúra',
    },
    lead: (orderNumber, document) =>
      `K vašej objednávke č. ${orderNumber} je pripravený doklad ${document}. Stiahnete si ho v PDF odkazom nižšie.`,
    subject: (brand, document, orderNumber) => `${brand} – ${document} k objednávke ${orderNumber}`,
  },
  email: 'E-mail',
  greeting: 'Dobrý deň,',
  ico: 'IČO',
  inclVat: 's DPH',
  item: 'Položka',
  items: 'Položky objednávky',
  lead: {
    CANCELLED: (number) => `Objednávka č. ${number} bola stornovaná.`,
    CONFIRMED: (number) => `Vašu objednávku č. ${number} sme prijali na spracovanie a pripravujeme ju na expedíciu.`,
    DELIVERED: (number) => `Objednávka č. ${number} je dokončená. Ďakujeme za nákup.`,
    ORDER_CREATED: (number) => `Ďakujeme za vašu objednávku č. ${number}. Prijali sme ju a odovzdali na spracovanie.`,
    PAYMENT_CONFIRMED: (number) => `Prijali sme platbu za objednávku č. ${number}.`,
    PAYMENT_PENDING: (number) => `Čakáme na platbu za objednávku č. ${number}.`,
    SHIPPED: (number, via, pickup) =>
      pickup
        ? `Objednávka č. ${number} je pripravená na vyzdvihnutie${via}.`
        : `Objednávku č. ${number} sme odovzdali dopravcovi${via}.`,
  },
  lineGross: 'Cena s DPH',
  lineNet: 'Cena bez DPH',
  numberLocale: 'sk-SK',
  orderInfo: 'Bližšie informácie o objednávke',
  orderNote: 'Poznámka k objednávke',
  orderNumberLabel: 'č.',
  orderOverview: 'Prehľad objednávky',
  payment: 'Platba',
  paymentMethods: {
    BANK_TRANSFER_ADVANCE: 'Bankový prevod',
    CASH_AT_STORE: 'Platba v predajni pri prevzatí',
    CASH_ON_DELIVERY: 'Dobierka (platba pri prevzatí)',
    ONLINE_GATEWAY: 'Platba kartou',
  },
  paymentReview: {
    advanceNote: 'Pokyny na platbu vám obchodník pošle po overení ceny a dostupnosti tovaru.',
    lead: (number) => `Za objednávku č. ${number} zatiaľ netreba nič platiť.`,
    status: 'Overujeme objednávku',
    subject: (brand, number) => `${brand} – overujeme objednávku ${number}`,
  },
  pendingFreight: {
    cod: 'Dobierka',
    estimate: (minimum) => `od ${minimum} s DPH. Presnú cenu dopravy potvrdíme dodatočne.`,
    goodsExclVat: 'Tovar bez DPH',
    goodsInclVat: 'Tovar s DPH',
  },
  phone: 'Telefón',
  pickupStatus: 'Pripravené na vyzdvihnutie',
  price: 'Cena',
  productCode: 'Kód produktu',
  productName: 'Názov',
  quantity: 'Množstvo',
  quantityAtOrder: 'Množstvo pri objednaní',
  reason: 'Dôvod:',
  received: 'Prijali sme vašu objednávku',
  regards: 'S pozdravom',
  shipping: 'Doprava',
  shippingMethods: {
    CESKA_POSTA: 'Česká pošta – doručenie na adresu',
    DPD: 'DPD – doručenie na adresu',
    OSOBNI_ODBER: 'Osobný odber',
    PPL: 'PPL – doručenie na adresu',
    TOPTRANS: 'Toptrans – doručenie na adresu (paletová a nadrozmerná zásielka)',
    ZASILKOVNA: 'Zásielkovňa – výdajné miesto',
  },
  shop: (brand) => `Obchod ${brand}`,
  statuses: {
    CANCELLED: 'Stornovaná',
    CONFIRMED: 'Spracováva sa',
    DELIVERED: 'Dokončená',
    ORDER_CREATED: 'Nová',
    PAYMENT_CONFIRMED: 'Platba prijatá',
    PAYMENT_PENDING: 'Čakáme na platbu',
  },
  subject: {
    CANCELLED: (brand, number) => `${brand} – objednávka ${number} bola stornovaná`,
    CONFIRMED: (brand, number) => `${brand} – objednávka ${number} sa spracováva`,
    DELIVERED: (brand, number) => `${brand} – objednávka ${number} je dokončená`,
    ORDER_CREATED: (brand, number) => `${brand} – prijali sme vašu objednávku ${number}`,
    PAYMENT_CONFIRMED: (brand, number) => `${brand} – Prijali sme platbu za objednávku č. ${number}`,
    PAYMENT_PENDING: (brand, number) => `${brand} – Čakáme na platbu za objednávku č. ${number}`,
    SHIPPED: (brand, number, pickup) =>
      pickup
        ? `${brand} – objednávka ${number} je pripravená na vyzdvihnutie`
        : `${brand} – objednávka ${number} bola odovzdaná dopravcovi`,
  },
  summary: 'Súhrn objednávky',
  supplier: 'Dodávateľ',
  team: (brand) => `Tím e-shopu ${brand}`,
  totalExclVat: 'Spolu bez DPH',
  totalInclVat: 'Spolu s DPH',
  unitPrice: 'Cena za kus s DPH',
  vat: 'DPH',
};

const en: OrderEmailCopy = {
  address: 'Address',
  availabilityAtOrder: (total, inStock, backordered) =>
    `${total} total · ${inStock} in stock · ${backordered} on backorder`,
  billing: 'Customer – billing address',
  carrierStatus: 'Handed to the carrier',
  company: 'Company',
  contactPerson: 'Contact person',
  currentStatus: 'Current status',
  customer: 'Customer',
  delivery: 'Customer – delivery address',
  deliveryAddress: 'Delivery address',
  deliveryInstruction: 'Delivery instructions',
  deliveryPreference: (together) => (together ? 'Ship the entire order together' : 'Partial delivery allowed'),
  demoNote:
    'OntOS demo environment (DEMO): no goods are picked, handed to a carrier or delivered, and nothing is charged.',
  dic: 'VAT ID',
  document: {
    download: 'Download PDF',
    kinds: {
      CREDIT_NOTE: 'Credit note',
      DELIVERY_NOTE: 'Delivery note',
      DEPOSIT_INVOICE: 'Advance invoice',
      INVOICE: 'Invoice',
    },
    lead: (orderNumber, document) =>
      `The document ${document} for your order no. ${orderNumber} is ready. Download it as a PDF with the link below.`,
    subject: (brand, document, orderNumber) => `${brand} – ${document} for order ${orderNumber}`,
  },
  email: 'E-mail',
  greeting: 'Hello,',
  ico: 'Company ID',
  inclVat: 'incl. VAT',
  item: 'Item',
  items: 'Order items',
  lead: {
    CANCELLED: (number) => `Order no. ${number} has been cancelled.`,
    CONFIRMED: (number) =>
      `We have accepted your order no. ${number} for processing and are preparing it for dispatch.`,
    DELIVERED: (number) => `Order no. ${number} is complete. Thank you for your purchase.`,
    ORDER_CREATED: (number) =>
      `Thank you for your order no. ${number}. We have received it and passed it on for processing.`,
    PAYMENT_CONFIRMED: (number) => `We have received payment for order ${number}.`,
    PAYMENT_PENDING: (number) => `We are awaiting payment for order ${number}.`,
    SHIPPED: (number, via, pickup) =>
      pickup
        ? `Order no. ${number} is ready for pickup${via}.`
        : `We have handed order no. ${number} to the carrier${via}.`,
  },
  lineGross: 'Price incl. VAT',
  lineNet: 'Price excl. VAT',
  numberLocale: 'en-GB',
  orderInfo: 'Order details',
  orderNote: 'Order note',
  orderNumberLabel: 'no.',
  orderOverview: 'Order overview',
  payment: 'Payment',
  paymentMethods: {
    BANK_TRANSFER_ADVANCE: 'Bank transfer',
    CASH_AT_STORE: 'Cash at the store on pickup',
    CASH_ON_DELIVERY: 'Cash on delivery (pay on receipt)',
    ONLINE_GATEWAY: 'Card payment',
  },
  paymentReview: {
    advanceNote: 'The merchant will send payment instructions after checking the price and availability of the goods.',
    lead: (number) => `No payment is needed yet for order no. ${number}.`,
    status: 'Checking your order',
    subject: (brand, number) => `${brand} – we are checking order ${number}`,
  },
  pendingFreight: {
    cod: 'Cash on delivery',
    estimate: (minimum) => `from ${minimum} incl. VAT. We will confirm the exact shipping cost later.`,
    goodsExclVat: 'Goods excl. VAT',
    goodsInclVat: 'Goods incl. VAT',
  },
  phone: 'Phone',
  pickupStatus: 'Ready for pickup',
  price: 'Price',
  productCode: 'Product code',
  productName: 'Name',
  quantity: 'Quantity',
  quantityAtOrder: 'Quantity at checkout',
  reason: 'Reason:',
  received: 'We have received your order',
  regards: 'Kind regards',
  shipping: 'Shipping',
  shippingMethods: {
    CESKA_POSTA: 'Czech Post – delivery to address',
    DPD: 'DPD – delivery to address',
    OSOBNI_ODBER: 'Personal pickup',
    PPL: 'PPL – delivery to address',
    TOPTRANS: 'Toptrans – delivery to address (pallet and oversized freight)',
    ZASILKOVNA: 'Packeta – pickup point',
  },
  shop: (brand) => `${brand} shop`,
  statuses: {
    CANCELLED: 'Cancelled',
    CONFIRMED: 'Processing',
    DELIVERED: 'Complete',
    ORDER_CREATED: 'New',
    PAYMENT_CONFIRMED: 'Payment received',
    PAYMENT_PENDING: 'Awaiting payment',
  },
  subject: {
    CANCELLED: (brand, number) => `${brand} – order ${number} has been cancelled`,
    CONFIRMED: (brand, number) => `${brand} – order ${number} is being processed`,
    DELIVERED: (brand, number) => `${brand} – order ${number} is complete`,
    ORDER_CREATED: (brand, number) => `${brand} – we have received your order ${number}`,
    PAYMENT_CONFIRMED: (brand, number) => `${brand} – We have received payment for order ${number}`,
    PAYMENT_PENDING: (brand, number) => `${brand} – We are awaiting payment for order ${number}`,
    SHIPPED: (brand, number, pickup) =>
      pickup
        ? `${brand} – order ${number} is ready for pickup`
        : `${brand} – order ${number} has been handed to the carrier`,
  },
  summary: 'Order summary',
  supplier: 'Supplier',
  team: (brand) => `The ${brand} e-shop team`,
  totalExclVat: 'Total excl. VAT',
  totalInclVat: 'Total incl. VAT',
  unitPrice: 'Unit price incl. VAT',
  vat: 'VAT',
};

export const orderEmailCopy = { cs, en, sk } satisfies Readonly<Record<OrderEmailLanguage, OrderEmailCopy>>;

/**
 * The language an order's e-mails are written in, by the storefront's rule (akros-storefront `dictionaryLanguage`): an
 * order without a Market (`null`) was placed in the Czech catalogue; a Market order is in the language subtag of the
 * Market's primary locale (`sk`, `en-GB` → `en`), and a language without wording here (`de`, `pl`) is English, as the
 * storefront's chrome is.
 */
export const orderEmailLanguage = (marketPrimaryLocale: string | null): OrderEmailLanguage => {
  if (marketPrimaryLocale === null) {
    return 'cs';
  }
  const [language] = marketPrimaryLocale.toLowerCase().split('-');
  return Schema.is(OrderEmailLanguageSchema)(language) ? language : 'en';
};
