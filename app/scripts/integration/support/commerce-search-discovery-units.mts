import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import {
  executeCreateAttributeDefinitionWithAuthorization,
  executeCreateConfigurationUnitWithAuthorization,
  executeGovernDiscoveryAuthorityWithAuthorization,
  executeGovernVariantAllowedValuesWithAuthorization,
  executeGovernVariantAxesWithAuthorization,
  executeSetVariantAttributeOverrideWithAuthorization,
} from '@app/catalog/api/client';
import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { DateTime, Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import { CreateAttributeDefinitionResultSchema } from '../../../verticals/catalog/shared/actions/create-attribute-definition.ts';
import { CreateConfigurationUnitResultSchema } from '../../../verticals/catalog/shared/actions/create-configuration-unit.ts';
import { GovernDiscoveryAuthorityResultSchema } from '../../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { GovernVariantAllowedValuesResultSchema } from '../../../verticals/catalog/shared/actions/govern-variant-allowed-values.ts';
import { GovernVariantAxesResultSchema } from '../../../verticals/catalog/shared/actions/govern-variant-axes.ts';
import { SetVariantAttributeOverrideResultSchema } from '../../../verticals/catalog/shared/actions/set-variant-attribute-override.ts';
import { ConfigurationUnitRefSchema } from '../../../verticals/catalog/shared/resources/configuration-unit.ts';
import { axisListingDifference, matchesAxisListing } from './commerce-search-discovery-axis.mts';
import {
  applyAttribute,
  catalogActions,
  confirmMember,
  createBlue,
  createMug,
  publishMug,
  seedDiscoveryCompanyProducts,
  typeMug,
} from './commerce-search-discovery-catalog.mts';
import { discoveryOfferedSorts, discoveryUnavailableLink } from './commerce-search-discovery-expected.mts';
import { mintDiscoveryGuestClient } from './commerce-search-discovery-guest.mts';
import { discoveryUnavailable } from './commerce-search-discovery-host-assertions.mts';
import {
  GuestDiscoveryRelease,
  initializePopulation,
  registerStorefront,
  requestSlice,
  startDiscoveryHost,
} from './commerce-search-discovery-host.spec.mts';
import type { Host } from './commerce-search-discovery-host.spec.mts';
import { seedDiscoverySecondPolicy } from './commerce-search-discovery-policy.mts';
import { runDiscoveryEnrollments } from './commerce-search-discovery-runner-cycle.mts';
import { warmDiscoveryWorker } from './commerce-search-discovery-worker.mts';

/**
 * #1683 E1: a shopper filters a measured Variant Axis by a range in a Unit the value is not stored in, through the
 * real chain Catalog -> Assortment -> Commerce Search worker -> storefront API, on PostgreSQL. Two Tenants, each with
 * its own storefront, Units and axis:
 * - Tenant A stores Délka in mm and binds cm too, so Catalog's recorded cm/mm fact hands Search the cm amount.
 * - Tenant B stores Šířka in cm. Its own Unit "palec" is based on 2.54 cm; its Unit "loket" has no conversion.
 * Both Tenants have a Unit coded "cm"; the same code is never the same Unit. A range in the other Tenant's "cm",
 * in a Unit nobody has, or in a Unit with no conversion is refused alike. Counts are distinct Products, and the
 * converted Unit adds no facet bucket: every value is listed once, in the Unit Catalog stores it in.
 */
const czech = 'cs-CZ';
const reason = 'D26 converted-unit filters';
const evidenceRefs = ['fixture:d26-converted-units:1'] as const;
const quantity = 'length';
const failure = (why: string) => new Error(`D26 converted units: ${why}`);
const unexpected = (action: string) => Effect.fail(failure(`unexpected ${action} receipt`));

interface Title {
  readonly czech: string;
  readonly english: string;
}
interface UnitSpec {
  /** One of this Unit is `numerator` of the earlier Unit with code `of`: the merchant's own conversion. */
  readonly base?: { readonly numerator: string; readonly of: string };
  readonly code: string;
  readonly meaning: string;
}
interface ShopSpec {
  readonly amounts: readonly [number, number];
  readonly axis: { readonly label: string; readonly meaning: string };
  /** Symbols bound on the axis, each to the Unit with that code; the first is the stored, canonical symbol. */
  readonly bound: readonly [string, ...string[]];
  readonly plain: Title;
  readonly product: Title;
  readonly units: readonly UnitSpec[];
}

const tenantA: ShopSpec = {
  amounts: [800, 1200],
  axis: { label: 'Délka', meaning: 'Délka lišty' },
  bound: ['mm', 'cm'],
  plain: { czech: 'Montážní lepidlo', english: 'Mounting glue' },
  product: { czech: 'Hliníková lišta', english: 'Aluminium strip' },
  units: [
    { code: 'mm', meaning: 'Milimetr' },
    { code: 'cm', meaning: 'Centimetr' },
  ],
};
const tenantB: ShopSpec = {
  amounts: [127, 254],
  axis: { label: 'Šířka', meaning: 'Šířka role' },
  bound: ['cm'],
  plain: { czech: 'Lněný provázek', english: 'Linen twine' },
  product: { czech: 'Jutová role', english: 'Jute roll' },
  units: [
    { code: 'cm', meaning: 'Centimetr' },
    { base: { numerator: '2.54', of: 'cm' }, code: 'palec', meaning: 'Palec obchodníka, 2,54 cm' },
    { code: 'loket', meaning: 'Loket bez převodu' },
  ],
};

type Act = ReturnType<typeof catalogActions>;
interface SeededUnit {
  readonly revision: typeof CatalogRevisionNumberSchema.Type;
  readonly unitRef: (typeof CreateConfigurationUnitResultSchema.Type)['unit'];
}
const createUnit = Effect.fnUntraced(function* createUnit(
  act: Act,
  tenantId: string,
  spec: UnitSpec,
  created: ReadonlyMap<string, SeededUnit>,
) {
  const action = 'create-configuration-unit';
  const unitRef = {
    moduleId: 'commerce.catalog',
    resourceId: randomUUID(),
    resourceType: 'commerce.catalog.unit',
    tenantId,
  } as const;
  const baseUnit = spec.base === undefined ? undefined : created.get(spec.base.of);
  if (!Schema.is(ConfigurationUnitRefSchema)(unitRef) || (spec.base !== undefined && baseUnit === undefined)) {
    return yield* unexpected(action);
  }
  const base =
    spec.base === undefined || baseUnit === undefined
      ? {}
      : { base: { denominator: '1', numerator: spec.base.numerator, ...baseUnit } };
  const effectiveFrom = DateTime.formatIso(yield* DateTime.now);
  const { code, meaning } = spec;
  const { revision, unit } = yield* act(action, CreateConfigurationUnitResultSchema, (...args) =>
    executeCreateConfigurationUnitWithAuthorization(
      { ...base, code, dimension: quantity, effectiveFrom, evidenceRefs, meaning, reason, unitRef },
      ...args,
    ),
  );
  if (
    unit.resourceId !== unitRef.resourceId ||
    unit.tenantId !== tenantId ||
    revision !== 1 ||
    !Schema.is(CatalogRevisionNumberSchema)(revision)
  ) {
    return yield* unexpected(action);
  }
  const seeded: SeededUnit = { revision, unitRef: unit };
  return seeded;
});

/** One measured Variant Axis Product with two Variants, and one Product with no axis at all. */
const seedCatalog = Effect.fnUntraced(function* seedCatalog(host: Host, spec: ShopSpec, generation: string) {
  const { compositionRevision, ownerBaseUrl, signBuyer, tenantId } = host;
  const access = { compositionRevision, ownerBaseUrl, signBuyer, tenantId };
  const [plainId] = yield* seedDiscoveryCompanyProducts(access, [spec.plain], true);
  const act = catalogActions(access);
  const units = new Map<string, SeededUnit>();
  for (const unit of spec.units) {
    units.set(unit.code, yield* createUnit(act, tenantId, unit, units));
  }
  const [canonical] = spec.bound;
  const definitionAction = 'create-attribute-definition';
  const { attributeDefinitionRef, revision: definitionRevision } = yield* act(
    definitionAction,
    CreateAttributeDefinitionResultSchema,
    (...args) =>
      executeCreateAttributeDefinitionWithAuthorization(
        {
          ...spec.axis,
          levels: ['VARIANT'],
          measurement: { canonicalUnit: canonical, decimalPlaces: 0, quantity },
          multiplicity: 'SINGLE',
          reason,
          specialStates: [],
          valueKind: 'MEASUREMENT',
        },
        ...args,
      ),
  );
  if (definitionRevision !== 1 || attributeDefinitionRef.tenantId !== tenantId || plainId === undefined) {
    return yield* unexpected(definitionAction);
  }
  const mug = yield* createMug(access, spec.product.czech);
  const { productRef } = mug;
  const typed = yield* typeMug(act, mug, [attributeDefinitionRef], generation, 'VARIANT');
  const second = yield* createBlue(act, typed);
  yield* applyAttribute(act, typed, attributeDefinitionRef, true);
  const [first, last] = spec.amounts.map((amount) => ({ amount, kind: 'MEASUREMENT', unit: canonical }) as const);
  if (first === undefined || last === undefined) {
    return yield* unexpected('measurement');
  }
  const values = [first, last] as const;
  const members = [
    [typed.variantRef, first],
    [second, last],
  ] as const;
  for (const [variantRef, value] of members) {
    const override = yield* act('set-variant-attribute-override', SetVariantAttributeOverrideResultSchema, (...args) =>
      executeSetVariantAttributeOverrideWithAuthorization(
        {
          attributeDefinitionRef,
          classification: { evidenceRefs, kind: 'NON_MATERIAL', reason },
          evidenceRefs,
          expectedRevision: null,
          productRef,
          reason,
          values: [value],
          variantRef,
        },
        ...args,
      ),
    );
    if (override.revision !== 1 || override.state !== 'SET') {
      return yield* unexpected('set-variant-attribute-override');
    }
  }
  const basis = { attributeDefinitionRef, definitionRevision, expectedAllowanceRevision: 0 } as const;
  const axes = yield* act('govern-variant-axes', GovernVariantAxesResultSchema, (...args) =>
    executeGovernVariantAxesWithAuthorization(
      {
        axes: [basis],
        classification: { evidenceRefs, kind: 'AXIS_ADDITION', reason },
        expectedAxisRevision: 0,
        productRef,
        reason,
      },
      ...args,
    ),
  );
  if (!axes.changed || axes.axisRevision !== 1) {
    return yield* unexpected('govern-variant-axes');
  }
  const allowed = yield* act('govern-variant-allowed-values', GovernVariantAllowedValuesResultSchema, (...args) =>
    executeGovernVariantAllowedValuesWithAuthorization(
      { ...basis, evidenceRefs, expectedAxisRevision: axes.axisRevision, productRef, reason, values },
      ...args,
    ),
  );
  if (!allowed.changed || allowed.allowanceRevision !== 1) {
    return yield* unexpected('govern-variant-allowed-values');
  }
  yield* confirmMember(act, productRef, typed.variantRef, mug.initialVariantRevision, axes.axisRevision);
  yield* confirmMember(act, productRef, second, 1, axes.axisRevision);
  yield* publishMug(act, typed, spec.product.english, [typed.variantRef, second]);

  const attributeId = attributeDefinitionRef.resourceId;
  const effectiveFrom = yield* DateTime.now;
  const grant = ({ resourceId, resourceType }: (typeof typed)['variantRef'], attributeDefinitionId?: string) =>
    ({
      decision: {
        effectiveFrom,
        revision: 1,
        state: 'GRANTED',
        target: {
          ...(attributeDefinitionId === undefined
            ? { field: 'VARIANT_IDENTITY' as const }
            : { attributeDefinitionId, field: 'VARIANT_AXIS_VALUE' as const }),
          memberVariantId: resourceId,
          resourceId,
          resourceType,
          scope: 'B2C_GUEST_DISCOVERY',
          tenantId,
        },
        use: attributeDefinitionId === undefined ? 'DISPLAY' : 'FACET',
      },
      evidenceRefs,
      expectedRevision: 0,
      kind: 'FIELD_GRANT',
    }) as const;
  const bindings = [];
  for (const unitSymbol of spec.bound) {
    const unit = units.get(unitSymbol);
    if (unit === undefined) {
      return yield* unexpected('Unit binding');
    }
    bindings.push({
      decision: { definitionRef: attributeDefinitionRef, expectedRevision: 0, unit, unitSymbol },
      kind: 'MEASUREMENT_UNIT_BINDING',
    } as const);
  }
  const changes = [
    grant(typed.variantRef),
    grant(second),
    grant(typed.variantRef, attributeId),
    grant(second, attributeId),
    ...bindings,
  ] as const;
  const authorityAction = 'govern-discovery-authority';
  const granted = yield* act(authorityAction, GovernDiscoveryAuthorityResultSchema, (...args) =>
    executeGovernDiscoveryAuthorityWithAuthorization({ changes, reason }, ...args),
  );
  if (
    granted.changes.length !== changes.length ||
    granted.changes.some(({ kind, revision }, index) => kind !== changes[index]?.kind || revision !== 1)
  ) {
    return yield* unexpected(authorityAction);
  }
  const unitIds = new Map([...units].map(([code, { unitRef }]) => [code, unitRef.resourceId]));
  const canonicalUnitId = unitIds.get(canonical);
  if (canonicalUnitId === undefined) {
    return yield* unexpected('canonical Unit');
  }
  return {
    amounts: spec.amounts.map(String),
    attributeId,
    canonicalUnitId,
    name: spec.product.czech,
    plainId,
    productId: productRef.resourceId,
    unitIds,
    variantIds: [typed.variantRef.resourceId, second.resourceId],
  };
});

/** Register the Tenant's own storefront, seed its Catalog and policy and request its Czech lane. */
const prepareShop = Effect.fnUntraced(function* prepareShop(host: Host, spec: ShopSpec) {
  const { compositionRevision, legalEntityId, ownerBaseUrl, signBuyer, tenantId } = host;
  const storefrontAppId = randomUUID();
  const [{ storefrontRegistrationId }, catalog] = yield* Effect.all(
    [
      registerStorefront(host, storefrontAppId),
      initializePopulation(host).pipe(Effect.flatMap(({ generation }) => seedCatalog(host, spec, generation))),
    ],
    { concurrency: 2 },
  );
  const { marketId } = yield* seedDiscoverySecondPolicy({
    compositionRevision,
    legalEntityId,
    ownerBaseUrl,
    productIds: [catalog.productId, catalog.plainId],
    signBuyer,
    storefrontAppId,
    storefrontRegistrationId,
    tenantId,
  });
  const slice = { languageTag: czech, marketId, storefrontAppId } as const;
  const request = yield* requestSlice(host, 'ENROLL', slice);
  return { catalog, enrollment: { ...slice, ...request, admin: host.admin, legalEntityId, tenantId }, host };
});

const openShop = Effect.fnUntraced(function* openShop({
  catalog,
  host,
}: Effect.Success<ReturnType<typeof prepareShop>>) {
  const guest = yield* mintDiscoveryGuestClient({
    d24BaseUrl: host.ownerBaseUrl('commerce-storefront-api'),
    shellBaseUrl: host.environment.ONTOS_SHELL_GATEWAY_BASE_URL,
    storefront: host.storefront,
  });
  return { ...catalog, guest, tenantId: host.tenantId };
});
type Shop = Effect.Success<ReturnType<typeof openShop>>;

interface Range {
  readonly max: string;
  readonly min: string;
  readonly unitId: string;
}
/** The one axis Product with the listed amounts, or none; buckets in the stored Unit, the range over every Product. */
const listing = (shop: Shop, amounts: readonly string[]) => {
  const key = { attributeId: shop.attributeId, kind: 'attribute' };
  const [min, max] = shop.amounts;
  const value = (amount: string) => ({ amount, kind: 'measurement', unitId: shop.canonicalUnitId });
  const buckets = amounts.map((amount) => ({ count: 1, value: value(amount) }));
  return {
    facets: {
      items: [
        ...(amounts.length === 0 ? [] : [{ key, kind: 'values', values: buckets }]),
        { key, kind: 'range', max, min, unitId: shop.canonicalUnitId },
      ],
      state: 'ready',
    },
    items:
      amounts.length === 0
        ? []
        : [{ link: discoveryUnavailableLink, matches: [], name: shop.name, productId: shop.productId }],
    sort: 'RELEVANCE',
    sorts: discoveryOfferedSorts,
    state: 'results',
    total: amounts.length === 0 ? 0 : 1,
  };
};
type Question = readonly [label: string, range: Range, expected: ReturnType<typeof listing> | null];

const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));
const ask = Effect.fnUntraced(function* ask(shop: Shop, withheld: readonly string[], question: Question) {
  const [label, range, expected] = question;
  const refused = expected === null;
  const fail = (why: string) => Effect.fail(failure(`${label}: ${why}`));
  const request = { facets: true, filters: { attributes: [{ attributeId: shop.attributeId, range }] }, locale: czech };
  const response = yield* HttpBody.json(request).pipe(
    Effect.flatMap((body) =>
      HttpClient.post(`${shop.guest.d24BaseUrl}/storefront/v1/product-searches`, {
        body,
        headers: {
          authorization: `Bearer ${Redacted.value(shop.guest.bearer)}`,
          'ontos-channel': 'B2C',
          'x-correlation-id': randomUUID(),
        },
      }),
    ),
    Effect.withTracerEnabled(false),
    Effect.mapError(() => failure(`${label}: transport failure`)),
  );
  const { headers, status } = response;
  const received = headers['x-correlation-id'];
  const expectedStatus = refused ? 503 : 200;
  if (status !== expectedStatus) {
    // A problem body names only the public code and correlation; it tells which refusal this was.
    const problem = yield* response.text.pipe(Effect.orElseSucceed(() => 'unreadable answer'));
    return yield* fail(`HTTP ${status}, expected ${expectedStatus}: ${problem}`);
  }
  if (
    headers['cache-control'] !== 'no-store' ||
    headers['content-type']?.split(';')[0] !== (refused ? 'application/problem+json' : 'application/json') ||
    !isCorrelation(received)
  ) {
    return yield* fail(`HTTP ${status} with unexpected headers`);
  }
  const text = yield* response.text.pipe(
    Effect.withTracerEnabled(false),
    Effect.mapError(() => failure(`${label}: unreadable answer`)),
  );
  const answer = Option.getOrUndefined(decode(text));
  if (refused ? !isDeepStrictEqual(answer, discoveryUnavailable(received)) : !matchesAxisListing(answer, expected)) {
    const wanted = refused ? discoveryUnavailable(received) : expected;
    return yield* fail(`unexpected answer: ${axisListingDifference(answer, wanted, [])}`);
  }
  const lowered = text.toLowerCase();
  if (withheld.some((id) => lowered.includes(id.toLowerCase()))) {
    return yield* fail('a Variant, the other Product, a converted Unit or the other Tenant shows in the answer');
  }
  return yield* Effect.void;
});

const unitOf = (shop: Shop, code: string) =>
  Effect.fromNullishOr(shop.unitIds.get(code)).pipe(Effect.mapError(() => failure(`missing Unit ${code}`)));
const range = (min: string, max: string, unitId: string): Range => ({ max, min, unitId });
/** Identities the shop's answers never carry: only its axis Product, attribute and stored Unit may appear. */
const withheldFrom = (shop: Shop, other: Shop) => [
  ...shop.variantIds,
  shop.plainId,
  ...[...shop.unitIds.values()].filter((id) => id !== shop.canonicalUnitId),
  other.tenantId,
  other.productId,
  other.plainId,
  other.attributeId,
  ...other.variantIds,
  ...other.unitIds.values(),
];

const runJourney = Effect.fnUntraced(function* runJourney(host: Host) {
  yield* Effect.logInfo('D26 scenario #1683 E1: converted-unit ranges and counts in two Tenants');
  const second = { ...host, ...(yield* host.second) };
  if (second.tenantId === host.tenantId || second.storefront.principalId === host.storefront.principalId) {
    return yield* Effect.fail(failure('the second Tenant needs its own authority and storefront'));
  }
  // Separate tenants can seed together. Only one projection worker may claim from this database at a time.
  const worker = yield* warmDiscoveryWorker(host.worker);
  const [firstShop, secondShop] = yield* Effect.all([prepareShop(host, tenantA), prepareShop(second, tenantB)], {
    concurrency: 2,
  });
  yield* runDiscoveryEnrollments({ ...worker, ...firstShop.enrollment }, secondShop.enrollment, host.wake);
  const [a, b] = yield* Effect.all([openShop(firstShop), openShop(secondShop)], { concurrency: 2 });
  const unknown = randomUUID();
  // Catalog's cm/mm fact: 800 mm is 80 cm and 1200 mm is 120 cm.
  // Each Tenant is first asked in its stored Unit: a refusal there means its lane does not serve the axis at all,
  // a refusal only in the converted Unit means the lane lacks Catalog's converted amounts.
  const cm = yield* unitOf(a, 'cm');
  const otherCm = yield* unitOf(b, 'cm');
  const questionsA: readonly [Question, ...Question[]] = [
    ['700..900 mm', range('700', '900', a.canonicalUnitId), listing(a, ['800'])],
    ['70..90 cm', range('70', '90', cm), listing(a, ['800'])],
    ['100..130 cm', range('100', '130', cm), listing(a, ['1200'])],
    ['70..130 cm, one Product for both Variants', range('70', '130', cm), listing(a, ['800', '1200'])],
    ['130..200 cm', range('130', '200', cm), listing(a, [])],
    ["70..90 in the other Tenant's cm", range('70', '90', otherCm), null],
    ['70..90 in a Unit nobody has', range('70', '90', unknown), null],
  ];
  // The merchant's palec is 2.54 cm: 127 cm is 50 palců and 254 cm is 100 palců.
  const palec = yield* unitOf(b, 'palec');
  const loket = yield* unitOf(b, 'loket');
  const questionsB: readonly [Question, ...Question[]] = [
    ['100..150 cm', range('100', '150', b.canonicalUnitId), listing(b, ['127'])],
    ['40..60 palců', range('40', '60', palec), listing(b, ['127'])],
    ['90..110 palců', range('90', '110', palec), listing(b, ['254'])],
    ['40..110 palců, one Product for both Variants', range('40', '110', palec), listing(b, ['127', '254'])],
    ['1..5 loktů, a Unit with no conversion', range('1', '5', loket), null],
    ["100..150 in the other Tenant's cm", range('100', '150', cm), null],
    ['100..150 in a Unit nobody has', range('100', '150', unknown), null],
  ];
  const withheldA = withheldFrom(a, b);
  const withheldB = withheldFrom(b, a);
  yield* Effect.all([ask(a, withheldA, questionsA[0]), ask(b, withheldB, questionsB[0])], { concurrency: 2 });
  yield* Effect.all(
    [
      Effect.forEach(questionsA.slice(1), (question) => ask(a, withheldA, question), { concurrency: 2, discard: true }),
      Effect.forEach(questionsB.slice(1), (question) => ask(b, withheldB, question), { concurrency: 2, discard: true }),
    ],
    { concurrency: 2 },
  );
  return yield* Effect.void;
});

export const runUnitsDiscovery = Effect.gen(function* runUnitsDiscovery() {
  const host = yield* startDiscoveryHost(yield* GuestDiscoveryRelease, { secondTenant: true });
  // Owners answer a refusal with a code; its reason is in their own log, printed here on any failure.
  return yield* runJourney(host).pipe(Effect.tapCause(() => host.logDiagnostics));
});
