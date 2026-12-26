import { createHash, randomUUID } from 'node:crypto';

import { DateTime, Effect, Option, Redacted, Ref } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { describeFailure, ownerRefused, stepFailed } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import { recordMarker } from '../search-local/seed-data.mts';
import { ownerCallContext } from '../search-local/session.mts';
import type { AxisFixture, FixtureDefinition, FixtureUnit, ProductTypeRef } from './axis-fixture.mts';
import { createRunProduct, retireRunProduct } from './catalog-run.mts';
import type { FilterRun, RunProduct } from './catalog-run.mts';
import type { ProofPhase } from './report.mts';
import type { StorefrontClient } from './config.mts';
import { idempotencyKey, ownerStep, reason } from './seed.mts';
import { publishOnStorefront, tenantRef, withOwnerApiKey } from './storefront.mts';
import { executeOpenSelectionImpactBasisWithAuthorization } from '../../verticals/commerce-cart/src/api/open-selection-impact-basis-client.ts';
import { ConfirmVariantCombinationPayloadSchema } from '../../verticals/catalog/shared/actions/confirm-variant-combination.ts';
import { CreateConfigurationUnitPayloadSchema } from '../../verticals/catalog/shared/actions/create-configuration-unit.ts';
import { CreateVariantPayloadSchema } from '../../verticals/catalog/shared/actions/create-variant.ts';
import {
  DISCOVERY_FIELD_GRANT_CHANGE,
  GovernDiscoveryAuthorityPayloadSchema,
} from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { GovernProductAttributeApplicabilityPayloadSchema } from '../../verticals/catalog/shared/actions/govern-product-attribute-applicability.ts';
import { GovernVariantAllowedValuesPayloadSchema } from '../../verticals/catalog/shared/actions/govern-variant-allowed-values.ts';
import { GovernVariantAxesPayloadSchema } from '../../verticals/catalog/shared/actions/govern-variant-axes.ts';
import { RetireConfigurationUnitPayloadSchema } from '../../verticals/catalog/shared/actions/retire-configuration-unit.ts';
import { RetireVariantPayloadSchema } from '../../verticals/catalog/shared/actions/retire-variant.ts';
import { ReviseConfigurationUnitPayloadSchema } from '../../verticals/catalog/shared/actions/revise-configuration-unit.ts';
import { SetProductAttributeValuesPayloadSchema } from '../../verticals/catalog/shared/actions/set-product-attribute-values.ts';
import { SetProductTypePayloadSchema } from '../../verticals/catalog/shared/actions/set-product-type.ts';
import { SetVariantAttributeOverridePayloadSchema } from '../../verticals/catalog/shared/actions/set-variant-attribute-override.ts';
import { UpdateProductPayloadSchema } from '../../verticals/catalog/shared/actions/update-product.ts';
import { AssignSkuPayloadSchema } from '../../verticals/catalog/shared/actions/assign-sku.ts';
import { executeAssignSkuWithAuthorization } from '../../verticals/catalog/src/api/assign-sku-action-client.ts';
import { executeConfirmVariantCombinationWithAuthorization } from '../../verticals/catalog/src/api/confirm-variant-combination-action-client.ts';
import { executeCreateConfigurationUnitWithAuthorization } from '../../verticals/catalog/src/api/create-configuration-unit-action-client.ts';
import { executeCreateVariantWithAuthorization } from '../../verticals/catalog/src/api/create-variant-action-client.ts';
import { executeGovernDiscoveryAuthorityWithAuthorization } from '../../verticals/catalog/src/api/govern-discovery-authority-action-client.ts';
import { executeGovernProductAttributeApplicabilityWithAuthorization } from '../../verticals/catalog/src/api/govern-product-attribute-applicability-action-client.ts';
import { executeGovernVariantAllowedValuesWithAuthorization } from '../../verticals/catalog/src/api/govern-variant-allowed-values-action-client.ts';
import { executeGovernVariantAxesWithAuthorization } from '../../verticals/catalog/src/api/govern-variant-axes-action-client.ts';
import { executeRetireConfigurationUnitWithAuthorization } from '../../verticals/catalog/src/api/retire-configuration-unit-action-client.ts';
import { executeRetireVariantWithAuthorization } from '../../verticals/catalog/src/api/retire-variant-action-client.ts';
import { executeReviseConfigurationUnitWithAuthorization } from '../../verticals/catalog/src/api/revise-configuration-unit-action-client.ts';
import { executeSetProductAttributeValuesWithAuthorization } from '../../verticals/catalog/src/api/set-product-attribute-values-action-client.ts';
import { executeSetProductTypeWithAuthorization } from '../../verticals/catalog/src/api/set-product-type-action-client.ts';
import { executeSetVariantAttributeOverrideWithAuthorization } from '../../verticals/catalog/src/api/set-variant-attribute-override-action-client.ts';
import { executeUpdateProductWithAuthorization } from '../../verticals/catalog/src/api/update-product-action-client.ts';
import { executeVariantDetailWithAuthorization } from '../../verticals/catalog/src/api/variant-detail-client.ts';

/*
 * What one run seeds on the fixed fixture (`axis-fixture.mts`) and removes again (#1683, #1685, #1767, #1768). As
 * demo-owner, through governed Actions with run-stable idempotency keys:
 *
 * - six Products named by run words, each typed with a fixture Product Type against Cart's current open-selection
 *   impact basis (Cart's staff read), with their Variant Axis values, guest grants and one Assortment ALLOW rule:
 *   the split Product (Variants blue-M and red-L), the trio red-M, red-L and blue-M, an axisless Product with a
 *   `finish` (guest FACET) and a `pattern` (guest DISPLAY only), and a ruler of 127 and 254 cm;
 * - two merchant Units: `palec-<token>` worth 2.54 cm (revised to 1.27 cm by the unit checks) and `loket-<token>`
 *   without any conversion.
 *
 * The ledger holds everything else the run created. The cleanup always runs, also after a failure or an interruption,
 * and records one check per removal: every guest field grant revoked, the extra Variants and the Products retired, the
 * merchant Units retired. The Assortment rules and bindings are not the ledger's: the proof scope ends and retires them
 * with every other publication of the run, at its end (`storefront.mts`, `trackRemoval`).
 */

const PHASE = 'storefront';
const CLEANUP = 'cleanup';
const CATALOG = 'catalog';
const CART = 'commerce-cart';
const moduleId = 'commerce.catalog' as const;
const variantType = 'commerce.catalog.variant' as const;
const productType = 'commerce.catalog.product';
const lengthDimension = 'length';
const BATCH = 50;
const OTHER_RECEIPT = 'another receipt';
const sha256Hex = (material: string) => createHash('sha256').update(material).digest('hex');
/**
 * The digest of an empty open-selection population, one page without entries: Catalog assigns a Product Type only under
 * it.
 */
const EMPTY_POPULATION = sha256Hex(sha256Hex('[]'));

export const CART_SELECTIONS_NEED =
  'No open Cart selection in the Demo Tenant: Catalog assigns no Product Type while any Cart holds a selection';
export const CART_BASIS_READ_NEED =
  "Cart's staff read of the open-selection impact basis (`commerce.cart.open-selection-impact-basis.read`) granted " +
  "to demo-owner's role, so the proof can type its Products";

const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));

/** A merchant Unit of this run at its current revision. */
export interface RunUnit {
  readonly revision: Ref.Ref<number>;
  readonly unitRef: FixtureUnit['unitRef'];
}
/** One granted guest field use, as Catalog committed it at revision 1. */
interface GrantHead {
  readonly grantId: string;
  readonly target: object;
  readonly use: string;
}
/** A Variant the run added to one of its Products. */
export interface RunVariant {
  readonly productId: string;
  readonly retired: Ref.Ref<boolean>;
  readonly variantId: string;
}
/** Everything the run created, for the cleanup. */
export interface Ledger {
  readonly grants: Ref.Ref<readonly GrantHead[]>;
  readonly products: Ref.Ref<readonly { readonly product: RunProduct; readonly revision: Ref.Ref<number> }[]>;
  readonly units: Ref.Ref<readonly RunUnit[]>;
  readonly variants: Ref.Ref<readonly RunVariant[]>;
}
export interface AxisRun {
  readonly client: StorefrontClient;
  readonly fixture: AxisFixture;
  readonly ledger: Ledger;
  readonly run: FilterRun;
  readonly token: string;
}

export const newLedger = Effect.gen(function* ledger() {
  return {
    grants: yield* Ref.make<readonly GrantHead[]>([]),
    products: yield* Ref.make<readonly { readonly product: RunProduct; readonly revision: Ref.Ref<number> }[]>([]),
    units: yield* Ref.make<readonly RunUnit[]>([]),
    variants: yield* Ref.make<readonly RunVariant[]>([]),
  } satisfies Ledger;
});

const catalog = (run: FilterRun) => {
  const call = (action: string, key: string) =>
    ({
      audience: CATALOG,
      idempotencyKey: idempotencyKey(run, `axis ${action} ${key}`),
      phase: PHASE,
      session: run.session,
      step: `axis: ${action} ${key}`.slice(0, 200),
    }) as const;
  return {
    assignSku: <Candidate extends { readonly reason: string }>(key: string, candidate: Candidate) =>
      governedAction({
        ...call('assign-sku', key),
        candidate,
        execute: executeAssignSkuWithAuthorization,
        schema: AssignSkuPayloadSchema,
      }),
    confirmVariantCombination: <Candidate extends { readonly reason: string }>(key: string, candidate: Candidate) =>
      governedAction({
        ...call('confirm-variant-combination', key),
        candidate,
        execute: executeConfirmVariantCombinationWithAuthorization,
        schema: ConfirmVariantCombinationPayloadSchema,
      }),
    createConfigurationUnit: <Candidate extends { readonly reason: string }>(key: string, candidate: Candidate) =>
      governedAction({
        ...call('create-configuration-unit', key),
        candidate,
        execute: executeCreateConfigurationUnitWithAuthorization,
        schema: CreateConfigurationUnitPayloadSchema,
      }),
    createVariant: <Candidate extends { readonly reason: string }>(key: string, candidate: Candidate) =>
      governedAction({
        ...call('create-variant', key),
        candidate,
        execute: executeCreateVariantWithAuthorization,
        schema: CreateVariantPayloadSchema,
      }),
    governDiscoveryAuthority: <Candidate extends { readonly reason: string }>(key: string, candidate: Candidate) =>
      governedAction({
        ...call('govern-discovery-authority', key),
        candidate,
        execute: executeGovernDiscoveryAuthorityWithAuthorization,
        schema: GovernDiscoveryAuthorityPayloadSchema,
      }),
    governProductAttributeApplicability: <Candidate extends { readonly reason: string }>(
      key: string,
      candidate: Candidate,
    ) =>
      governedAction({
        ...call('govern-product-attribute-applicability', key),
        candidate,
        execute: executeGovernProductAttributeApplicabilityWithAuthorization,
        schema: GovernProductAttributeApplicabilityPayloadSchema,
      }),
    governVariantAllowedValues: <Candidate extends { readonly reason: string }>(key: string, candidate: Candidate) =>
      governedAction({
        ...call('govern-variant-allowed-values', key),
        candidate,
        execute: executeGovernVariantAllowedValuesWithAuthorization,
        schema: GovernVariantAllowedValuesPayloadSchema,
      }),
    governVariantAxes: <Candidate extends { readonly reason: string }>(key: string, candidate: Candidate) =>
      governedAction({
        ...call('govern-variant-axes', key),
        candidate,
        execute: executeGovernVariantAxesWithAuthorization,
        schema: GovernVariantAxesPayloadSchema,
      }),
    retireConfigurationUnit: <Candidate extends { readonly reason: string }>(key: string, candidate: Candidate) =>
      governedAction({
        ...call('retire-configuration-unit', key),
        candidate,
        execute: executeRetireConfigurationUnitWithAuthorization,
        schema: RetireConfigurationUnitPayloadSchema,
      }),
    retireVariant: <Candidate extends { readonly reason: string }>(key: string, candidate: Candidate) =>
      governedAction({
        ...call('retire-variant', key),
        candidate,
        execute: executeRetireVariantWithAuthorization,
        schema: RetireVariantPayloadSchema,
      }),
    reviseConfigurationUnit: <Candidate extends { readonly reason: string }>(key: string, candidate: Candidate) =>
      governedAction({
        ...call('revise-configuration-unit', key),
        candidate,
        execute: executeReviseConfigurationUnitWithAuthorization,
        schema: ReviseConfigurationUnitPayloadSchema,
      }),
    setProductAttributeValues: <Candidate extends { readonly reason: string }>(key: string, candidate: Candidate) =>
      governedAction({
        ...call('set-product-attribute-values', key),
        candidate,
        execute: executeSetProductAttributeValuesWithAuthorization,
        schema: SetProductAttributeValuesPayloadSchema,
      }),
    setProductType: <Candidate extends { readonly reason: string }>(key: string, candidate: Candidate) =>
      governedAction({
        ...call('set-product-type', key),
        candidate,
        execute: executeSetProductTypeWithAuthorization,
        schema: SetProductTypePayloadSchema,
      }),
    setVariantAttributeOverride: <Candidate extends { readonly reason: string }>(key: string, candidate: Candidate) =>
      governedAction({
        ...call('set-variant-attribute-override', key),
        candidate,
        execute: executeSetVariantAttributeOverrideWithAuthorization,
        schema: SetVariantAttributeOverridePayloadSchema,
      }),
    updateProduct: <Candidate extends { readonly reason: string }>(key: string, candidate: Candidate) =>
      governedAction({
        ...call('update-product', key),
        candidate,
        execute: executeUpdateProductWithAuthorization,
        schema: UpdateProductPayloadSchema,
      }),
  };
};
const evidence = ({ run }: Pick<AxisRun, 'run'>) => ({ evidenceRefs: [`fixture:${run.runId}`], reason: reason(run) });
const variantRefOf = (run: FilterRun, variantId: string) =>
  ({ moduleId, resourceId: variantId, resourceType: variantType, tenantId: run.session.tenantId }) as const;

/**
 * Cart's open-selection impact basis of the Demo Tenant, read by demo-owner through Cart's staff read: the token
 * Catalog compares when it assigns a Product Type. None when Cart answers no basis of this Tenant or holds open
 * selections, which no Product Type assignment survives.
 */
export const readImpactBasis = (run: FilterRun, step: string) =>
  Effect.gen(function* basis() {
    const context = yield* ownerCallContext(run.session, PHASE, step, CART);
    const correlation = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
    const answered = yield* executeOpenSelectionImpactBasisWithAuthorization(
      { tenantId: run.session.tenantId },
      Redacted.value(context.credential),
      correlation,
      { baseUrl: context.baseUrl, compositionRevision: context.compositionRevision },
    ).pipe(Effect.mapError((error) => ownerRefused(PHASE, step, CART, describeFailure(error))));
    if (answered.tenantId !== run.session.tenantId) {
      return yield* stepFailed(PHASE, step, "the Demo Tenant's basis", "another Tenant's basis");
    }
    return answered.revisionToken;
  });

/** Whether the basis attests an empty population: the only one under which Catalog types a Product. */
export const emptyPopulation = (token: string) => token.endsWith(`:${EMPTY_POPULATION}`);

const createUnit = (state: AxisRun, symbol: string, base?: FixtureUnit) =>
  Effect.gen(function* create() {
    const input = {
      ...evidence(state),
      code: `${symbol}-${state.token}`,
      dimension: lengthDimension,
      effectiveFrom: yield* now,
      meaning: `${symbol} ${state.token}`,
      unitRef: tenantRef(state.run.session, moduleId, 'commerce.catalog.unit', randomUUID()),
    };
    const created = yield* catalog(state.run).createConfigurationUnit(
      symbol,
      base === undefined ? input : { ...input, base: { ...base, denominator: '1', numerator: '2.54' } },
    );
    const unit = { revision: yield* Ref.make(created.revision), unitRef: created.unit } satisfies RunUnit;
    yield* Ref.update(state.ledger.units, (all) => [...all, unit]);
    return unit;
  });

/** The merchant's own Unit, revised from 2.54 cm to 1.27 cm: the Unit change the range checks follow. */
export const reviseMerchant = (state: AxisRun, merchant: RunUnit) =>
  Effect.gen(function* revise() {
    const changed = yield* catalog(state.run).reviseConfigurationUnit('merchant', {
      ...evidence(state),
      base: { ...state.fixture.units.cm, denominator: '1', numerator: '1.27' },
      dimension: lengthDimension,
      effectiveFrom: yield* now,
      expectedRevision: yield* Ref.get(merchant.revision),
      meaning: `revised ${state.token}`,
      unitRef: merchant.unitRef,
    });
    yield* Ref.set(merchant.revision, changed.revision);
    return changed;
  });

const text = (value: string) => ({ kind: 'TEXT', text: value });
const measure = (amount: number) => ({ amount, kind: 'MEASUREMENT', unit: 'cm' });
interface Field {
  readonly definition: FixtureDefinition;
  /** Guest uses granted on the field: FACET by default, DISPLAY alone for the negative control. */
  readonly uses: readonly ('DISPLAY' | 'FACET' | 'MATCH')[];
  readonly values: readonly object[];
}
const grant = (
  resource: ReturnType<typeof tenantRef>,
  effectiveFrom: string,
  field: string,
  use: string,
  extra: { readonly attributeDefinitionId?: string; readonly memberVariantId?: string },
) => ({
  effectiveFrom,
  revision: 1,
  state: 'GRANTED',
  target: { ...resource, field, scope: 'B2C_GUEST_DISCOVERY', ...extra },
  use,
});
type Decision = ReturnType<typeof grant>;
const basisOf = ({ definition: d }: Field) => ({
  attributeDefinitionRef: d.attributeDefinitionRef,
  definitionRevision: d.revision,
  expectedAllowanceRevision: 0,
});

/** Applicability, values or Variant overrides, axes, allowed values and confirmed combinations of one Product. */
const setupFields = (
  state: AxisRun,
  productRef: ReturnType<typeof tenantRef>,
  members: readonly ReturnType<typeof tenantRef>[],
  fields: readonly Field[],
  axis: boolean,
) =>
  Effect.gen(function* setup() {
    const act = catalog(state.run);
    const proof = evidence(state);
    const decisions: Decision[] = [];
    const effectiveFrom = yield* now;
    for (const field of fields) {
      const { attributeDefinitionRef } = field.definition;
      const attributeDefinitionId = attributeDefinitionRef.resourceId;
      const key = `${productRef.resourceId} ${attributeDefinitionId}`;
      const common = { ...proof, attributeDefinitionRef, expectedRevision: null, productRef };
      yield* act.governProductAttributeApplicability(key, { ...common, productLevel: !axis, variantLevel: axis });
      if (!axis) {
        yield* act.setProductAttributeValues(key, {
          ...common,
          classification: { ...proof, kind: 'EVIDENCED_CORRECTION' },
          values: field.values,
        });
        for (const use of field.uses) {
          decisions.push(grant(productRef, effectiveFrom, 'ATTRIBUTE_VALUE', use, { attributeDefinitionId }));
        }
        continue;
      }
      for (const [index, variantRef] of members.entries()) {
        yield* act.setVariantAttributeOverride(`${key} ${String(index)}`, {
          ...common,
          classification: { ...proof, kind: 'NON_MATERIAL' },
          values: [field.values[index]],
          variantRef,
        });
        for (const use of field.uses) {
          decisions.push(
            grant(variantRef, effectiveFrom, 'VARIANT_AXIS_VALUE', use, {
              attributeDefinitionId,
              memberVariantId: variantRef.resourceId,
            }),
          );
        }
      }
    }
    const { axisRevision } = yield* act.governVariantAxes(productRef.resourceId, {
      axes: axis ? fields.map(basisOf) : [],
      classification: { ...proof, kind: axis ? 'AXIS_ADDITION' : 'AXIS_INITIALIZATION' },
      expectedAxisRevision: 0,
      productRef,
      reason: proof.reason,
    });
    if (axis) {
      for (const field of fields) {
        yield* act.governVariantAllowedValues(
          `${productRef.resourceId} ${field.definition.attributeDefinitionRef.resourceId}`,
          { ...proof, ...basisOf(field), expectedAxisRevision: axisRevision, productRef, values: field.values },
        );
      }
    }
    for (const variantRef of members) {
      yield* act.confirmVariantCombination(variantRef.resourceId, {
        ...proof,
        expectedAxisRevision: axisRevision,
        expectedVariantRevision: 1,
        productRef,
        variantRef,
      });
      decisions.push(
        grant(variantRef, effectiveFrom, 'VARIANT_IDENTITY', 'DISPLAY', { memberVariantId: variantRef.resourceId }),
      );
    }
    return decisions;
  });

/** Guest field grants in batches the owner accepts; each committed head goes to the ledger for its revocation. */
const grantFields = (state: AxisRun, key: string, decisions: readonly Decision[]) =>
  Effect.gen(function* grantAll() {
    for (let start = 0; start < decisions.length; start += BATCH) {
      const batch = decisions.slice(start, start + BATCH);
      const granted = yield* catalog(state.run).governDiscoveryAuthority(`${key} ${String(start)}`, {
        changes: batch.map((decision) => ({
          decision,
          evidenceRefs: evidence(state).evidenceRefs,
          expectedRevision: 0,
          kind: DISCOVERY_FIELD_GRANT_CHANGE,
        })),
        reason: reason(state.run),
      });
      if (granted.changes.length !== batch.length || granted.changes.some(({ revision }) => revision !== 1)) {
        return yield* stepFailed(PHASE, `axis: grant ${key}`, 'one head per grant at revision 1', OTHER_RECEIPT);
      }
      const heads = granted.changes.flatMap(({ id }, index) => {
        const decision = batch[index];
        return decision === undefined ? [] : [{ grantId: id, target: decision.target, use: decision.use }];
      });
      yield* Ref.update(state.ledger.grants, (all) => [...all, ...heads]);
    }
    return decisions.length;
  });

/** A Variant as Catalog holds it now: its identity, lifecycle and current revision (Catalog's staff detail read). */
export const readVariant = (run: FilterRun, step: string, variantId: string) =>
  Effect.gen(function* detail() {
    const context = yield* ownerCallContext(run.session, PHASE, step, CATALOG);
    const correlation = yield* SecureRandom.SecureRandom.use((random) => random.uuidV4());
    const { record: found } = yield* executeVariantDetailWithAuthorization(
      { variantRef: variantRefOf(run, variantId) },
      Redacted.value(context.credential),
      correlation,
      { baseUrl: context.baseUrl, compositionRevision: context.compositionRevision },
    ).pipe(Effect.mapError((error) => ownerRefused(PHASE, step, CATALOG, describeFailure(error))));
    const revision = Number(found.revision);
    if (found.variantId !== variantId || !Number.isSafeInteger(revision) || revision < 1) {
      return yield* stepFailed(PHASE, step, 'the Variant and its revision', 'another record');
    }
    return { lifecycle: found.lifecycleState, revision, variantId };
  });

/** One axis Variant handed to the checks: its identity and its revision when the seed finished. */
export interface AxisVariant {
  readonly revision: number;
  readonly variantId: string;
}

interface SeededProduct {
  readonly members: readonly string[];
  readonly productId: string;
}

const seedProduct = (state: AxisRun, name: string, type: ProductTypeRef, fields: readonly Field[], axis = true) =>
  Effect.gen(function* seed() {
    const { run } = state;
    const act = catalog(run);
    const proof = evidence(state);
    const current = yield* Ref.make(1);
    const product = yield* createRunProduct(run, `axis product ${name}`, name, (created) =>
      Ref.update(state.ledger.products, (all) => [...all, { product: created, revision: current }]),
    );
    yield* Ref.set(current, product.revision);
    const { productId, variantId } = product;
    const productRef = tenantRef(run.session, moduleId, productType, productId);
    const impactBasis = yield* readImpactBasis(run, `axis: Cart impact basis for ${name}`);
    if (!emptyPopulation(impactBasis)) {
      return yield* stepFailed(PHASE, `axis: type ${name}`, CART_SELECTIONS_NEED, 'open Cart selections');
    }
    const typed = yield* act.setProductType(name, {
      expectedProductRevision: product.revision,
      impactBasis,
      nextProductTypeRef: type,
      productRef,
      reason: proof.reason,
    });
    yield* Ref.set(current, typed.revision);
    const members = [variantRefOf(run, variantId)];
    if (axis && fields.some((field) => field.values.length === 2)) {
      const variantRef = variantRefOf(run, randomUUID());
      yield* act.createVariant(name, {
        ...proof,
        classification: {
          ...proof,
          affectsOpenSelection: true,
          kind: 'NEW_REALIZATION',
          newVariantRef: variantRef,
          productRef,
        },
        expectedProductRevision: typed.revision,
        productRef,
        variantRef,
      });
      const retired = yield* Ref.make(false);
      yield* Ref.update(state.ledger.variants, (all) => [
        ...all,
        { productId, retired, variantId: variantRef.resourceId },
      ]);
      members.push(variantRef);
    }
    const decisions = yield* setupFields(state, productRef, members, fields, axis);
    const active = yield* act.updateProduct(name, {
      expectedRevision: typed.revision,
      productRef,
      reason: proof.reason,
      targetLifecycle: 'ACTIVE',
    });
    yield* Ref.set(current, active.product.revision);
    yield* grantFields(state, name, decisions);
    return { members: members.map(({ resourceId }) => resourceId), productId } satisfies SeededProduct;
  });

/** The run words of the axis Products: ordinals no other check uses. */
export const axisWords = (token: string) => ({
  length: recordMarker(token, 83),
  plain: recordMarker(token, 84),
  split: recordMarker(token, 81),
  trio: recordMarker(token, 82),
});

/** What the checks ask about: the run's Products, their Variants and Units, and the fixture they stand on. */
export interface AxisSeed {
  readonly attributes: {
    readonly colour: string;
    readonly distance: string;
    readonly finish: string;
    readonly pattern: string;
    readonly size: string;
  };
  readonly descriptive: string;
  readonly ruler: string;
  readonly split: {
    /** blue-M: the Product's initial Variant. */
    readonly first: AxisVariant;
    readonly productId: string;
    /** red-L: the Variant the run added. */
    readonly second: AxisVariant;
  };
  readonly trio: { readonly first: string; readonly second: string; readonly third: string };
  readonly units: {
    readonly cm: string;
    readonly merchant: RunUnit;
    readonly mm: string;
    readonly unconverted: string;
  };
  readonly words: ReturnType<typeof axisWords>;
}

const variantAt = (run: FilterRun, label: string, variantId: string | undefined) =>
  variantId === undefined
    ? stepFailed(PHASE, `axis: ${label} Variant`, 'two split Variants', 'one Variant')
    : readVariant(run, `axis: ${label} Variant revision`, variantId).pipe(
        Effect.map(({ revision }): AxisVariant => ({ revision, variantId })),
      );

const facet = (definition: FixtureDefinition, values: readonly object[], match = false): Field => ({
  definition,
  uses: match ? ['FACET', 'MATCH'] : ['FACET'],
  values,
});
const definitionId = ({ attributeDefinitionRef }: FixtureDefinition) => attributeDefinitionRef.resourceId;

const publishOne = (state: AxisRun, key: Redacted.Redacted, productId: string) =>
  publishOnStorefront(state.run.runId, state.run.session, key, state.client, productId, {
    channel: 'B2C',
    effect: 'ALLOW',
    label: `axis ${productId}`,
  });

/**
 * One ALLOW rule and shared Binding per run Product on the run storefront. Like every publication of the run, each is
 * removed by the proof scope at the end of the run, after the drills and after the cleanup below retired its Product.
 */
const publishProducts = (state: AxisRun, productIds: readonly string[]) =>
  withOwnerApiKey(`axes-${state.run.runId}`, state.run.session, (key) =>
    Effect.all(productIds.map((productId) => publishOne(state, key, productId))),
  );
/** Seeds the six Products and two merchant Units of one run on the fixture and publishes the Products. */
export const seedAxes = (state: AxisRun) =>
  Effect.gen(function* seed() {
    const { definitions, productTypes } = state.fixture;
    const words = axisWords(state.token);
    const pair = (colours: string[], sizes: string[], match = false) => [
      facet(definitions.colour, colours.map(text), match),
      facet(definitions.size, sizes.map(text), match),
    ];
    const witness = yield* seedProduct(
      state,
      words.split,
      productTypes.colourAndSize,
      pair(['blue', 'red'], ['M', 'L'], true),
    );
    const first = yield* seedProduct(state, `${words.trio} jedna`, productTypes.colourAndSize, pair(['red'], ['M']));
    const second = yield* seedProduct(state, `${words.trio} dva`, productTypes.colourAndSize, pair(['red'], ['L']));
    const third = yield* seedProduct(state, `${words.trio} tri`, productTypes.colourAndSize, pair(['blue'], ['M']));
    const descriptive = yield* seedProduct(
      state,
      words.plain,
      productTypes.finishAndPattern,
      [
        facet(definitions.finish, [text('matte')]),
        { definition: definitions.pattern, uses: ['DISPLAY'], values: [text('striped')] },
      ],
      false,
    );
    const ruler = yield* seedProduct(state, words.length, productTypes.distance, [
      facet(definitions.distance, [measure(127), measure(254)]),
    ]);
    const merchant = yield* createUnit(state, 'palec', state.fixture.units.cm);
    const unconverted = yield* createUnit(state, 'loket');
    yield* publishProducts(
      state,
      [witness, first, second, third, descriptive, ruler].map(({ productId }) => productId),
    );
    return {
      attributes: {
        colour: definitionId(definitions.colour),
        distance: definitionId(definitions.distance),
        finish: definitionId(definitions.finish),
        pattern: definitionId(definitions.pattern),
        size: definitionId(definitions.size),
      },
      descriptive: descriptive.productId,
      ruler: ruler.productId,
      split: {
        first: yield* variantAt(state.run, 'blue-M', witness.members[0]),
        productId: witness.productId,
        second: yield* variantAt(state.run, 'red-L', witness.members[1]),
      },
      trio: { first: first.productId, second: second.productId, third: third.productId },
      units: {
        cm: state.fixture.units.cm.unitRef.resourceId,
        merchant,
        mm: state.fixture.units.mm.unitRef.resourceId,
        unconverted: unconverted.unitRef.resourceId,
      },
      words,
    } satisfies AxisSeed;
  });

/** Retires one Variant the run added at its current revision; the sibling checks and the cleanup share it. */
export const retireAxisVariant = (state: AxisRun, variant: RunVariant, phase: ProofPhase = CLEANUP) =>
  ownerStep(
    phase,
    `axis: retire Variant ${variant.variantId}`,
    Effect.gen(function* retire() {
      const found = yield* readVariant(
        state.run,
        `axis: Variant ${variant.variantId} before retirement`,
        variant.variantId,
      );
      const retired = yield* catalog(state.run).retireVariant(variant.variantId, {
        expectedVariantRevision: found.revision,
        reason: reason(state.run),
        variantRef: variantRefOf(state.run, variant.variantId),
      });
      if (retired.variant.lifecycle !== 'RETIRED' || retired.variant.productRef.resourceId !== variant.productId) {
        return yield* stepFailed(
          PHASE,
          `axis: retire Variant ${variant.variantId}`,
          'the Variant RETIRED',
          OTHER_RECEIPT,
        );
      }
      yield* Ref.set(variant.retired, true);
      return retired;
    }),
    ({ variant: retired }) => ({ lifecycle: retired.lifecycle, variantId: retired.variantId }),
  );

/**
 * The added split Variant gets its own SKU, granted for guest lookup, match and display; the grants join the ledger,
 * so the cleanup revokes them. One recorded check.
 */
export const prepareSiblingSku = (state: AxisRun, variantId: string, sku: string) =>
  ownerStep(
    PHASE,
    'axis: second split Variant gets its own SKU for guest lookup',
    Effect.gen(function* prepare() {
      const proof = evidence(state);
      const target = { kind: 'VARIANT', tenantId: state.run.session.tenantId, variantId } as const;
      yield* catalog(state.run).assignSku(variantId, { ...proof, code: sku, expectedRevision: 0, target });
      const variantRef = variantRefOf(state.run, variantId);
      const effectiveFrom = yield* now;
      return yield* grantFields(
        state,
        `sibling ${variantId}`,
        (['LOOKUP', 'MATCH', 'DISPLAY'] as const).map((use) =>
          grant(variantRef, effectiveFrom, 'SKU', use, { memberVariantId: variantId }),
        ),
      );
    }),
    (grants) => ({ grants }),
  ).pipe(Effect.map(Option.isSome));

/** The ledger entry of one added Variant, for the sibling checks to retire it. */
export const addedVariant = (state: AxisRun, variantId: string) =>
  Ref.get(state.ledger.variants).pipe(
    Effect.map((all) => Option.fromUndefinedOr(all.find((variant) => variant.variantId === variantId))),
  );

/** Every guest grant of the run revoked (revision 2, REVOKED), one recorded check per batch. */
const revokeGrants = (state: AxisRun) =>
  Effect.gen(function* revoke() {
    const heads = yield* Ref.get(state.ledger.grants);
    for (let start = 0; start < heads.length; start += BATCH) {
      const batch = heads.slice(start, start + BATCH);
      const effectiveFrom = yield* now;
      const step = `axis: revoke guest field grants ${String(start + 1)}-${String(start + batch.length)}`;
      yield* ownerStep(
        CLEANUP,
        step,
        catalog(state.run)
          .governDiscoveryAuthority(`revoke ${String(start)}`, {
            changes: batch.map(({ grantId, target, use }) => ({
              decision: { effectiveFrom, grantId, revision: 2, state: 'REVOKED', target, use },
              evidenceRefs: evidence(state).evidenceRefs,
              expectedRevision: 1,
              kind: DISCOVERY_FIELD_GRANT_CHANGE,
            })),
            reason: reason(state.run),
          })
          .pipe(
            Effect.filterOrFail(
              ({ changes }) =>
                changes.length === batch.length &&
                changes.every(({ id, revision }, index) => revision === 2 && id === batch[index]?.grantId),
              () => stepFailed(PHASE, step, 'every grant head at revision 2', OTHER_RECEIPT),
            ),
          ),
        ({ changes }) => ({ revoked: changes.length }),
      );
    }
  });

const retireVariants = (state: AxisRun) =>
  Effect.gen(function* retireExtra() {
    for (const variant of yield* Ref.get(state.ledger.variants)) {
      if (!(yield* Ref.get(variant.retired))) {
        yield* retireAxisVariant(state, variant);
      }
    }
  });

const retireProducts = (state: AxisRun) =>
  Effect.gen(function* retireAll() {
    for (const { product, revision } of yield* Ref.get(state.ledger.products)) {
      yield* ownerStep(
        CLEANUP,
        `axis: retire product ${product.productId}`,
        retireRunProduct(
          state.run,
          `axis retire product ${product.productId}`,
          product.productId,
          yield* Ref.get(revision),
        ),
        () => ({ lifecycle: 'RETIRED', productId: product.productId }),
      );
    }
  });

const retireUnits = (state: AxisRun) =>
  Effect.gen(function* retireAll() {
    for (const { revision, unitRef } of yield* Ref.get(state.ledger.units)) {
      const expectedRevision = yield* Ref.get(revision);
      yield* ownerStep(
        CLEANUP,
        `axis: retire Unit ${unitRef.resourceId}`,
        Effect.gen(function* retire() {
          return yield* catalog(state.run).retireConfigurationUnit(unitRef.resourceId, {
            ...evidence(state),
            effectiveFrom: yield* now,
            expectedRevision,
            unitRef,
          });
        }),
        (retired) => ({ revision: retired.revision }),
      );
    }
  });

/** Removes everything the run created, in an order that leaves nothing pointing at a removed record. */
export const cleanAxisRun = (state: AxisRun) =>
  Effect.gen(function* clean() {
    yield* revokeGrants(state);
    yield* retireVariants(state);
    yield* retireProducts(state);
    yield* retireUnits(state);
  });

export const axisStateOf = (input: Omit<AxisRun, 'ledger'>) =>
  newLedger.pipe(Effect.map((ledger): AxisRun => ({ ...input, ledger })));
