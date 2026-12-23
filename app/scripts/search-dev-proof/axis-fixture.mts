import { createHash } from 'node:crypto';

import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import { Effect, Option, Redacted, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { BlockedOutcomeSchema, blocked, describeFailure, ownerRefused, stepFailed } from '../search-local/outcomes.mts';
import type { HarnessStepError } from '../search-local/outcomes.mts';
import type { GovernedAction } from '../search-local/owner-call.mts';
import { decodePayload, ownerCallContext } from '../search-local/session.mts';
import type { StaffSession } from '../search-local/session.mts';
import { check, record } from './report.mts';
import { refusalFields } from './seed.mts';
import { CreateAttributeDefinitionPayloadSchema } from '../../verticals/catalog/shared/actions/create-attribute-definition.ts';
import { CreateConfigurationUnitPayloadSchema } from '../../verticals/catalog/shared/actions/create-configuration-unit.ts';
import { CreateProductTypePayloadSchema } from '../../verticals/catalog/shared/actions/create-product-type.ts';
import {
  DISCOVERY_UNIT_BINDING_CHANGE,
  GovernDiscoveryAuthorityPayloadSchema,
} from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { CreateAttributeDefinitionActionAlreadyCommittedProblemSchema } from '../../verticals/catalog/shared/apis/create-attribute-definition-action.ts';
import { CreateConfigurationUnitActionAlreadyCommittedProblemSchema } from '../../verticals/catalog/shared/apis/create-configuration-unit-action.ts';
import { CreateProductTypeActionAlreadyCommittedProblemSchema } from '../../verticals/catalog/shared/apis/create-product-type-action.ts';
import { GovernDiscoveryAuthorityActionAlreadyCommittedProblemSchema } from '../../verticals/catalog/shared/apis/govern-discovery-authority-action.ts';
import { executeAttributeDefinitionDetailWithAuthorization } from '../../verticals/catalog/src/api/attribute-definition-detail-client.ts';
import { executeCreateAttributeDefinitionWithAuthorization } from '../../verticals/catalog/src/api/create-attribute-definition-action-client.ts';
import { executeCreateAttributeDefinitionRecoveryWithAuthorization } from '../../verticals/catalog/src/api/create-attribute-definition-recovery-client.ts';
import { executeCreateConfigurationUnitWithAuthorization } from '../../verticals/catalog/src/api/create-configuration-unit-action-client.ts';
import { executeCreateConfigurationUnitRecoveryWithAuthorization } from '../../verticals/catalog/src/api/create-configuration-unit-recovery-client.ts';
import { executeCreateProductTypeWithAuthorization } from '../../verticals/catalog/src/api/create-product-type-action-client.ts';
import { executeCreateProductTypeRecoveryWithAuthorization } from '../../verticals/catalog/src/api/create-product-type-recovery-client.ts';
import { executeGovernDiscoveryAuthorityWithAuthorization } from '../../verticals/catalog/src/api/govern-discovery-authority-action-client.ts';
import { executeGovernDiscoveryAuthorityRecoveryWithAuthorization } from '../../verticals/catalog/src/api/govern-discovery-authority-recovery-client.ts';
import { executeProductTypeDetailWithAuthorization } from '../../verticals/catalog/src/api/product-type-detail-client.ts';

/*
 * The proof's fixed Variant Axis fixture (#1683, #1685, #1767, #1768). Catalog has no Action that retires an attribute
 * definition or a Product Type, and two runs binding their own Units to one shared definition would overwrite each
 * other's binding, so these are created once for demo-owner and reused by every run, never one set per run:
 *
 * - five attribute definitions: "Search proof colour" and "Search proof size" (Variant level, text), "Search proof
 *   finish" and "Search proof pattern" (Product level, text), "Search proof distance" (Variant level, measured in cm);
 * - three Product Types: "Search proof colour and size", "Search proof finish and pattern", "Search proof distance";
 * - two Units coded `search-proof-cm` and `search-proof-mm`, bound for discovery to the distance definition as the
 *   symbols `cm` and `mm`.
 *
 * Catalog has no staff read that lists attribute definitions, Product Types or Units by name. Each item is found
 * through its own governed create Action instead: one fixed idempotency key (`search-dev-proof:fixture:v1:…`) and one
 * fixed payload, so every run sends the very request the first run committed. Core answers it with the committed
 * result while it keeps the reply (seven days); afterwards it answers `action_already_committed` naming the
 * invocation, and Catalog's governed recovery read of that Action returns the committed result. Two runs starting
 * together meet on one invocation and get one result. A definition or Product Type found is then read by its id
 * (Catalog's staff detail reads) and must still carry its fixture name. Idempotency belongs to the acting principal,
 * so the Units, whose ids do not, come first: another account is refused there and creates no second set. The
 * payloads are frozen under `v1`; a changed one needs a new key.
 */

const PHASE = 'storefront';
const CATALOG = 'catalog';
const CATALOG_MODULE = 'commerce.catalog';
const FIXTURE_KEY = 'search-dev-proof:fixture:v1';
const FIXTURE_REASON = 'Search DEV proof fixture, created once and reused by every run';
const FIXTURE_EVIDENCE = ['search-dev-proof:fixture:v1'];
/** Fixed, so a later run sends the very request the first one committed. */
const FIXTURE_EFFECTIVE_FROM = '2026-12-20T00:00:00.000Z';
const LENGTH = 'length';

/** The exact names the fixture leaves on DEV. */
export const FIXTURE_NAMES = {
  colour: 'Search proof colour',
  colourAndSize: 'Search proof colour and size',
  distance: 'Search proof distance',
  finish: 'Search proof finish',
  finishAndPattern: 'Search proof finish and pattern',
  pattern: 'Search proof pattern',
  size: 'Search proof size',
  unitCm: 'search-proof-cm',
  unitMm: 'search-proof-mm',
} as const;

const isProposal = Schema.is(ActionProposalAcceptedSchema);
const isBlocked = Schema.is(BlockedOutcomeSchema);
interface Ref<Type extends string> {
  readonly moduleId: typeof CATALOG_MODULE;
  readonly resourceId: string;
  readonly resourceType: Type;
  readonly tenantId: string;
}
export type DefinitionRef = Ref<'commerce.catalog.attribute-definition'>;
export type ProductTypeRef = Ref<'commerce.catalog.product-type'>;
export type UnitRef = Ref<'commerce.catalog.unit'>;

/** A Catalog Unit at the revision the run relies on. */
export interface FixtureUnit {
  readonly revision: number;
  readonly unitRef: UnitRef;
}
export interface FixtureDefinition {
  readonly attributeDefinitionRef: DefinitionRef;
  readonly revision: number;
}

/** Everything the runs share: found, or created by the first run. */
export interface AxisFixture {
  readonly definitions: {
    readonly colour: FixtureDefinition;
    readonly distance: FixtureDefinition;
    readonly finish: FixtureDefinition;
    readonly pattern: FixtureDefinition;
    readonly size: FixtureDefinition;
  };
  readonly productTypes: {
    readonly colourAndSize: ProductTypeRef;
    readonly distance: ProductTypeRef;
    readonly finishAndPattern: ProductTypeRef;
  };
  readonly units: { readonly cm: FixtureUnit; readonly mm: FixtureUnit };
}

/** A stable lowercase UUID for one fixture Unit of one Tenant: its create request must be the same every run. */
export const fixtureUuid = (tenantId: string, name: string) => {
  const hex = createHash('sha256').update(`${FIXTURE_KEY}:${tenantId}:${name}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const refOf = <Type extends string>(session: StaffSession, resourceType: Type, resourceId: string): Ref<Type> => ({
  moduleId: CATALOG_MODULE,
  resourceId,
  resourceType,
  tenantId: session.tenantId,
});

interface CallOptions {
  readonly baseUrl: string;
  readonly compositionRevision: string;
}

type Recover<Result, Failure, Requirements> = (
  payload: { readonly invocationId: string },
  header: string,
  requestCorrelation: string,
  options: CallOptions,
) => Effect.Effect<Result, Failure, Requirements>;

interface FixtureCall<Payload, DecodingServices, Settled, Failure, Requirements, RecoverFailure, RecoverRequirements> {
  readonly candidate: object;
  /** The invocation Core names when it answers `action_already_committed` for this Action. */
  readonly committed: (failure: Failure) => Option.Option<string>;
  readonly execute: GovernedAction<Payload, Settled | typeof ActionProposalAcceptedSchema.Type, Failure, Requirements>;
  readonly recover: Recover<Settled, RecoverFailure, RecoverRequirements>;
  readonly schema: Schema.Decoder<Payload, DecodingServices>;
  readonly session: StaffSession;
  /** The check name; it is also the last part of the fixed idempotency key. */
  readonly step: string;
}

/** The invocation of Core's `action_already_committed` problem of one Action, read through its own schema. */
const committedBy =
  <Problem extends { readonly invocationId: string }>(problem: Schema.Codec<Problem, unknown>) =>
  <Failure,>(failure: Failure) =>
    Option.map(Schema.decodeUnknownOption(Schema.toType(problem))(failure), ({ invocationId }) => invocationId);

const correlationId = SecureRandom.SecureRandom.use((random) => random.uuidV4());

/**
 * One fixture item through its create Action under the fixed key: the committed result, from the Action's reply or,
 * once Core no longer keeps it, from Catalog's recovery read of the invocation Core names.
 */
const fixtureAction = <Payload, DecodingServices, Settled, Failure, Requirements, RecoverFailure, RecoverRequirements>(
  call: FixtureCall<Payload, DecodingServices, Settled, Failure, Requirements, RecoverFailure, RecoverRequirements>,
) =>
  Effect.gen(function* fixtureItem() {
    const key = `${FIXTURE_KEY}:${call.step}`;
    const payload = yield* decodePayload(PHASE, call.step, CATALOG, call.schema, call.candidate);
    const context = yield* ownerCallContext(call.session, PHASE, call.step, CATALOG);
    const options = { baseUrl: context.baseUrl, compositionRevision: context.compositionRevision };
    const answered = yield* Effect.result(
      call.execute(payload, Redacted.value(context.credential), key, { ...options, idempotencyKey: key }),
    );
    if (Result.isSuccess(answered)) {
      if (isProposal(answered.success)) {
        return yield* ownerRefused(PHASE, call.step, CATALOG, 'parked as a proposal awaiting approval');
      }
      return answered.success;
    }
    const invocation = call.committed(answered.failure);
    if (Option.isNone(invocation)) {
      return yield* ownerRefused(PHASE, call.step, CATALOG, describeFailure(answered.failure));
    }
    const recoveryStep = `${call.step} recovery`;
    const recovery = yield* ownerCallContext(call.session, PHASE, recoveryStep, CATALOG);
    return yield* call
      .recover({ invocationId: invocation.value }, Redacted.value(recovery.credential), yield* correlationId, {
        baseUrl: recovery.baseUrl,
        compositionRevision: recovery.compositionRevision,
      })
      .pipe(Effect.mapError((error) => ownerRefused(PHASE, recoveryStep, CATALOG, describeFailure(error))));
  });

/**
 * Catalog's staff detail of a definition or Product Type found by id: it must still carry the fixture name. A renamed
 * one blocks the stage, naming its id and the name to give back; the fixed key never creates a second one.
 */
const confirmName = <Failure, Requirements>(
  session: StaffSession,
  step: string,
  name: string,
  resourceId: string,
  detail: (
    header: string,
    correlation: string,
    options: CallOptions,
  ) => Effect.Effect<{ readonly record: { readonly name: string; readonly revision: number } }, Failure, Requirements>,
) =>
  Effect.gen(function* confirm() {
    const detailStep = `${step} detail`;
    const context = yield* ownerCallContext(session, PHASE, detailStep, CATALOG);
    const { record: found } = yield* detail(Redacted.value(context.credential), yield* correlationId, {
      baseUrl: context.baseUrl,
      compositionRevision: context.compositionRevision,
    }).pipe(Effect.mapError((error) => ownerRefused(PHASE, detailStep, CATALOG, describeFailure(error))));
    if (found.name !== name) {
      return yield* blocked(
        PHASE,
        detailStep,
        `Catalog record ${resourceId} named "${name}" again, as the fixture made it`,
      );
    }
    return found.revision;
  });

const definitionStep = (name: string) => `axis fixture: definition "${name}"`;
const definition = (session: StaffSession, name: string, level: 'PRODUCT' | 'VARIANT', measured = false) =>
  Effect.gen(function* fixtureDefinition() {
    const step = definitionStep(name);
    const common = {
      label: name,
      levels: [level],
      meaning: `${name}: a ${level === 'PRODUCT' ? 'Product' : 'Variant'} attribute only the Search DEV proof uses`,
      multiplicity: 'SINGLE',
      reason: FIXTURE_REASON,
      specialStates: [],
    };
    const { attributeDefinitionRef } = yield* fixtureAction({
      candidate: measured
        ? {
            ...common,
            measurement: { canonicalUnit: 'cm', decimalPlaces: 0, quantity: LENGTH },
            valueKind: 'MEASUREMENT',
          }
        : { ...common, valueKind: 'TEXT' },
      committed: committedBy(CreateAttributeDefinitionActionAlreadyCommittedProblemSchema),
      execute: executeCreateAttributeDefinitionWithAuthorization,
      recover: executeCreateAttributeDefinitionRecoveryWithAuthorization,
      schema: CreateAttributeDefinitionPayloadSchema,
      session,
      step,
    });
    const revision = yield* confirmName(
      session,
      step,
      name,
      attributeDefinitionRef.resourceId,
      (header, correlation, options) =>
        executeAttributeDefinitionDetailWithAuthorization({ attributeDefinitionRef }, header, correlation, options),
    );
    return {
      attributeDefinitionRef: refOf(
        session,
        'commerce.catalog.attribute-definition',
        attributeDefinitionRef.resourceId,
      ),
      revision,
    } satisfies FixtureDefinition;
  });

const productTypeStep = (name: string) => `axis fixture: Product Type "${name}"`;
const productType = (session: StaffSession, name: string, level: 'PRODUCT' | 'VARIANT', rules: FixtureDefinition[]) =>
  Effect.gen(function* fixtureType() {
    const step = productTypeStep(name);
    const { productTypeRef } = yield* fixtureAction({
      candidate: {
        name,
        reason: FIXTURE_REASON,
        rules: rules.map(({ attributeDefinitionRef }) => ({
          attributeDefinitionRef,
          level,
          required: level === 'VARIANT',
        })),
      },
      committed: committedBy(CreateProductTypeActionAlreadyCommittedProblemSchema),
      execute: executeCreateProductTypeWithAuthorization,
      recover: executeCreateProductTypeRecoveryWithAuthorization,
      schema: CreateProductTypePayloadSchema,
      session,
      step,
    });
    yield* confirmName(session, step, name, productTypeRef.resourceId, (header, correlation, options) =>
      executeProductTypeDetailWithAuthorization({ productTypeRef }, header, correlation, options),
    );
    return refOf(session, 'commerce.catalog.product-type', productTypeRef.resourceId);
  });

const unitStep = (code: string) => `axis fixture: Unit ${code}`;
const unit = (session: StaffSession, code: string, meaning: string) =>
  Effect.gen(function* fixtureUnit() {
    const step = unitStep(code);
    const unitRef = refOf(session, 'commerce.catalog.unit', fixtureUuid(session.tenantId, code));
    const created = yield* fixtureAction({
      candidate: {
        code,
        dimension: LENGTH,
        effectiveFrom: FIXTURE_EFFECTIVE_FROM,
        evidenceRefs: FIXTURE_EVIDENCE,
        meaning,
        reason: FIXTURE_REASON,
        unitRef,
      },
      committed: committedBy(CreateConfigurationUnitActionAlreadyCommittedProblemSchema),
      execute: executeCreateConfigurationUnitWithAuthorization,
      recover: executeCreateConfigurationUnitRecoveryWithAuthorization,
      schema: CreateConfigurationUnitPayloadSchema,
      session,
      step,
    });
    if (created.unit.resourceId !== unitRef.resourceId) {
      return yield* stepFailed(PHASE, step, 'the fixture Unit id', 'another Unit');
    }
    return { revision: created.revision, unitRef } satisfies FixtureUnit;
  });

const bindingStep = 'axis fixture: cm and mm bound to the distance definition';
const binding = (distance: FixtureDefinition, unitSymbol: string, bound: FixtureUnit) => ({
  decision: { definitionRef: distance.attributeDefinitionRef, expectedRevision: 0, unit: bound, unitSymbol },
  kind: DISCOVERY_UNIT_BINDING_CHANGE,
});
/** `cm` and `mm` of the distance definition bound to the fixture Units: the symbols Search reads them by. */
const bindUnits = (session: StaffSession, distance: FixtureDefinition, cm: FixtureUnit, mm: FixtureUnit) =>
  Effect.gen(function* bind() {
    const bound = yield* fixtureAction({
      candidate: { changes: [binding(distance, 'cm', cm), binding(distance, 'mm', mm)], reason: FIXTURE_REASON },
      committed: committedBy(GovernDiscoveryAuthorityActionAlreadyCommittedProblemSchema),
      execute: executeGovernDiscoveryAuthorityWithAuthorization,
      recover: executeGovernDiscoveryAuthorityRecoveryWithAuthorization,
      schema: GovernDiscoveryAuthorityPayloadSchema,
      session,
      step: bindingStep,
    });
    if (
      bound.changes.length !== 2 ||
      bound.changes.some((change) => change.kind !== DISCOVERY_UNIT_BINDING_CHANGE || change.revision !== 1)
    ) {
      return yield* stepFailed(PHASE, bindingStep, 'two Unit bindings at revision 1', 'another receipt');
    }
    return bound.changes.length;
  });

/** One recorded check per fixture item: found or created, the owner's refusal, or what blocks the item. */
const item = <A, R>(step: string, effect: Effect.Effect<A, HarnessStepError, R>, fieldsOf: (value: A) => object) =>
  Effect.matchEffect(effect, {
    onFailure: (error) =>
      record(
        isBlocked(error.outcome)
          ? check(PHASE, step, 'BLOCKED', { expected: error.outcome.blockedBy })
          : check(PHASE, step, 'FAIL', {
              expected: 'the fixed fixture item, found or created once',
              fields: refusalFields(error),
            }),
      ).pipe(Effect.as(Option.none<A>())),
    onSuccess: (value) =>
      record(check(PHASE, step, 'PASS', { fields: { ...fieldsOf(value) } })).pipe(Effect.as(Option.some(value))),
  });

const definitionFields = (found: FixtureDefinition) => ({
  resourceId: found.attributeDefinitionRef.resourceId,
  revision: found.revision,
});
const typeFields = (found: ProductTypeRef) => ({ resourceId: found.resourceId });
const unitFields = (found: FixtureUnit) => ({ resourceId: found.unitRef.resourceId, revision: found.revision });

const askDefinition = (session: StaffSession, name: string, level: 'PRODUCT' | 'VARIANT', measured = false) =>
  item(definitionStep(name), definition(session, name, level, measured), definitionFields);
const definitions = (session: StaffSession) =>
  Effect.gen(function* fixtureDefinitions() {
    const colour = yield* askDefinition(session, FIXTURE_NAMES.colour, 'VARIANT');
    const size = yield* askDefinition(session, FIXTURE_NAMES.size, 'VARIANT');
    const finish = yield* askDefinition(session, FIXTURE_NAMES.finish, 'PRODUCT');
    const pattern = yield* askDefinition(session, FIXTURE_NAMES.pattern, 'PRODUCT');
    const distance = yield* askDefinition(session, FIXTURE_NAMES.distance, 'VARIANT', true);
    return Option.all({ colour, distance, finish, pattern, size });
  });

/**
 * Finds (or, on the first run, creates) the whole fixture; none unless every item is there. The two Units come first:
 * their ids do not depend on the account, so an account other than the one that created the fixture is refused there
 * (the Unit identity already exists) before it could create a definition or a Product Type of a second set.
 */
export const ensureAxisFixture = (session: StaffSession) =>
  Effect.gen(function* fixture() {
    const cm = yield* item(
      unitStep(FIXTURE_NAMES.unitCm),
      unit(session, FIXTURE_NAMES.unitCm, 'Centimetr'),
      unitFields,
    );
    if (Option.isNone(cm)) {
      return Option.none<AxisFixture>();
    }
    const mm = yield* item(unitStep(FIXTURE_NAMES.unitMm), unit(session, FIXTURE_NAMES.unitMm, 'Milimetr'), unitFields);
    if (Option.isNone(mm)) {
      return Option.none<AxisFixture>();
    }
    const found = yield* definitions(session);
    if (Option.isNone(found)) {
      return Option.none<AxisFixture>();
    }
    const { colour, distance, finish, pattern, size } = found.value;
    const type = (name: string, level: 'PRODUCT' | 'VARIANT', rules: FixtureDefinition[]) =>
      item(productTypeStep(name), productType(session, name, level, rules), typeFields);
    const colourAndSize = yield* type(FIXTURE_NAMES.colourAndSize, 'VARIANT', [colour, size]);
    const finishAndPattern = yield* type(FIXTURE_NAMES.finishAndPattern, 'PRODUCT', [finish, pattern]);
    const distanceType = yield* type(FIXTURE_NAMES.distance, 'VARIANT', [distance]);
    const rest = Option.all({ cm, colourAndSize, distanceType, finishAndPattern, mm });
    if (Option.isNone(rest)) {
      return Option.none<AxisFixture>();
    }
    const bound = yield* item(bindingStep, bindUnits(session, distance, rest.value.cm, rest.value.mm), (count) => ({
      bindings: count,
    }));
    if (Option.isNone(bound)) {
      return Option.none<AxisFixture>();
    }
    return Option.some<AxisFixture>({
      definitions: found.value,
      productTypes: {
        colourAndSize: rest.value.colourAndSize,
        distance: rest.value.distanceType,
        finishAndPattern: rest.value.finishAndPattern,
      },
      units: { cm: rest.value.cm, mm: rest.value.mm },
    });
  });
