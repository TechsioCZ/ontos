/**
 * The name the Shell shows for each kind of record a search can find, in each Shell language. Every resource type of
 * the staff search composition has one (a test reads the composition and fails on a missing one), so a hit never shows
 * its raw key. A type outside the composition, which no search can return, is named by the generic label.
 */
export interface SearchResourceTypeLabel {
  readonly cs: string;
  readonly en: string;
}

const label = (cs: string, en: string): SearchResourceTypeLabel => ({ cs, en });

export const searchResourceTypeLabels = {
  'commerce.assortment.applicability-binding': label('Vazba sortimentu', 'Assortment binding'),
  'commerce.assortment.closed-assortment-boundary': label('Hranice sortimentu', 'Assortment boundary'),
  'commerce.assortment.rule-revision': label('Revize pravidla sortimentu', 'Assortment rule revision'),
  'commerce.assortment.stable-rule': label('Pravidlo sortimentu', 'Assortment rule'),
  'commerce.cart.cart': label('Košík', 'Cart'),
  'commerce.cart.final-cart-candidate': label('Finální košík', 'Final cart'),
  'commerce.catalog.attribute-definition': label('Atribut produktu', 'Product attribute'),
  'commerce.catalog.brand': label('Značka', 'Brand'),
  'commerce.catalog.controlled-attribute-value': label('Hodnota atributu', 'Attribute value'),
  'commerce.catalog.package-definition': label('Balení', 'Package'),
  'commerce.catalog.product': label('Produkt', 'Product'),
  'commerce.catalog.product-category': label('Kategorie produktů', 'Product category'),
  'commerce.catalog.product-type': label('Typ produktu', 'Product type'),
  'commerce.catalog.product-unit': label('Měrná jednotka', 'Unit of measure'),
  'commerce.catalog.variant': label('Varianta produktu', 'Product variant'),
  'commerce.channel-publication.publication-revision': label('Revize publikace', 'Publication revision'),
  'commerce.channel-publication.publication-target': label('Cíl publikace', 'Publication target'),
  'commerce.channel-publication.recipient-registration': label('Registrace u příjemce', 'Recipient registration'),
  'commerce.content.content': label('Obsah', 'Content'),
  'commerce.content.content-revision': label('Revize obsahu', 'Content revision'),
  'commerce.content.content-variant': label('Jazyková verze obsahu', 'Content variant'),
  'commerce.customer-context.counterparty-purchasing-profile': label(
    'Nákupní profil firmy',
    'Company purchasing profile',
  ),
  'commerce.customer-context.customer-group': label('Skupina zákazníků', 'Customer group'),
  'commerce.customer-context.retail-customer-profile': label('Profil zákazníka', 'Customer profile'),
  'commerce.customer-context.saved-address': label('Uložená adresa', 'Saved address'),
  'commerce.delivery.delivery-method': label('Způsob dopravy', 'Delivery method'),
  'commerce.delivery.delivery-offer': label('Nabídka dopravy', 'Delivery offer'),
  'commerce.delivery.pickup-destination': label('Výdejní místo', 'Pickup point'),
  'commerce.delivery.shipping-charge': label('Cena dopravy', 'Shipping charge'),
  'commerce.inventory.catalog-to-stock-binding': label('Vazba katalogu na sklad', 'Catalog-to-stock binding'),
  'commerce.inventory.commitment-protection': label('Ochrana závazku', 'Commitment protection'),
  'commerce.inventory.external-stock-correlation': label('Párování externího skladu', 'External stock matching'),
  'commerce.inventory.imported-committed-obligation': label('Importovaný závazek', 'Imported obligation'),
  'commerce.inventory.inventory-backend-configuration': label('Nastavení skladového systému', 'Inventory system setup'),
  'commerce.inventory.inventory-reservation': label('Rezervace zásob', 'Stock reservation'),
  'commerce.inventory.inventory-source-conflict': label('Konflikt zdrojů zásob', 'Stock source conflict'),
  'commerce.inventory.reservation-confirmation': label('Potvrzení rezervace', 'Reservation confirmation'),
  'commerce.inventory.source-provisioning-policy': label('Pravidlo zásobování', 'Supply policy'),
  'commerce.inventory.stock-item': label('Skladová položka', 'Stock item'),
  'commerce.inventory.stock-location': label('Sklad', 'Stock location'),
  'commerce.inventory.stock-position': label('Skladová pozice', 'Stock position'),
  'commerce.inventory.stock-sharing-eligibility': label('Sdílení zásob', 'Stock sharing'),
  'commerce.market-catalog.market': label('Trh', 'Market'),
  'commerce.market-catalog.market-catalog-root': label('Katalog trhů', 'Market catalog'),
  'commerce.market-catalog.market-definition-revision': label('Revize trhu', 'Market revision'),
  'commerce.market-catalog.storefront-association': label('Přiřazení e-shopu k trhu', 'Storefront market link'),
  'commerce.order.acceptance-bundle': label('Přijetí objednávky', 'Order acceptance'),
  'commerce.order.commitment-attempt': label('Pokus o potvrzení objednávky', 'Order commitment attempt'),
  'commerce.order.finalization-intent': label('Dokončení objednávky', 'Order finalization'),
  'commerce.order.order': label('Objednávka e-shopu', 'Storefront order'),
  'commerce.order.proof-request': label('Žádost o doklad', 'Proof request'),
  'commerce.pricing.commercial-fee': label('Poplatek', 'Fee'),
  'commerce.pricing.price': label('Cena', 'Price'),
  'commerce.promotion.promotion': label('Akce', 'Promotion'),
  'commerce.promotion.voucher': label('Poukaz', 'Voucher'),
  'commerce.storefront-registry.storefront-application': label('E-shop', 'Storefront'),
  'commerce.tax.order-tax-finalization': label('Daň objednávky', 'Order tax'),
  'commerce.tax.tax-rule': label('Daňové pravidlo', 'Tax rule'),
  'crm.activities.activity': label('Aktivita', 'Activity'),
  'demo.crm.client': label('Klient', 'Client'),
  'demo.crm.contact': label('Kontaktní osoba', 'Contact person'),
  'demo.merchandise.order': label('Objednávka', 'Order'),
  'demo.merchandise.product': label('Produkt', 'Product'),
  'demo.sales-insights.metric': label('Ukazatel', 'Metric'),
  'demo.sales-pipeline.opportunity': label('Obchodní příležitost', 'Opportunity'),
  'demo.tagging.tag': label('Štítek', 'Tag'),
  'demo.workforce.employee': label('Zaměstnanec', 'Employee'),
  'facility.operations.asset': label('Majetek', 'Asset'),
  'facility.operations.device': label('Zařízení', 'Device'),
  'facility.operations.document': label('Provozní dokument', 'Operations document'),
  'facility.operations.meter': label('Měřidlo', 'Meter'),
  'finance.billing.document': label('Finanční doklad', 'Finance document'),
  'finance.billing.invoice': label('Faktura', 'Invoice'),
  'integration.symmy.import-job': label('Import ze Symmy', 'Symmy import'),
  'integration.symmy.sync-admission': label('Synchronizace se Symmy', 'Symmy sync'),
  'legal.agreements.contract': label('Smlouva', 'Contract'),
  'legal.agreements.document': label('Právní dokument', 'Legal document'),
  'party.registry.counterparty': label('Zákazník nebo dodavatel', 'Customer or supplier'),
  'party.registry.counterparty-role-period': label('Role zákazníka nebo dodavatele', 'Customer or supplier role'),
  'party.registry.duplicate-candidate-case': label('Podezření na duplicitu', 'Suspected duplicate'),
  'party.registry.organization-engagement-profile': label('Profil spolupráce s firmou', 'Company engagement profile'),
  'party.registry.party': label('Kontakt', 'Contact'),
  'party.registry.party-alias': label('Alias kontaktu', 'Contact alias'),
  'party.registry.party-contact-point': label('Kontaktní údaj', 'Contact detail'),
  'party.registry.party-correction': label('Oprava kontaktu', 'Contact correction'),
  'party.registry.party-match-decision': label('Rozhodnutí o shodě kontaktů', 'Contact match decision'),
  'party.registry.party-merge': label('Sloučení kontaktů', 'Contact merge'),
  'party.registry.party-official-identifier': label('Úřední identifikátor', 'Official identifier'),
  'party.registry.party-relationship': label('Vztah kontaktů', 'Contact relationship'),
  'party.registry.person-engagement-profile': label('Profil spolupráce s osobou', 'Person engagement profile'),
  'payment.core.payment': label('Platba', 'Payment'),
  'payment.core.payment-root': label('Platby', 'Payments'),
  'payment.term-catalog.payment-term': label('Platební podmínka', 'Payment term'),
  'payment.term-catalog.payment-term-catalog-root': label('Katalog platebních podmínek', 'Payment term catalog'),
  'pricing.price-group-catalog.price-group': label('Cenová skupina', 'Price group'),
  'pricing.price-group-catalog.price-group-catalog-root': label('Katalog cenových skupin', 'Price group catalog'),
  'privacy.core.dsr-case': label('Žádost subjektu údajů', 'Data subject request'),
  'privacy.core.identity-reconciliation': label('Sjednocení identity', 'Identity reconciliation'),
  'privacy.core.legal-basis-assignment': label('Právní základ zpracování', 'Legal basis'),
  'privacy.core.privacy-notice-acknowledgement': label('Potvrzení poučení', 'Notice acknowledgement'),
  'privacy.core.privacy-notice-version': label('Verze poučení o zpracování', 'Privacy notice version'),
  'privacy.core.privacy-responsibility-assignment': label('Odpovědnost za ochranu údajů', 'Privacy responsibility'),
  'privacy.core.privacy-subject': label('Subjekt údajů', 'Data subject'),
  'privacy.core.processing-activity': label('Činnost zpracování', 'Processing activity'),
  'privacy.core.processing-purpose': label('Účel zpracování', 'Processing purpose'),
  'projects.project': label('Projekt', 'Project'),
  'property.leasing.occupancy': label('Nájem', 'Lease'),
  'property.portfolio.asset': label('Majetek nemovitosti', 'Property asset'),
  'property.portfolio.property': label('Nemovitost', 'Property'),
  'property.portfolio.unit': label('Jednotka', 'Unit'),
  'work.tasks.task': label('Úkol', 'Task'),
} as const satisfies Readonly<Record<string, SearchResourceTypeLabel>>;

const labelByResourceType: ReadonlyMap<string, SearchResourceTypeLabel> = new Map(
  Object.entries(searchResourceTypeLabels),
);

/** The label of a resource type in the reader's language, or none for a type the composition does not name. */
export const searchResourceTypeLabel = (resourceType: string, language: string | undefined): string | undefined => {
  const entry = labelByResourceType.get(resourceType);
  if (entry === undefined) {
    return undefined;
  }
  const english = language?.startsWith('en') === true;
  return english ? entry.en : entry.cs;
};
