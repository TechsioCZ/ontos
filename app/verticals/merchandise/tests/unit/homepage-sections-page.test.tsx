// @rstest-environment happy-dom
// The homepage sections page (#2466) against in-process owner contracts: what every control sends, that the saved
// order of manual variants is the manager's, and that the preview names why a saved variant has no card.
import { saveLabelsFor } from '@app/admin-ui';
import { acted, buttons, text, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import type {
  HomepageSectionsResponseSchema,
  HomepageSectionVariantsResponseSchema,
  ManageHomepageSectionsPayloadSchema,
} from '@app/merchandise-storefront-contracts/homepage-sections/management';
import {
  HomepageSectionsResponseSchema as SectionsSchema,
  HomepageSectionVariantsResponseSchema as VariantsSchema,
} from '@app/merchandise-storefront-contracts/homepage-sections/management';
import { HomepageSectionsPreviewResponseSchema } from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import type {
  HomepageSectionOmissionSchema,
  HomepageSectionsPreviewRequest,
} from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import { PriceGroupSourceAssociationsApi } from '@app/price-group-catalog/apis/price-group-source-associations';
import { pricingApi } from '@app/pricing/api';
import { CatalogPagePricesRequestSchema } from '@app/pricing-contracts/catalog-page-prices';
import type { CatalogPagePrice, CatalogPagePriceItem } from '@app/pricing-contracts/catalog-page-prices';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { symmyIntegrationApi } from '@app/symmy-integration/api';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { Effect, Layer, Option, Schema } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterEach, beforeEach, expect, it } from 'effect-rstest';
import { manageHomepageSectionsActionSchemaErrorLive } from '../../api/manage-homepage-sections-action-problems.ts';
import { HomepageSectionVariantsApi } from '../../shared/apis/homepage-section-variants.ts';
import { HomepageSectionsPreviewApi } from '../../shared/apis/homepage-sections-preview.ts';
import { HomepageSectionsApi } from '../../shared/apis/homepage-sections.ts';
import { ManageHomepageSectionsActionApi } from '../../shared/apis/manage-homepage-sections-action.ts';
import type { ManageHomepageSectionsActionProblem } from '../../shared/apis/manage-homepage-sections-action.ts';
import { RecordsApi, RecordsResponseSchema } from '../../shared/apis/records.ts';
import { HomepageSectionsPage } from '../../src/routes/[lang]/prodej/sekce-homepage/page.tsx';
import { mountInRoute } from '../support/module-ui.ts';

const labels = saveLabelsFor('cs');
const tips = '30000000-0000-4000-8000-000000000001';
const best = '30000000-0000-4000-8000-000000000002';
const marketId = '40000000-0000-4000-8000-000000000001';

const variantOf = (id: string, size: string) => ({
  parameters: [{ label: 'Závit', unit: '', value: size }],
  productName: 'Šroub',
  variant: { productId: 'bolt', variantId: id },
  variantCode: `KOD-${id}`,
  variantName: size,
});
const [a, b, c] = [variantOf('A', 'M6 × 20'), variantOf('B', 'M6 × 30'), variantOf('C', 'M6 × 40')];

const itemsOf = (...ids: readonly string[]) =>
  ids.map((variantId, index) => ({ position: index + 1, variant: { productId: 'bolt', variantId } }));
const sectionOf = (id: string, name: string, over: { readonly active?: boolean; readonly revision?: number } = {}) => ({
  active: over.active ?? true,
  createdAt: '2027-01-01T08:00:00.000Z',
  id,
  position: id === tips ? 1 : 2,
  revision: over.revision ?? 3,
  settings: {
    domains: ['akros-storefront'],
    maximumCards: 8,
    name,
    selection: { items: itemsOf('A', 'B', 'C'), mode: 'manual' },
    validity: {},
  },
  updatedAt: '2027-01-01T08:00:00.000Z',
});

const decodeSections = (
  sections: readonly ReturnType<typeof sectionOf>[],
): typeof HomepageSectionsResponseSchema.Type =>
  Schema.decodeUnknownSync(SectionsSchema)({ canManage: true, sections, variants: [a, b, c] });
const decodePreview = Schema.decodeUnknownSync(HomepageSectionsPreviewResponseSchema);
const found: typeof HomepageSectionVariantsResponseSchema.Type = Schema.decodeUnknownSync(VariantsSchema)({
  variants: [variantOf('D', 'M8 × 20')],
});
const records = Schema.decodeUnknownSync(RecordsResponseSchema)({
  actorPrincipalRef: {
    principalId: '20000000-0000-4000-8000-000000000002',
    tenantId: '20000000-0000-4000-8000-000000000001',
  },
  canWrite: true,
  markets: [
    {
      currency: 'CZK',
      exceptionCounts: { notOffered: 0, offered: 0 },
      exchangeRate: '1',
      marketCode: 'CZ',
      marketId,
      offerMode: 'WHOLE_CATALOGUE',
      revision: 1,
      roundingMinor: 1,
      updatedAt: '2027-01-01T08:00:00.000Z',
    },
  ],
  movements: [],
  orders: [],
  products: [],
  revision: 4,
});

const commands: (typeof ManageHomepageSectionsPayloadSchema.Encoded)['command'][] = [];
const previews: HomepageSectionsPreviewRequest[] = [];
const searches: string[] = [];
interface OwnerState {
  preview: typeof HomepageSectionsPreviewResponseSchema.Type;
  reads: number;
  refusal: Option.Option<ManageHomepageSectionsActionProblem>;
  sections: typeof HomepageSectionsResponseSchema.Type;
}
const server: OwnerState = {
  preview: decodePreview({ resolvedAt: '2027-01-01T09:00:00.000Z', sections: [] }),
  reads: 0,
  refusal: Option.none(),
  sections: decodeSections([]),
};

/** What the owner answers to a change: every section on its next revision. */
const committed = () => ({
  sections: server.sections.sections.map(({ active, id, position, revision }) => ({
    active,
    id,
    position,
    revision: revision + 1,
  })),
});

const prefix = '/merchandise-api';
const SectionsApi = HomepageSectionsApi.prefix(prefix);
const LookupApi = HomepageSectionVariantsApi.prefix(prefix);
const PreviewApi = HomepageSectionsPreviewApi.prefix(prefix);
const ActionApi = ManageHomepageSectionsActionApi.prefix(prefix);
const StaffRecordsApi = RecordsApi.prefix(prefix);
/** The ERP price lists: one class, with a price, none, one finer than haléře and an undecided one. */
const uuid = (number: number) => `50000000-0000-4000-8000-${String(number).padStart(12, '0')}`;
const tenantId = '20000000-0000-4000-8000-000000000001';
const instant = '2026-10-15T10:00:00.000Z';
const fingerprint = 'a'.repeat(64);
const erp = {
  'price-group-catalog': '/price-group-catalog-api',
  pricing: '/pricing-api',
  'symmy-integration': '/symmy-integration-api',
} as const;
const priceGroupRef = {
  moduleId: 'pricing.price-group-catalog',
  resourceId: uuid(30),
  resourceType: 'pricing.price-group-catalog.price-group',
  tenantId,
} as const;
const priceList = {
  group: {
    businessCode: 'SYMMY_T26_TRIDA_3',
    catalogRevision: 1,
    definition: {
      acceptedCatalogRevision: 1,
      classificationPurpose: 'test',
      compatibilityContracts: [{ contractId: 'test', version: 1 }],
      created: { actionInvocationId: uuid(31), actorPrincipalId: uuid(32), reason: 'test', trustedAt: instant },
      definitionRevisionId: uuid(33),
      description: 'test',
      displayName: 'SYMMY_T26_TRIDA_3',
      effectivePeriod: { effectiveFrom: instant, effectiveTo: null },
      meaningFingerprint: fingerprint,
      previousDefinitionRevisionId: null,
      priceGroupRef,
      revisionNumber: 1,
      semanticContinuity: null,
    },
    lifecycle: { activeFrom: instant, retiredAt: null, state: 'ACTIVE' },
    meaningFingerprint: fingerprint,
  },
  priceGroupRef,
  sourceCorrelation: {
    issuer: 'symmy-akros',
    mappingVersion: 'v1',
    namespace: 'akros-erp',
    recordKey: 'SYMMY-T26-TRIDA_3',
    routeId: '9e355544-4242-4704-a9d3-0ef0832fc328',
  },
};
const listAmounts = new Map([
  [uuid(51), '1.05'],
  [uuid(52), '1.05'],
  [uuid(54), '1.055'],
]);
const listPriceOf = (item: CatalogPagePriceItem): CatalogPagePrice => {
  const variantId = item.catalogSelection.variantRef.resourceId;
  const amount = listAmounts.get(variantId);
  if (amount === undefined) {
    return variantId === uuid(53)
      ? { ...item, _tag: 'NO_APPLICABLE_PRICE', retryable: false }
      : { ...item, _tag: 'PRICING_INDETERMINATE', reason: 'OWNER_STATE_UNAVAILABLE', retryable: true };
  }
  return {
    ...item,
    _tag: 'PRICE_FOUND',
    channelId: 'B2C',
    priceGroupSelector: { kind: 'PRICE_GROUP', priceGroupRef },
    priceRef: {
      moduleId: 'commerce.pricing',
      resourceId: uuid(34),
      resourceType: 'commerce.pricing.price',
      tenantId,
    },
    priceRevision: {
      effectiveFrom: instant,
      monetaryAmount: { amount, currencyCode: 'CZK' },
      monetaryBoundary: 'PRE_TAX',
      revision: 1,
      revisionId: uuid(35),
    },
    quantityTiers: { _tag: 'QUANTITY_TIERS_UNAVAILABLE', retryable: true },
  };
};
const listsEndpoint = PriceGroupSourceAssociationsApi.groups.priceGroupSourceAssociations.endpoints.execute.prefix(
  erp['price-group-catalog'],
);
const sourceEndpoint = symmyIntegrationApi.groups.symmyCompanyStockSource.endpoints.execute.prefix(
  erp['symmy-integration'],
);
const { catalogPagePrices, externalPriceSourceScopes } = pricingApi.prefix(erp.pricing).groups;
const pricesEndpoint = catalogPagePrices.endpoints.execute;
const scopesEndpoint = externalPriceSourceScopes.endpoints.execute;
const answers = (body: Schema.Json) => Effect.succeed(HttpServerResponse.jsonUnsafe(body));

const network = browserNetwork(
  shellGatewayIssuer({ merchandise: prefix, ...erp }).application,
  HttpRouter.add(listsEndpoint.method, listsEndpoint.path, () =>
    answers({ associations: [priceList], count: 1, limit: 100, offset: 0 }),
  ),
  HttpRouter.add(sourceEndpoint.method, sourceEndpoint.path, () => answers({ customerConfigurationIds: ['akros'] })),
  HttpRouter.add(scopesEndpoint.method, scopesEndpoint.path, () =>
    answers({
      scopes: [{ channelId: 'B2C', currencyCode: 'CZK', marketId: 'cz', unitId: uuid(36), unitQuantity: '1' }],
    }),
  ),
  HttpRouter.add(pricesEndpoint.method, pricesEndpoint.path, () =>
    HttpServerRequest.schemaBodyJson(CatalogPagePricesRequestSchema).pipe(
      Effect.orDie,
      Effect.map((request) =>
        HttpServerResponse.jsonUnsafe({
          _tag: 'CATALOG_PAGE_PRICED',
          effectiveAt: instant,
          prices: request.priceGroupRef?.resourceId === uuid(30) ? request.items.map(listPriceOf) : [],
        }),
      ),
    ),
  ),
  serveApi(
    SectionsApi,
    HttpApiBuilder.group(SectionsApi, 'homepageSections', (group) =>
      group.handle('execute', () =>
        Effect.sync(() => {
          server.reads += 1;
          return server.sections;
        }),
      ),
    ),
  ),
  serveApi(
    LookupApi,
    HttpApiBuilder.group(LookupApi, 'homepageSectionVariants', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.sync(() => {
          searches.push(payload.query);
          return found;
        }),
      ),
    ),
  ),
  serveApi(
    PreviewApi,
    HttpApiBuilder.group(PreviewApi, 'homepageSectionsPreview', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.sync(() => {
          previews.push(payload);
          return server.preview;
        }),
      ),
    ),
  ),
  serveApi(
    ActionApi,
    HttpApiBuilder.group(ActionApi, 'manageHomepageSectionsAction', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.suspend(() => {
          commands.push(payload.command);
          return Option.match(server.refusal, { onNone: () => Effect.succeed(committed()), onSome: Effect.fail });
        }),
      ),
    ).pipe(Layer.provide(manageHomepageSectionsActionSchemaErrorLive)),
  ),
  serveApi(
    StaffRecordsApi,
    HttpApiBuilder.group(StaffRecordsApi, 'records', (group) => group.handle('execute', () => Effect.succeed(records))),
  ),
);

const element = <E extends Element>(selector: string): E =>
  Option.getOrThrow(Option.fromNullOr(document.querySelector<E>(selector)));
const click = (name: string) => acted(() => Option.getOrThrow(Option.fromUndefinedOr(buttons(name).at(-1))).click());
const typeInto = (id: string, value: string) =>
  acted(() => {
    const input = element<HTMLInputElement>(`#${id}`);
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
/** Ticks the checkbox, switch or radio button with this label. */
const tick = (label: string) =>
  acted(() => {
    const control = [...document.querySelectorAll('label')].find((entry) => entry.textContent?.includes(label));
    Option.getOrThrow(Option.fromNullishOr(control?.querySelector('input') ?? control)).click();
  });
const amounts = () =>
  [...document.querySelectorAll('[data-testid="homepage-preview-cards"] > li > span:last-child')].map((cell) =>
    (cell.textContent ?? '').replaceAll(/\s/gu, ' '),
  );
const choose = (name: string, value: string) =>
  Effect.gen(function* chooseOption() {
    const trigger = document
      .querySelector(`select[name="${name}"]`)
      ?.parentElement?.querySelector<HTMLButtonElement>('[data-part="trigger"]');
    const selector = `[role="option"][data-value="${value}"]`;
    yield* acted(() => trigger?.click());
    yield* waitUntil(() => document.querySelector(selector) !== null);
    yield* acted(() => element<HTMLElement>(selector).click());
  });
const rows = (testId: string) =>
  [...document.querySelectorAll(`[data-testid="${testId}"] > li`)].map((row) => row.textContent ?? '');

const foundVariant = () =>
  [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((entry) => entry.textContent?.includes('KOD-D'));

const open = Effect.gen(function* openPage() {
  yield* Layer.build(network);
  yield* pinTestDocument;
  yield* mountInRoute(<HomepageSectionsPage />, { path: 'prodej/sekce-homepage', url: '/cs/prodej/sekce-homepage' });
  yield* waitUntil(() => server.reads === 1 && !text().includes('Načítám sekce…'));
});
const save = click(labels.save);

beforeEach(() => {
  commands.length = 0;
  previews.length = 0;
  searches.length = 0;
  server.reads = 0;
  server.refusal = Option.none();
  server.sections = decodeSections([sectionOf(tips, 'Tipy'), sectionOf(best, 'Nejlepší', { active: false })]);
});
afterEach(unmountAll);

it.live('creates a section with the default bestseller rules and the limit of 8 cards', () =>
  Effect.gen(function* create() {
    yield* open;
    yield* click('Nová sekce');
    expect(buttons(labels.save)[0]?.disabled).toBe(true);
    yield* typeInto('homepage-section-name', 'Nejprodávanější');
    expect(text()).toContain('Vyberte alespoň jednu doménu');
    expect(buttons(labels.save)[0]?.disabled).toBe(true);
    yield* tick('AKROS e-shop');
    yield* save;
    yield* waitUntil(() => server.reads === 2);
    expect(commands).toEqual([
      {
        _tag: 'CreateHomepageSection',
        active: false,
        settings: {
          domains: ['akros-storefront'],
          maximumCards: 8,
          name: 'Nejprodávanější',
          selection: {
            automatic: { filters: {}, sort: { by: 'bestselling', salesPeriod: { days: 30, kind: 'last-days' } } },
            mode: 'automatic',
          },
          validity: {},
        },
      },
    ]);
    yield* waitUntil(() => document.querySelector('#homepage-section-name') === null);
  }),
);

it.live('an edit sends the whole settings in Prague time and then the changed activity on the new revision', () =>
  Effect.gen(function* edit() {
    yield* open;
    yield* click('Upravit: Nejlepší');
    yield* typeInto('homepage-section-maximum-cards', '4');
    yield* typeInto('homepage-section-valid-from', '2027-01-05T09:00');
    yield* typeInto('homepage-section-valid-until', '2027-07-05T17:00');
    yield* tick('Aktivní – sekce');
    yield* save;
    yield* waitUntil(() => commands.length === 2);
    expect(commands).toEqual([
      {
        _tag: 'EditHomepageSection',
        expectedRevision: 3,
        sectionId: best,
        settings: {
          domains: ['akros-storefront'],
          maximumCards: 4,
          name: 'Nejlepší',
          selection: { items: itemsOf('A', 'B', 'C'), mode: 'manual' },
          validity: { validFrom: '2027-01-05T08:00:00.000Z', validUntil: '2027-07-05T15:00:00.000Z' },
        },
      },
      { _tag: 'ActivateHomepageSection', expectedRevision: 4, sectionId: best },
    ]);
  }),
);

it.live('duplicates, reorders, switches off and on, and deletes only after a confirmation', () =>
  Effect.gen(function* rowCommands() {
    yield* open;
    // The list takes the next command only once it is read again.
    const sent = (count: number) =>
      waitUntil(
        () =>
          commands.length === count && server.reads === count + 1 && buttons('Duplikovat: Tipy')[0]?.disabled === false,
      );
    yield* click('Duplikovat: Tipy');
    yield* sent(1);
    yield* click('Posunout výš: Nejlepší');
    yield* sent(2);
    yield* click('Deaktivovat: Tipy');
    yield* sent(3);
    yield* click('Aktivovat: Nejlepší');
    yield* sent(4);
    yield* click('Smazat: Nejlepší');
    yield* networkIdle;
    expect(commands).toHaveLength(4);
    expect(text()).toContain('Smazat sekci „Nejlepší“?');
    yield* click('Smazat');
    yield* sent(5);
    expect(commands).toEqual([
      { _tag: 'DuplicateHomepageSection', expectedRevision: 3, name: 'Tipy (kopie)', sectionId: tips },
      { _tag: 'ReorderHomepageSections', sectionIds: [best, tips] },
      { _tag: 'DeactivateHomepageSection', expectedRevision: 3, sectionId: tips },
      { _tag: 'ActivateHomepageSection', expectedRevision: 3, sectionId: best },
      { _tag: 'DeleteHomepageSection', expectedRevision: 3, sectionId: best },
    ]);
  }),
);

it.live('S12: finds a variant by its code, and saves the manual variants in the order they were put in', () =>
  Effect.gen(function* manual() {
    yield* open;
    yield* click('Upravit: Tipy');
    expect(rows('homepage-section-items')[0]).toContain('KOD-A · Závit: M6 × 20');
    yield* click('Posunout výš: Šroub – M6 × 40 (KOD-C)');
    yield* click('Posunout výš: Šroub – M6 × 40 (KOD-C)');
    yield* click('Odebrat: Šroub – M6 × 30 (KOD-B)');
    yield* acted(() => {
      const input = element<HTMLInputElement>('#homepage-section-variant-input');
      input.focus();
      input.click();
    });
    yield* typeInto('homepage-section-variant-input', 'KOD-D');
    yield* waitUntil(() => foundVariant() !== undefined);
    expect(searches).toEqual(['KOD-D']);
    yield* acted(() => foundVariant()?.click());
    expect(rows('homepage-section-items').map((row) => /KOD-\w/u.exec(row)?.[0])).toEqual(['KOD-C', 'KOD-A', 'KOD-D']);
    yield* save;
    yield* waitUntil(() => commands.length === 1);
    expect(commands[0]).toMatchObject({
      settings: { selection: { items: itemsOf('C', 'A', 'D'), mode: 'manual' } },
    });
  }),
);

it.live('combined mode pins the typed position and refuses one over the card limit', () =>
  Effect.gen(function* combined() {
    yield* open;
    yield* click('Upravit: Tipy');
    yield* tick('Kombinovaný');
    yield* typeInto('homepage-section-position-2', '9');
    expect(text()).toContain('Každá varianta potřebuje vlastní pozici');
    yield* typeInto('homepage-section-position-2', '5');
    yield* save;
    yield* waitUntil(() => commands.length === 1);
    expect(commands[0]).toMatchObject({
      settings: {
        selection: {
          automatic: { filters: {} },
          items: [{ position: 1 }, { position: 2 }, { position: 5, variant: { variantId: 'C' } }],
          mode: 'combined',
        },
      },
    });
  }),
);

it.live('S06 and S12: the preview shows the cards in order and why each saved variant is left out', () =>
  Effect.gen(function* preview() {
    const card = (variant: typeof a) => ({
      ...variant,
      detailPath: '/produkt/sroub',
      price: { currency: 'CZK', grossMinor: 12_100, netMinor: 10_000, unit: 'ks' },
    });
    const omitted = (position: number, summary: typeof a, omission: typeof HomepageSectionOmissionSchema.Encoded) => ({
      omission,
      position,
      summary,
      variant: summary.variant,
    });
    server.preview = decodePreview({
      resolvedAt: '2027-01-01T09:00:00.000Z',
      sections: [
        {
          cards: [card(c), card(b)],
          id: tips,
          name: 'Tipy',
          omittedItems: [
            omitted(2, a, { reason: 'sold-out' }),
            omitted(4, variantOf('D', 'M8'), { neededQuantity: 10, reason: 'insufficient-stock', unit: 'ks' }),
            omitted(5, variantOf('E', 'M10'), { reason: 'availability-unknown' }),
            omitted(6, variantOf('F', 'M12'), { reason: 'not-visible-on-domain' }),
            omitted(7, variantOf('G', 'M16'), { reason: 'over-limit' }),
          ],
          visibility: 'shown',
        },
      ],
    });
    yield* open;
    yield* click('Náhled: Tipy');
    yield* waitUntil(() => rows('homepage-preview-cards').length === 2);
    expect(previews).toMatchObject([
      {
        context: { customer: { kind: 'guest' }, domain: 'akros-storefront', marketId },
        sectionId: tips,
      },
    ]);
    expect(rows('homepage-preview-cards')[0]).toContain('KOD-C');
    expect(rows('homepage-preview-cards')[1]).toContain('KOD-B');
    const [soldOut, tooFew, unknown, hidden, over] = rows('homepage-preview-omitted');
    expect(soldOut).toMatch(/KOD-A.*Vyprodáno/u);
    expect(tooFew).toMatch(/KOD-D.*Nedostatek kusů pro minimální odběr \(potřeba 10 ks\)/u);
    expect(unknown).toMatch(/KOD-E.*Dostupnost nelze ověřit/u);
    expect(hidden).toMatch(/KOD-F.*Na této doméně není/u);
    expect(over).toMatch(/KOD-G.*Nad limit/u);
  }),
);

it.live('S09: a B2B company previews the same cards at its own prices without VAT first, never at the public one', () =>
  Effect.gen(function* companyPreview() {
    // One public price; the list answers each card differently.
    const card = (name: string, number: number, discountable = true) => ({
      ...variantOf(name, name),
      catalogVariantId: uuid(number),
      detailPath: '/produkt/sroub',
      ownPriceBasis: { catalogProductId: uuid(50), discountable, vatRate: 21 },
      price: { currency: 'CZK', grossMinor: 242, netMinor: 200, unit: 'ks' },
    });
    server.preview = decodePreview({
      resolvedAt: '2027-01-01T09:00:00.000Z',
      sections: [
        {
          cards: [
            card('SLEVA', 51),
            card('VYLOUCENO', 52, false),
            card('BEZ-CENIKU', 53),
            card('HALERE', 54),
            card('NEZNAMA', 55),
          ],
          id: tips,
          name: 'Tipy',
          omittedItems: [],
          visibility: 'shown',
        },
      ],
    });
    yield* open;
    yield* click('Náhled: Tipy');
    yield* waitUntil(() => rows('homepage-preview-cards').length === 5);
    const shownCodes = () => rows('homepage-preview-cards').map((row) => /KOD-[A-Z-]+/u.exec(row)?.[0]);
    const codes = shownCodes();
    expect(amounts()).toEqual(Array.from({ length: 5 }, () => '2,42 Kč / ks'));

    yield* tick('Přihlášený zákazník nebo B2B firma');
    yield* waitUntil(() => document.querySelector('#homepage-preview-discount') !== null);
    yield* choose('priceListId', uuid(30));
    yield* typeInto('homepage-preview-discount', '45');
    yield* waitUntil(() => amounts()[0]?.startsWith('0,58') === true);
    expect(amounts()).toEqual([
      '0,58 Kč bez DPH / ks0,70 Kč s DPH',
      '1,05 Kč bez DPH / ks1,27 Kč s DPH',
      '1,10 Kč bez DPH / ks1,33 Kč s DPH',
      'Bez ceny',
      'Bez ceny',
    ]);
    expect(shownCodes()).toEqual(codes);
    expect(previews.every(({ context }) => context.customer.kind === 'guest')).toBe(true);

    yield* typeInto('homepage-preview-discount', '100');
    yield* waitUntil(() => text().includes('Zadejte slevu od 0 do 99,99 %.'));
    expect(rows('homepage-preview-cards')).toEqual([]);
  }),
);

it.live('an empty section previews as empty and stays editable', () =>
  Effect.gen(function* empty() {
    server.preview = decodePreview({
      resolvedAt: '2027-01-01T09:00:00.000Z',
      sections: [
        { cards: [], id: tips, name: 'Tipy', omittedItems: [], salesData: 'unavailable', visibility: 'empty' },
      ],
    });
    yield* open;
    yield* click('Upravit: Tipy');
    yield* waitUntil(() => text().includes('Sekce nemá žádnou kartu k zobrazení.'));
    expect(text()).toContain('Údaje o prodejnosti nejsou dostupné');
    expect(document.querySelector<HTMLInputElement>('#homepage-section-name')?.disabled).toBe(false);
  }),
);

it.live('a refused stale edit keeps the draft, reads the sections again and offers the current version', () =>
  Effect.gen(function* stale() {
    yield* open;
    yield* click('Upravit: Tipy');
    yield* typeInto('homepage-section-name', 'Moje tipy');
    server.refusal = Option.some({
      _tag: 'ManageHomepageSectionsActionConflictProblem',
      code: 'merchandise_revision_conflict',
      detail: 'The section changed',
      status: 409,
      title: 'Conflict',
      type: 'about:blank',
    });
    server.sections = decodeSections([sectionOf(tips, 'Tipy od kolegy', { revision: 7 }), sectionOf(best, 'Nejlepší')]);
    yield* save;
    yield* waitUntil(() => server.reads === 2 && text().includes('Tipy od kolegy'));
    expect(text()).toContain(labels.conflict);
    expect(element<HTMLInputElement>('#homepage-section-name').value).toBe('Moje tipy');

    server.refusal = Option.none();
    yield* click(labels.reloadLatest);
    yield* waitUntil(() => element<HTMLInputElement>('#homepage-section-name').value === 'Tipy od kolegy');
    yield* networkIdle;
    yield* typeInto('homepage-section-name', 'Naše tipy');
    yield* save;
    yield* waitUntil(() => commands.length === 2);
    expect(commands[1]).toMatchObject({ expectedRevision: 7, settings: { name: 'Naše tipy' } });
  }),
);

it.live('without the right to manage, the page only lists and previews', () =>
  Effect.gen(function* readOnly() {
    server.sections = { ...server.sections, canManage: false };
    yield* open;
    expect(buttons('Nová sekce')).toHaveLength(0);
    expect(buttons('Upravit: Tipy')).toHaveLength(0);
    expect(buttons('Náhled: Tipy')).toHaveLength(1);
  }),
);
