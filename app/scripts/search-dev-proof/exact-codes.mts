import { Array as Arr, Equivalence, Clock, DateTime, Duration, Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import {
  StorefrontProductSearchResultsSchema,
  StorefrontSearchResultsSchema,
  StorefrontSearchSuggestionsSchema,
} from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { StorefrontSearchProduct } from '../../packages/commerce-storefront-api-contracts/src/search.ts';
import { ActivatePackageDefinitionPayloadSchema } from '../../verticals/catalog/shared/actions/activate-package-definition.ts';
import { AssignSkuPayloadSchema } from '../../verticals/catalog/shared/actions/assign-sku.ts';
import { ConfirmGtinPayloadSchema } from '../../verticals/catalog/shared/actions/confirm-gtin.ts';
import type { ConfirmGtinPayload } from '../../verticals/catalog/shared/actions/confirm-gtin.ts';
import { CreatePackageDefinitionPayloadSchema } from '../../verticals/catalog/shared/actions/create-package-definition.ts';
import { CreateProductUnitPayloadSchema } from '../../verticals/catalog/shared/actions/create-product-unit.ts';
import {
  DISCOVERY_FIELD_GRANT_CHANGE,
  GovernDiscoveryAuthorityPayloadSchema,
} from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { RenameSkuPayloadSchema } from '../../verticals/catalog/shared/actions/rename-sku.ts';
import { RetireGtinPayloadSchema } from '../../verticals/catalog/shared/actions/retire-gtin.ts';
import { RetirePackageDefinitionPayloadSchema } from '../../verticals/catalog/shared/actions/retire-package-definition.ts';
import { RetireProductUnitPayloadSchema } from '../../verticals/catalog/shared/actions/retire-product-unit.ts';
import { SetProductUnitTargetDivisibilityPayloadSchema } from '../../verticals/catalog/shared/actions/set-product-unit-target-divisibility.ts';
import { executeActivatePackageDefinitionWithAuthorization } from '../../verticals/catalog/src/api/activate-package-definition-action-client.ts';
import { executeAssignSkuWithAuthorization } from '../../verticals/catalog/src/api/assign-sku-action-client.ts';
import { executeConfirmGtinWithAuthorization } from '../../verticals/catalog/src/api/confirm-gtin-action-client.ts';
import { executeCreatePackageDefinitionWithAuthorization } from '../../verticals/catalog/src/api/create-package-definition-action-client.ts';
import { executeCreateProductUnitWithAuthorization } from '../../verticals/catalog/src/api/create-product-unit-action-client.ts';
import { executeGovernDiscoveryAuthorityWithAuthorization } from '../../verticals/catalog/src/api/govern-discovery-authority-action-client.ts';
import { executeRenameSkuWithAuthorization } from '../../verticals/catalog/src/api/rename-sku-action-client.ts';
import { executeRetireGtinWithAuthorization } from '../../verticals/catalog/src/api/retire-gtin-action-client.ts';
import { executeRetirePackageDefinitionWithAuthorization } from '../../verticals/catalog/src/api/retire-package-definition-action-client.ts';
import { executeRetireProductUnitWithAuthorization } from '../../verticals/catalog/src/api/retire-product-unit-action-client.ts';
import { executeSetProductUnitTargetDivisibilityWithAuthorization } from '../../verticals/catalog/src/api/set-product-unit-target-divisibility-action-client.ts';
import { stepFailed } from '../search-local/outcomes.mts';
import type { HarnessPhase } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import { gtin13, tokenSeed } from '../search-local/seed-data.mts';
import type { StaffSession } from '../search-local/session.mts';
import { leakedIn } from './disclosure.mts';
import { httpStatusField, problemOf } from './http.mts';
import type { Exchange, JsonBody } from './http.mts';
import { emptyCodeAnswer, equalCodeAnswers } from './leak.mts';
import { judgeAddress, judgePage, openPage } from './links.mts';
import type { LinkTarget } from './links.mts';
import type { GuestRead, GuestRoute } from './outcomes.mts';
import { check, record } from './report.mts';
import type { ProofFields } from './report.mts';
import { OWNER_ACTOR, STOREFRONT_LOCALE, idempotencyKey, ownerStep, reason } from './seed.mts';
import type { SeededProduct } from './seed.mts';

/*
 * Exact codes on DEV (#1620 A1, #1637 C2): the run Product's one Variant gets a SKU that is then renamed (the first
 * becomes a Historical SKU), a GTIN of its own, and two package levels of 6 and 12 pieces with a GTIN each, none of
 * them a selectable Package Option. Catalog grants the codes for B2C guest lookup. Once the storefront serves the
 * Product, a Guest asks each code on every route and must get exactly one hit of the run Product that keeps which
 * Catalog target matched and why:
 *
 * - the Variant GTIN: a current GTIN match with the run Variant as exact target (its link must keep that Variant);
 * - the Historical SKU: a historical SKU match only and no exact target, so no successor is ever preselected;
 * - package A's GTIN: a current GTIN match and no exact target, since a package level is no selectable choice;
 * - the current SKU, which is also package B's GTIN: one hit keeping both matches (SKU and GTIN of two different
 *   Catalog targets of one Product) and, the targets being different, no exact target.
 *
 * Everything seeded here is retired again when the proof's scope closes (the GTINs, the package levels and the unit);
 * the renamed SKU stays on the run Product, which the run keeps like every other record it creates.
 */

const PHASE = 'storefront';
/** The same phase as the owner-call harness types it. */
const HARNESS_PHASE: HarnessPhase = PHASE;
const CLEANUP = 'cleanup';
const CATALOG = 'catalog';
const CATALOG_MODULE = 'commerce.catalog';
const PACKAGE_TYPE = 'commerce.catalog.package-definition';
const VARIANT_TYPE = 'commerce.catalog.variant';
const POLL_INTERVAL = Duration.seconds(1);
/** Activation confirmed the initial Variant's combination at its revision 1, which made it revision 2. */
const ACTIVE_VARIANT_REVISION = 2;
/** GS1 prefix 20 is restricted to in-house circulation: these codes never name a real trade item. */
const RESTRICTED_GTIN_BODY = 200_000_000_000;

/** The run's codes, all derived from the run token: a run only ever asks for its own. */
export interface ExactCodes {
  /** The Variant's first SKU, renamed away: a Historical SKU of the run Variant. */
  readonly historicalSku: string;
  /** Package A's GTIN: a package level, no selectable Package Option. */
  readonly packageGtin: string;
  /** The Variant's current SKU, which is also package B's GTIN: one question, two Catalog targets of one Product. */
  readonly sharedCode: string;
  /** The Variant's own GTIN: the one code whose answer has an exact target. */
  readonly variantGtin: string;
}

export const exactCodesOf = (token: string): ExactCodes => {
  const body = RESTRICTED_GTIN_BODY + (tokenSeed(token) % 99_999_999) * 100;
  return {
    historicalSku: `${token.toUpperCase()}-OLD`,
    packageGtin: gtin13(body + 2),
    sharedCode: gtin13(body + 3),
    variantGtin: gtin13(body + 1),
  };
};

/** The one case whose answer has an exact target. */
const EXACT_VARIANT = 'exact-variant';
export const CodeCaseSchema = Schema.Literals([EXACT_VARIANT, 'historical', 'package', 'grouped']);
export type CodeCase = typeof CodeCaseSchema.Type;

export interface CodeQuestion {
  readonly kind: CodeCase;
  readonly label: string;
  readonly query: string;
  readonly want: string;
}

const ONE_HIT = 'exactly one hit of the run Product, no other Product claiming the code,';

export const codeQuestions = (codes: ExactCodes): readonly CodeQuestion[] => [
  {
    kind: EXACT_VARIANT,
    label: 'Variant GTIN',
    query: codes.variantGtin,
    want: `${ONE_HIT} ranked first with one current GTIN match and the run Variant as exact target`,
  },
  {
    kind: 'historical',
    label: 'Historical SKU',
    query: codes.historicalSku,
    want: `${ONE_HIT} with one historical SKU match and no exact target (no successor preselected)`,
  },
  {
    kind: 'package',
    label: 'package-level GTIN',
    query: codes.packageGtin,
    want: `${ONE_HIT} with one current GTIN match and no exact target (a package level is no selectable choice)`,
  },
  {
    kind: 'grouped',
    label: 'SKU that is also a package GTIN',
    query: codes.sharedCode,
    want: `${ONE_HIT} ranked first keeping both the current SKU and the current GTIN match, with no exact target`,
  },
];

const CURRENT_SKU = 'SKU:current';
const CURRENT_GTIN = 'GTIN:current';
/** The code matches a case must show, as `<code>:<current|historical>`, sorted. */
const EXPECTED_CODES = {
  [EXACT_VARIANT]: [CURRENT_GTIN],
  grouped: [CURRENT_GTIN, CURRENT_SKU],
  historical: ['SKU:historical'],
  package: [CURRENT_GTIN],
} as const satisfies Readonly<Record<CodeCase, readonly string[]>>;

/** Current exact codes form a protected tier: their Product leads the answer. */
const LEADS = new Set<CodeCase>([EXACT_VARIANT, 'grouped']);

const strict = { onExcessProperty: 'error' } as const;
const listingAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontProductSearchResultsSchema), strict);
const fullAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchResultsSchema), strict);
const suggestionsAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(StorefrontSearchSuggestionsSchema), strict);

/** The Products of a strict results answer of the route, in answer order; none for any other answer. */
const productsOf = (route: GuestRoute, body: string): Option.Option<readonly StorefrontSearchProduct[]> => {
  if (route === 'listing') {
    return listingAnswer(body).pipe(Option.map((page): readonly StorefrontSearchProduct[] => page.items));
  }
  if (route === 'full') {
    return fullAnswer(body).pipe(Option.map((page): readonly StorefrontSearchProduct[] => page.products.items));
  }
  return suggestionsAnswer(body).pipe(
    Option.map((page) => page.groups.flatMap((group) => (group.group === 'PRODUCTS' ? group.items : []))),
  );
};

const codeMatchesOf = (hit: StorefrontSearchProduct) =>
  hit.matches
    .flatMap((match) => (match.kind === 'code' ? [`${match.code}:${match.historical ? 'historical' : 'current'}`] : []))
    .toSorted();

const targetOf = (hit: StorefrontSearchProduct) => {
  const target = hit.exactTarget;
  if (target === undefined) {
    return 'none';
  }
  return target.kind === 'variant' ? `variant:${target.variantId}` : `package:${target.packageId}`;
};

/** What one answer means for a code: proven, not (yet) served as required, or wrong in a way waiting cannot change. */
export interface CodeReading {
  readonly fields: ProofFields;
  readonly hit?: StorefrontSearchProduct;
  readonly outcome: 'fail' | 'pass' | 'wait';
}

export interface CodeTarget {
  readonly productId: string;
  readonly variantId: string;
}

/**
 * Judges one Guest answer to a code question. A lost answer, a 5xx and an answer that does not (yet) show the run
 * Product as the case requires are worth asking again; a refusal, a malformed answer, a Product answered twice or
 * another Product claiming the run's code are not.
 */
export const judgeCodeAnswer = (
  route: GuestRoute,
  answer: Exchange,
  target: CodeTarget,
  kind: CodeCase,
): CodeReading => {
  if (answer.status === null || answer.status >= 500) {
    return { fields: { problem: problemOf(answer) }, outcome: 'wait' };
  }
  if (answer.status !== 200) {
    return { fields: { problem: problemOf(answer) }, outcome: 'fail' };
  }
  const answered = productsOf(route, answer.body);
  if (Option.isNone(answered)) {
    return { fields: { problem: `invalid ${route} answer` }, outcome: 'fail' };
  }
  const products = answered.value;
  const ids = products.map(({ productId }) => productId);
  if (new Set(ids).size !== ids.length) {
    return { fields: { hits: ids.length, problem: 'a Product answered more than once' }, outcome: 'fail' };
  }
  const claimants = products.filter(
    ({ matches, productId }) => productId !== target.productId && matches.some((match) => match.kind === 'code'),
  );
  if (claimants.length > 0) {
    return {
      fields: { claimants: claimants.length, hits: ids.length, problem: 'another Product claims the run code' },
      outcome: 'fail',
    };
  }
  const position = ids.indexOf(target.productId);
  const hit = products[position];
  if (hit === undefined) {
    return { fields: { hits: ids.length, runProduct: false }, outcome: 'wait' };
  }
  const codes = codeMatchesOf(hit);
  const exactTarget = targetOf(hit);
  const expectedTarget = kind === EXACT_VARIANT ? `variant:${target.variantId}` : 'none';
  const passes =
    codes.join(',') === EXPECTED_CODES[kind].join(',') &&
    exactTarget === expectedTarget &&
    (!LEADS.has(kind) || position === 0);
  return {
    fields: { codeMatches: codes.join(',') || 'none', exactTarget, hits: ids.length, position },
    hit,
    outcome: passes ? 'pass' : 'wait',
  };
};

const questionOf = (route: GuestRoute, query: string): JsonBody =>
  route === 'suggestions' ? { locale: STOREFRONT_LOCALE, query } : { limit: 24, locale: STOREFRONT_LOCALE, query };

interface Asked {
  readonly answer: Exchange;
  readonly attempts: number;
  readonly reading: CodeReading;
}

/** Asks one question until its reading settles or the bound passes, one second apart; zero asks exactly once. */
const askUntilSettled = (
  read: GuestRead,
  route: GuestRoute,
  query: string,
  timeout: Duration.Duration,
  judge: (answer: Exchange) => CodeReading,
) =>
  Effect.gen(function* askCode() {
    const started = yield* Clock.currentTimeMillis;
    let attempts = 0;
    for (;;) {
      attempts += 1;
      const answer = yield* read(route, questionOf(route, query));
      const reading = judge(answer);
      const waited = (yield* Clock.currentTimeMillis) - started;
      if (reading.outcome !== 'wait' || waited + Duration.toMillis(POLL_INTERVAL) > Duration.toMillis(timeout)) {
        return { answer, attempts, reading } satisfies Asked;
      }
      yield* Effect.sleep(POLL_INTERVAL);
    }
  });

const ROUTE_LABEL = { full: 'full search', listing: 'listing', suggestions: 'suggestions' } as const;

const recordAsked = (route: GuestRoute, question: CodeQuestion, asked: Asked) =>
  record(
    check(
      PHASE,
      `${ROUTE_LABEL[route]} ${question.label} "${question.query}"`,
      asked.reading.outcome === 'pass' ? 'PASS' : 'FAIL',
      {
        expected: question.want,
        fields: { ...asked.reading.fields, attempts: asked.attempts },
        ...httpStatusField(asked.answer.status),
      },
    ),
  );

/**
 * Asks each run code as a Guest: the listing until it serves the code as required (to the freshness bound), then full
 * search and suggestions once. Answers the exact-Variant hits it saw, whose links the link checks follow.
 */
export const runExactCodeChecks = (
  read: GuestRead,
  target: CodeTarget,
  codes: ExactCodes,
  timeout: Duration.Duration,
) =>
  Effect.gen(function* exactCodes() {
    const links: LinkTarget[] = [];
    for (const question of codeQuestions(codes)) {
      const judge = (route: GuestRoute) => (answer: Exchange) => judgeCodeAnswer(route, answer, target, question.kind);
      const listed = yield* askUntilSettled(read, 'listing', question.query, timeout, judge('listing'));
      yield* recordAsked('listing', question, listed);
      for (const route of ['full', 'suggestions'] as const) {
        if (listed.reading.outcome !== 'pass') {
          yield* record(
            check(PHASE, `${ROUTE_LABEL[route]} ${question.label} "${question.query}"`, 'BLOCKED', {
              expected: 'the listing serving the run code as required first',
            }),
          );
          continue;
        }
        const asked = yield* askUntilSettled(read, route, question.query, Duration.zero, judge(route));
        yield* recordAsked(route, question, asked);
        const { hit } = asked.reading;
        if (asked.reading.outcome === 'pass' && hit?.exactTarget !== undefined) {
          links.push({
            id: hit.productId,
            kind: 'variant',
            link: hit.link,
            name: hit.name,
            source: ROUTE_LABEL[route],
            variantId: hit.exactTarget.variantId,
          });
        }
      }
    }
    return links;
  });

export interface ExactCodeSeedInput {
  readonly product: SeededProduct;
  /** The Product's revision once Catalog activated it. */
  readonly productRevision: number;
  readonly runId: string;
  readonly session: StaffSession;
  readonly token: string;
}

/** What the seed created and the cleanup retires, in creation order. */
interface Created {
  readonly gtins: { readonly code: string; readonly target: ConfirmGtinPayload['target'] }[];
  readonly packages: { readonly label: string; readonly selection: PackageSelection }[];
  unit?: { readonly label: string; readonly revision: number; readonly unit: UnitRef };
}

type UnitRef = (typeof CreateProductUnitPayloadSchema.Type)['unitRef'];
type PackageSelection = (typeof ActivatePackageDefinitionPayloadSchema.Type)['expectedCurrent'];

const catalogCall = (input: Pick<ExactCodeSeedInput, 'runId' | 'session'>, step: string) => ({
  audience: CATALOG,
  idempotencyKey: idempotencyKey(input, `exact codes: ${step}`),
  phase: HARNESS_PHASE,
  session: input.session,
  step: `exact codes: ${step}`,
});

const isoNow = Clock.currentTimeMillis.pipe(Effect.map((millis) => DateTime.formatIso(DateTime.makeUnsafe(millis))));
const newId = SecureRandom.SecureRandom.use((random) => random.uuidV4());
const evidenceOf = (input: Pick<ExactCodeSeedInput, 'runId'>) => `${OWNER_ACTOR}:${input.runId}`;

/** Guest lookup, match and display of one code field, and the identity of the Variant or package role it names. */
const grantCodeLookup = (
  input: ExactCodeSeedInput,
  step: string,
  resource: { readonly resourceId: string; readonly resourceType: typeof PACKAGE_TYPE | typeof VARIANT_TYPE },
  fields: readonly ('GTIN' | 'SKU')[],
) =>
  Effect.gen(function* grant() {
    const effectiveFrom = yield* isoNow;
    const identity = resource.resourceType === PACKAGE_TYPE ? 'PACKAGE_ROLE' : 'VARIANT_IDENTITY';
    const uses = [
      ...fields.flatMap((field) => (['LOOKUP', 'MATCH', 'DISPLAY'] as const).map((use) => [field, use] as const)),
      [identity, 'DISPLAY'] as const,
    ];
    const granted = yield* governedAction({
      ...catalogCall(input, step),
      candidate: {
        changes: uses.map(([field, use]) => ({
          decision: {
            effectiveFrom,
            revision: 1,
            state: 'GRANTED',
            target: {
              field,
              memberVariantId: input.product.variantId,
              resourceId: resource.resourceId,
              resourceType: resource.resourceType,
              scope: 'B2C_GUEST_DISCOVERY',
              tenantId: input.session.tenantId,
            },
            use,
          },
          evidenceRefs: [evidenceOf(input)],
          expectedRevision: 0,
          kind: DISCOVERY_FIELD_GRANT_CHANGE,
        })),
        reason: reason(input),
      },
      execute: executeGovernDiscoveryAuthorityWithAuthorization,
      schema: GovernDiscoveryAuthorityPayloadSchema,
    });
    if (granted.changes.length !== uses.length || granted.changes.some(({ revision }) => revision !== 1)) {
      return yield* stepFailed(PHASE, step, `${String(uses.length)} grants at revision 1`, 'mismatched receipt');
    }
    return granted.changes.length;
  });

const confirmGtin = (input: ExactCodeSeedInput, step: string, code: string, target: ConfirmGtinPayload['target']) =>
  Effect.gen(function* confirm() {
    return yield* governedAction({
      ...catalogCall(input, step),
      candidate: {
        attributionEvidenceRef: evidenceOf(input),
        code,
        effectiveAt: yield* isoNow,
        expectedRevision: 0,
        reason: reason(input),
        target,
      },
      execute: executeConfirmGtinWithAuthorization,
      schema: ConfirmGtinPayloadSchema,
    });
  });

/** A Catalog unit of one piece and its use on the run Variant: what a package level counts. */
const seedUnit = (input: ExactCodeSeedInput, created: Created) =>
  Effect.gen(function* unit() {
    const unitRef = {
      moduleId: CATALOG_MODULE,
      resourceId: yield* newId,
      resourceType: 'commerce.catalog.product-unit',
      tenantId: input.session.tenantId,
    } as const;
    const label = `Kus ${input.token}`;
    const made = yield* governedAction({
      ...catalogCall(input, 'product unit'),
      candidate: {
        code: `DEV-PROOF-${input.token.toUpperCase()}`,
        evidenceRefs: [evidenceOf(input)],
        label,
        reason: reason(input),
        rule: { rounding: 'UP', step: '1' },
        unitRef,
      },
      execute: executeCreateProductUnitWithAuthorization,
      schema: CreateProductUnitPayloadSchema,
    });
    created.unit = { label, revision: made.ruleRevision.revision, unit: made.unit };
    const productRef = {
      moduleId: CATALOG_MODULE,
      resourceId: input.product.productId,
      resourceType: 'commerce.catalog.product',
      tenantId: input.session.tenantId,
    };
    const variantRef = { ...productRef, resourceId: input.product.variantId, resourceType: VARIANT_TYPE };
    yield* governedAction({
      ...catalogCall(input, 'unit on the run Variant'),
      candidate: {
        divisible: false,
        evidenceRefs: [evidenceOf(input)],
        expectedSources: {
          product: { resourceRef: productRef, revision: input.productRevision },
          variant: { resourceRef: variantRef, revision: ACTIVE_VARIANT_REVISION },
        },
        reason: reason(input),
        target: {
          targetId: input.product.variantId,
          targetType: VARIANT_TYPE,
          tenantId: input.session.tenantId,
          unit: made.unit,
        },
      },
      execute: executeSetProductUnitTargetDivisibilityWithAuthorization,
      schema: SetProductUnitTargetDivisibilityPayloadSchema,
    });
    return { form: { productRef, variantRef }, unit: made.unit };
  });

/** One active package level of the run Variant with its own GTIN, granted for guest lookup. */
const seedPackage = (
  input: ExactCodeSeedInput,
  created: Created,
  basis: Effect.Success<ReturnType<typeof seedUnit>>,
  label: string,
  amount: string,
  gtin: string,
) =>
  Effect.gen(function* packageLevel() {
    const definitionRef = {
      moduleId: CATALOG_MODULE,
      resourceId: yield* newId,
      resourceType: PACKAGE_TYPE,
      tenantId: input.session.tenantId,
    } as const;
    const draft = yield* governedAction({
      ...catalogCall(input, `package ${label}`),
      candidate: {
        content: { amount, effectiveAt: yield* isoNow, form: basis.form, unitRef: basis.unit },
        definitionRef,
        evidenceRefs: [evidenceOf(input)],
        reason: reason(input),
      },
      execute: executeCreatePackageDefinitionWithAuthorization,
      schema: CreatePackageDefinitionPayloadSchema,
    });
    const active = yield* governedAction({
      ...catalogCall(input, `package ${label} activation`),
      candidate: { evidenceRefs: [evidenceOf(input)], expectedCurrent: draft.contentRevision, reason: reason(input) },
      execute: executeActivatePackageDefinitionWithAuthorization,
      schema: ActivatePackageDefinitionPayloadSchema,
    });
    created.packages.push({ label, selection: active.contentRevision });
    const target = {
      kind: 'PACKAGE_LEVEL',
      packageDefinitionId: active.definitionRef.resourceId,
      tenantId: input.session.tenantId,
    } as const;
    yield* confirmGtin(input, `package ${label} GTIN`, gtin, target);
    created.gtins.push({ code: gtin, target });
    yield* grantCodeLookup(
      input,
      `package ${label} GTIN lookup`,
      { resourceId: active.definitionRef.resourceId, resourceType: PACKAGE_TYPE },
      ['GTIN'],
    );
    return active.definitionRef.resourceId;
  });

/** The run Variant's SKU, renamed once (the first becomes historical), and its own GTIN, granted for guest lookup. */
const seedVariantCodes = (input: ExactCodeSeedInput, created: Created, codes: ExactCodes) =>
  Effect.gen(function* variantCodes() {
    const target = { kind: 'VARIANT', tenantId: input.session.tenantId, variantId: input.product.variantId } as const;
    const evidenceRefs = [evidenceOf(input)];
    const assigned = yield* governedAction({
      ...catalogCall(input, 'first SKU'),
      candidate: { code: codes.historicalSku, evidenceRefs, expectedRevision: 0, reason: reason(input), target },
      execute: executeAssignSkuWithAuthorization,
      schema: AssignSkuPayloadSchema,
    });
    yield* governedAction({
      ...catalogCall(input, 'SKU rename'),
      candidate: {
        code: codes.sharedCode,
        evidenceRefs,
        expectedRevision: assigned.revision,
        oldCode: codes.historicalSku,
        reason: reason(input),
        target,
      },
      execute: executeRenameSkuWithAuthorization,
      schema: RenameSkuPayloadSchema,
    });
    yield* confirmGtin(input, 'Variant GTIN', codes.variantGtin, target);
    created.gtins.push({ code: codes.variantGtin, target });
    return yield* grantCodeLookup(
      input,
      'Variant code lookup',
      { resourceId: input.product.variantId, resourceType: VARIANT_TYPE },
      ['SKU', 'GTIN'],
    );
  });

/** Retires what the seed created, newest first; each retirement is a cleanup check of its own. */
const retireSeeded = (input: ExactCodeSeedInput, created: Created) =>
  Effect.gen(function* retire() {
    for (const { code, target } of created.gtins.toReversed()) {
      yield* ownerStep(
        CLEANUP,
        `exact codes: retire GTIN ${code}`,
        Effect.gen(function* retireGtin() {
          return yield* governedAction({
            ...catalogCall(input, `retire GTIN ${code}`),
            candidate: {
              attributionEvidenceRef: `${evidenceOf(input)}:retired`,
              code,
              effectiveAt: yield* isoNow,
              expectedRevision: 1,
              previousTarget: target,
              reason: reason(input),
              supersededEvidenceRef: evidenceOf(input),
            },
            execute: executeRetireGtinWithAuthorization,
            schema: RetireGtinPayloadSchema,
          });
        }),
        ({ revision }) => ({ code, revision }),
      );
    }
    for (const { label, selection } of created.packages.toReversed()) {
      yield* ownerStep(
        CLEANUP,
        `exact codes: retire package ${label}`,
        governedAction({
          ...catalogCall(input, `retire package ${label}`),
          candidate: { evidenceRefs: [evidenceOf(input)], expectedCurrent: selection, reason: reason(input) },
          execute: executeRetirePackageDefinitionWithAuthorization,
          schema: RetirePackageDefinitionPayloadSchema,
        }),
        ({ contentRevision }) => ({
          packageDefinitionId: selection.resourceRef.resourceId,
          revision: contentRevision.revision,
        }),
      );
    }
    if (created.unit !== undefined) {
      const { label, revision, unit } = created.unit;
      yield* ownerStep(
        CLEANUP,
        `exact codes: retire unit "${label}"`,
        governedAction({
          ...catalogCall(input, 'retire unit'),
          candidate: { evidenceRefs: [evidenceOf(input)], expectedCurrent: { revision, unit }, reason: reason(input) },
          execute: executeRetireProductUnitWithAuthorization,
          schema: RetireProductUnitPayloadSchema,
        }),
        () => ({ unitId: unit.resourceId }),
      );
    }
  });

/**
 * Seeds the run's codes on the ACTIVE run Product before Assortment publishes it, so the first served lane already
 * carries them. Retirement is registered first, so whatever was created is retired when the proof's scope closes,
 * after every other check and also on a failure or interruption. None when Catalog refused a step (its FAIL is recorded).
 */
export const seedExactCodes = (input: ExactCodeSeedInput) =>
  Effect.gen(function* seedCodes() {
    const codes = exactCodesOf(input.token);
    const created: Created = { gtins: [], packages: [] };
    yield* Effect.addFinalizer(() => retireSeeded(input, created));
    const basis = yield* ownerStep(
      PHASE,
      `catalog gives the run Variant a unit of one piece "Kus ${input.token}"`,
      seedUnit(input, created),
      ({ unit }) => ({ unitId: unit.resourceId }),
    );
    if (Option.isNone(basis)) {
      return Option.none<ExactCodes>();
    }
    for (const [label, amount, gtin] of [
      ['A', '6', codes.packageGtin],
      ['B', '12', codes.sharedCode],
    ] as const) {
      const level = yield* ownerStep(
        PHASE,
        `catalog adds package level ${label} (${amount} pieces) with GTIN ${gtin}`,
        seedPackage(input, created, basis.value, label, amount, gtin),
        (packageDefinitionId) => ({ packageDefinitionId }),
      );
      if (Option.isNone(level)) {
        return Option.none<ExactCodes>();
      }
    }
    const variant = yield* ownerStep(
      PHASE,
      `catalog renames the run Variant's SKU ${codes.historicalSku} → ${codes.sharedCode} and confirms GTIN ${codes.variantGtin}`,
      seedVariantCodes(input, created, codes),
      (grants) => ({ grants, variantId: input.product.variantId }),
    );
    return Option.isSome(variant) ? Option.some(codes) : Option.none<ExactCodes>();
  });

const byProduct = Equivalence.mapInput(Equivalence.String, (item: StorefrontSearchProduct) => item.productId);

export const matchesExactCode = (
  route: GuestRoute,
  answer: Exchange,
  product: { readonly productId: string; readonly variantId: string },
  kind: 'SKU' | 'GTIN',
): boolean => {
  const items = answer.status === 200 ? Option.getOrUndefined(productsOf(route, answer.body)) : undefined;
  if (items === undefined || Arr.dedupeWith(items, byProduct).length !== items.length) {
    return false;
  }
  const [first] = items;
  const current = first?.matches.filter((match) => match.kind === 'code' && !match.historical);
  return (
    first?.productId === product.productId &&
    first.exactTarget?.kind === 'variant' &&
    first.exactTarget.variantId === product.variantId &&
    current?.length === 1 &&
    current[0]?.kind === 'code' &&
    current[0].code === kind
  );
};
const skuOnlyReading = (route: GuestRoute, answer: Exchange, target: CodeTarget): CodeReading => {
  const products = productsOf(route, answer.body);
  if (answer.status === null || answer.status >= 500) {
    return { fields: { problem: problemOf(answer) }, outcome: 'wait' };
  }
  if (answer.status !== 200 || Option.isNone(products) || leakedIn(answer, [target.variantId]).length > 0) {
    return { fields: { problem: 'refusal, malformed answer or disclosed identity' }, outcome: 'fail' };
  }
  const [hit] = products.value;
  const passes =
    products.value.length === 1 &&
    hit?.productId === target.productId &&
    hit.exactTarget === undefined &&
    hit.matches.length === 1 &&
    codeMatchesOf(hit).join(',') === CURRENT_SKU;
  return { fields: { hits: products.value.length }, outcome: passes ? 'pass' : 'wait' };
};

export const probeSkuOnly = (
  read: GuestRead,
  sku: string,
  target: CodeTarget | undefined,
  timeout: Duration.Duration,
) =>
  Effect.gen(function* skuOnly() {
    const visible = new Set<GuestRoute>();
    for (const route of ['listing', 'full', 'suggestions'] as const) {
      const step = `${route} current SKU without Variant display`;
      if (target === undefined) {
        yield* record(
          check(PHASE, step, 'BLOCKED', { expected: 'published SKU-only Product without VARIANT_IDENTITY DISPLAY' }),
        );
        continue;
      }
      const asked = yield* askUntilSettled(read, route, sku, timeout, (answer) =>
        skuOnlyReading(route, answer, target),
      );
      const passes = asked.reading.outcome === 'pass';
      if (passes) {
        visible.add(route);
      }
      yield* record(
        check(PHASE, step, passes ? 'PASS' : 'FAIL', {
          expected: 'one Product, current SKU only, no exact target or Variant identity',
          fields: asked.reading.fields,
          ...httpStatusField(asked.answer.status),
        }),
      );
    }
    return visible;
  });

export const runCodeSpelling = (read: GuestRead, target: CodeTarget, codes: ExactCodes) =>
  Effect.gen(function* spelling() {
    const near = gtin13(Number(codes.variantGtin.slice(0, -1)) + 3);
    for (const route of ['listing', 'full', 'suggestions'] as const) {
      const ask = (text: string) => read(route, questionOf(route, text));
      const gtin = yield* ask(codes.variantGtin);
      const historical = yield* ask(codes.historicalSku);
      const positive = (answer: Exchange, kind: CodeCase) =>
        judgeCodeAnswer(route, answer, target, kind).outcome === 'pass' &&
        productsOf(route, answer.body).pipe(Option.exists((items) => items.length === 1));
      for (const probe of [
        { control: positive(gtin, EXACT_VARIANT), label: 'near GTIN', query: near },
        {
          control: positive(historical, 'historical'),
          label: 'SKU missing hyphen',
          query: codes.historicalSku.replace('-', ''),
        },
        {
          control: positive(historical, 'historical'),
          label: 'SKU with an added leading zero',
          query: `0${codes.historicalSku}`,
        },
        {
          control: positive(historical, 'historical'),
          label: 'trimmed case-folded SKU',
          query: `  ${codes.historicalSku.toLowerCase()}  `,
        },
      ]) {
        const step = `${route} ${probe.label}`;
        if (!probe.control) {
          yield* record(
            check(PHASE, step, 'BLOCKED', { expected: 'the exact spelling finding only its Product on this route' }),
          );
          continue;
        }
        const answer = yield* ask(probe.query);
        const normalized = probe.query.startsWith(' ');
        const passes = normalized ? equalCodeAnswers(answer, historical) : emptyCodeAnswer(route, answer);
        yield* record(
          check(PHASE, step, passes ? 'PASS' : 'FAIL', {
            expected: normalized ? 'same answer as exact Historical SKU' : 'complete zero results',
            ...httpStatusField(answer.status),
          }),
        );
      }
    }
  });

/**
 * The split Product of the axis stage (`units.mts`): its initial Variant blue-M and the added red-L, whose own SKU the
 * sibling checks have Catalog assign and grant for guest lookup (`prepare`), and whose retirement they ask for
 * (`retireSecond`); both are recorded checks of the axis stage, whose cleanup revokes the grants.
 */
export interface SiblingFixture<R> extends CodeTarget {
  /** The run word with a colour no Variant has: it must narrow the run word to nothing. */
  readonly controlWords: string;
  /** The run word with the colours of both Variants (blue of one, red of the other): a cross-sibling mix. */
  readonly crossWords: string;
  readonly firstVariantId: string;
  readonly prepare: Effect.Effect<boolean, never, R>;
  readonly retireSecond: Effect.Effect<boolean, never, R>;
  readonly sku: string;
}
const axisStep = 'sibling axis words group once without a Variant hint';
const currentStep = 'second Variant SKU opens its current exact link';
const storedStep = 'stored link selects no Variant after retirement';
const retiredStep = 'retired SKU no longer offers an exact target';

/** The sibling checks BLOCKED, naming what is missing. */
export const blockSiblingChecks = (expected: string, steps = [axisStep, currentStep, storedStep, retiredStep]) =>
  Effect.forEach(steps, (step) => record(check(PHASE, step, 'BLOCKED', { expected })), { discard: true });

/** The one run Product, once, without an exact target: no Variant carries both words. */
const groupedOnce = (fixture: CodeTarget) => (answer: Exchange) => {
  const page = listingAnswer(answer.body);
  const passes =
    answer.status === 200 &&
    Option.isSome(page) &&
    page.value.items.length === 1 &&
    page.value.items[0]?.productId === fixture.productId &&
    page.value.items[0]?.exactTarget === undefined &&
    page.value.total === 1;
  return { fields: {}, outcome: passes ? 'pass' : 'wait' } satisfies CodeReading;
};

/** The cross-sibling words, then the control that shows the words narrow the run word at all. */
const siblingWords = <R,>(read: GuestRead, fixture: SiblingFixture<R>, timeout: Duration.Duration) =>
  Effect.gen(function* words() {
    const grouped = yield* askUntilSettled(read, 'listing', fixture.crossWords, timeout, groupedOnce(fixture));
    if (grouped.reading.outcome !== 'pass') {
      yield* record(check(PHASE, axisStep, 'FAIL', { expected: 'one run Product and no exact target' }));
      return;
    }
    const control = yield* read('listing', questionOf('listing', fixture.controlWords));
    const narrowed = Option.exists(listingAnswer(control.body), (page) => page.items.length === 0 && page.total === 0);
    yield* record(
      narrowed
        ? check(PHASE, axisStep, 'PASS', { expected: 'one run Product and no exact target' })
        : check(PHASE, axisStep, 'BLOCKED', {
            expected: 'axis words that narrow the run word: a colour no Variant has still found the Product',
            ...httpStatusField(control.status),
          }),
    );
  });

const siblingLink = <R,>(read: GuestRead, fixture: SiblingFixture<R>, timeout: Duration.Duration) =>
  Effect.gen(function* link() {
    yield* siblingWords(read, fixture, timeout);
    const exact = yield* askUntilSettled(read, 'full', fixture.sku, timeout, (answer) => {
      const items = productsOf('full', answer.body);
      const hit = Option.isSome(items) && items.value.length === 1 ? items.value[0] : undefined;
      if (
        answer.status === 200 &&
        hit?.productId === fixture.productId &&
        hit.exactTarget?.kind === 'variant' &&
        hit.exactTarget.variantId === fixture.variantId &&
        codeMatchesOf(hit).join(',') === CURRENT_SKU
      ) {
        return { fields: {}, hit, outcome: 'pass' };
      }
      return { fields: {}, outcome: 'wait' };
    });
    const { hit } = exact.reading;
    if (hit === undefined) {
      yield* record(check(PHASE, currentStep, 'FAIL', { expected: 'current second Variant SKU hit' }));
      return null;
    }
    const target: LinkTarget = {
      id: fixture.productId,
      kind: 'variant',
      link: hit.link,
      name: hit.name,
      source: 'full',
      variantId: fixture.variantId,
    };
    const address = judgeAddress(target);
    const verdict =
      address.url === undefined ? address.verdict : judgePage(target, yield* openPage(address.url)).verdict;
    yield* record(
      check(PHASE, currentStep, verdict, { expected: 'available exact link with the second Variant current' }),
    );
    return verdict === 'PASS' && address.url !== undefined ? { target, url: address.url } : null;
  });

/**
 * On the axis stage's split Product: Catalog gives red-L its own SKU; a cross-sibling mix of axis words finds the
 * Product once and preselects no Variant; the SKU opens red-L's exact link; Catalog retires red-L; the stored link then
 * opens the Product with no Variant current, and the SKU no longer offers an exact target or the retired identity.
 */
export const runSiblingChecks = <R,>(read: GuestRead, fixture: SiblingFixture<R>, timeout: Duration.Duration) =>
  Effect.gen(function* siblings() {
    if (!(yield* fixture.prepare)) {
      yield* blockSiblingChecks('the second axis Variant with its own SKU granted for guest lookup');
      return;
    }
    const link = yield* siblingLink(read, fixture, timeout);
    const retired = yield* fixture.retireSecond;
    if (link === null || !retired) {
      yield* blockSiblingChecks('working exact Variant link and verified retirement', [storedStep, retiredStep]);
      return;
    }
    const page = yield* openPage(link.url);
    const judgement = judgePage({ ...link.target, kind: 'product', variantId: fixture.firstVariantId }, page);
    yield* record(
      check(PHASE, storedStep, judgement.verdict, {
        expected: 'same Product page with no Variant marked current',
        fields: judgement.fields,
      }),
    );
    const after = yield* askUntilSettled(read, 'full', fixture.sku, timeout, (answer) => {
      const items = productsOf('full', answer.body);
      const passes =
        answer.status === 200 &&
        Option.isSome(items) &&
        items.value.every((hit) => hit.exactTarget === undefined) &&
        leakedIn(answer, [fixture.variantId]).length === 0;
      return { fields: {}, outcome: passes ? 'pass' : 'wait' };
    });
    yield* record(
      check(PHASE, retiredStep, after.reading.outcome === 'pass' ? 'PASS' : 'FAIL', {
        expected: 'no exact choice or retired identity',
      }),
    );
  });
