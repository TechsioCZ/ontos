/*
 * What the Catalog selection assessment and the customer reads answer over varied stored facts. The expected answers
 * (`status | reason | basis | missing roles`) were recorded from the assessment that read one row at a time, before its
 * rows were loaded for many Products at once. Change one only for a deliberate change of a rule.
 */
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeLiveOperationFixture } from '@app/core-runtime/testing/actions';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import { makeApplicationCompositionSnapshotFixture } from '@app/core-runtime/testing/module-contract';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { PgClient } from '@effect/sql-pg';
import { CustomerProductIdSchema } from '@app/catalog-customer-product-contracts/customer-product';
import type { CustomerProductId } from '@app/catalog-customer-product-contracts/customer-product';
import { CatalogSelectionSchema } from '@app/catalog-selection-contracts/catalog-selection';
import type { CatalogSelection } from '@app/catalog-selection-contracts/catalog-selection';
import { Context, DateTime, Effect, Layer, Redacted, Schema } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { expect, it } from 'effect-rstest';

import { readCustomerProductDetail } from '../../src/api/customer-product-detail.read.ts';
import { readCustomerProductPage } from '../../src/api/customer-product-page.read.ts';
import { catalogSelectionCurrentBasisForScope } from '../../src/persistence/catalog-selection-current-basis.ts';
import {
  catalogSelectionEvidenceForScope,
  catalogSelectionEvidenceFromCurrentReader,
} from '../../src/persistence/catalog-selection-evidence-service.ts';
import type {
  CatalogSelectionEvidenceRequest,
  CatalogSelectionEvidenceServiceResult,
} from '../../src/persistence/catalog-selection-evidence-service.ts';
import { customerProductReadsForScope } from '../../src/persistence/customer-product-reads.ts';
import type { CatalogSelectionPurpose } from '../../shared/domain/catalog-selection-purpose.ts';
import { ultramodernApiMarker } from '../../shared/ultramodern-build.ts';
import { catalogRegistration } from '../../vertical.registration.ts';
import recorded from '../fixtures/catalog-selection-equivalence.expected.json' with { type: 'json' };
import { createCatalogDeniedAccess } from '../support/live-access-authority.ts';
import { produceCatalogSelection, retiredSiblingTestServices } from '../support/retired-sibling-receiver.fixture.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

type Produced = Effect.Success<ReturnType<typeof produceCatalogSelection>>;

const absent = '00000000-0000-4000-8000-0000000000aa';
const otherTenant = '00000000-0000-4000-8000-0000000000bb';

/** The stored identities one case changes. */
interface Target {
  readonly productId: string;
  readonly tenantId: string;
  readonly unitId: string;
  readonly variantId: string;
}

/** One stored situation, made from a Catalog-ready Product by changing facts as no owner command would. */
interface Case {
  readonly change?: (target: Target) => readonly string[];
  readonly name: string;
}

const own = ({ productId, tenantId }: Target) => `tenant_id = '${tenantId}' and product_id = '${productId}'`;
const typeOf = (target: Target) =>
  `(select product_type_id from catalog.product_type_assignments where ${own(target)})`;
const setsOf = (target: Target) =>
  `(select attribute_value_set_id from catalog.attribute_value_sets where ${own(target)})`;
const definitionsOf = (target: Target) =>
  `(select attribute_definition_id from catalog.attribute_value_sets where ${own(target)})`;

const untyped = (target: Target): readonly string[] => [
  `delete from catalog.product_type_assignments where ${own(target)}`,
  `delete from catalog.product_variant_axes where ${own(target)}`,
  `delete from catalog.product_variant_axis_events where ${own(target)}`,
  `delete from catalog.attribute_value_items where attribute_value_set_id in ${setsOf(target)}`,
  `delete from catalog.attribute_value_sets where ${own(target)}`,
];

const confirmedUntyped = (target: Target): readonly string[] => [
  ...untyped(target),
  `insert into catalog.product_type_untyped_decisions
     (tenant_id, product_id, decision_revision, decision_state, structured_attributes_required,
      variant_axes_required, product_revision, axis_revision, value_revision_tokens, variant_revision_tokens,
      reason, evidence_refs, action_invocation_id, acting_principal_id)
   select '${target.tenantId}', '${target.productId}', 1, 'CONFIRMED', false, false, p.current_revision, 0, '{}',
     (select array_agg(v.variant_id::text || ':' || v.current_revision order by v.variant_id::text)
        from catalog.product_variants v
       where v.product_id = p.product_id and v.lifecycle_state <> 'RETIRED'),
     'Recorded without a Product Type', array['equivalence'], gen_random_uuid(), p.created_by_principal_id
   from catalog.products p where p.product_id = '${target.productId}'`,
];

/** Turns the Product's own values into vocabulary values, so the vocabulary rows decide them. */
const controlled =
  (lifecycle: 'ACTIVE' | 'RETIRED') =>
  (target: Target): readonly string[] => {
    const definitions = definitionsOf(target);
    const kind = `value_kind = 'CONTROLLED', controlled_value_kind = 'GENERAL'`;
    const vocabulary = `from catalog.controlled_attribute_values where attribute_definition_id in ${definitions}`;
    return [
      `update catalog.attribute_definitions set ${kind} where attribute_definition_id in ${definitions}`,
      `update catalog.attribute_definition_revisions set ${kind} where attribute_definition_id in ${definitions}`,
      `insert into catalog.controlled_attribute_values
       (controlled_attribute_value_id, tenant_id, attribute_definition_id, current_revision, name, meaning,
        specialization, lifecycle_state, created_by_action_invocation_id, created_by_principal_id)
     select gen_random_uuid(), tenant_id, attribute_definition_id, 1, 'Matte', 'Matte finish', 'GENERAL',
       '${lifecycle}', gen_random_uuid(), gen_random_uuid()
     from catalog.attribute_definitions where attribute_definition_id in ${definitions}`,
      `insert into catalog.controlled_attribute_value_revisions
       (controlled_attribute_value_revision_id, tenant_id, controlled_attribute_value_id, attribute_definition_id,
        revision, name, meaning, specialization, lifecycle_state, reason, effective_at, evidence_refs,
        action_invocation_id, acting_principal_id)
     select gen_random_uuid(), tenant_id, controlled_attribute_value_id, attribute_definition_id, 1, name, meaning,
       specialization, lifecycle_state, 'Recorded', now(), array['equivalence'], gen_random_uuid(), gen_random_uuid()
     ${vocabulary}`,
      `update catalog.attribute_value_items i set value_kind = 'CONTROLLED', text_value = null,
       controlled_attribute_value_id = v.controlled_attribute_value_id
     from catalog.controlled_attribute_values v
     where v.attribute_definition_id = i.attribute_definition_id and i.attribute_value_set_id in ${setsOf(target)}`,
      `update catalog.attribute_value_revisions r set value_snapshot = jsonb_set(r.value_snapshot, '{values}',
       (select jsonb_agg(jsonb_build_object('kind', 'CONTROLLED', 'valueRef', jsonb_build_object(
            'moduleId', 'commerce.catalog', 'resourceId', i.controlled_attribute_value_id,
            'resourceType', 'commerce.catalog.controlled-attribute-value', 'tenantId', i.tenant_id))
          order by i.ordinal)
        from catalog.attribute_value_items i where i.attribute_value_set_id = r.attribute_value_set_id))
     where r.attribute_value_set_id in ${setsOf(target)}`,
    ];
  };

const brokenLocalizedFact = 'localized fact without its revision';

const cases: readonly Case[] = [
  { name: 'ready' },
  {
    change: (target) => [
      `update catalog.products set lifecycle_state = 'RETIRED', retired_effective_at = now(), retired_reason = 'Gone'
       where ${own(target)}`,
    ],
    name: 'retired Product',
  },
  {
    change: (target) => [`update catalog.products set lifecycle_state = 'DRAFT' where ${own(target)}`],
    name: 'draft Product',
  },
  {
    change: (target) => [
      `update catalog.product_variants set lifecycle_state = 'RETIRED', combination_key = null,
         combination_axis_revision = null where variant_id = '${target.variantId}'`,
    ],
    name: 'retired first Variant',
  },
  {
    change: (target) => [`delete from catalog.variant_unit_divisibility where variant_id = '${target.variantId}'`],
    name: 'first Variant without Unit divisibility',
  },
  {
    change: (target) => [
      `delete from catalog.variant_unit_divisibility where variant_id in
         (select variant_id from catalog.product_variants where ${own(target)})`,
    ],
    name: 'no Variant with Unit divisibility',
  },
  {
    change: (target) => [
      `update catalog.product_units set lifecycle_state = 'RETIRED' where unit_id = '${target.unitId}'`,
    ],
    name: 'retired Unit',
  },
  {
    change: (target) => [`delete from catalog.product_unit_rule_revisions where unit_id = '${target.unitId}'`],
    name: 'missing Unit rule',
  },
  {
    change: (target) => [`delete from catalog.product_type_assignments where ${own(target)}`],
    name: 'axes without a Product Type',
  },
  { change: untyped, name: 'untyped without a decision' },
  { change: confirmedUntyped, name: 'confirmed untyped' },
  {
    change: (target) => [
      ...confirmedUntyped(target),
      `update catalog.products set current_revision = current_revision + 1 where ${own(target)}`,
    ],
    name: 'outdated untyped decision',
  },
  {
    change: (target) => [
      `update catalog.product_type_revisions set effective_at = now() + interval '1 year'
       where product_type_id in ${typeOf(target)}`,
    ],
    name: 'Product Type not yet effective',
  },
  {
    change: (target) => [`delete from catalog.product_type_revisions where product_type_id in ${typeOf(target)}`],
    name: 'missing Product Type revision',
  },
  {
    change: (target) => [
      `delete from catalog.attribute_value_items where attribute_value_set_id in
         (select attribute_value_set_id from catalog.attribute_value_sets where ${own(target)} and variant_id is null)`,
      `delete from catalog.attribute_value_sets where ${own(target)} and variant_id is null`,
    ],
    name: 'missing required Product value',
  },
  {
    change: (target) => [
      `delete from catalog.attribute_value_items where attribute_value_set_id in
         (select attribute_value_set_id from catalog.attribute_value_sets
           where ${own(target)} and variant_id = '${target.variantId}')`,
      `delete from catalog.attribute_value_sets where ${own(target)} and variant_id = '${target.variantId}'`,
    ],
    name: 'missing first Variant value',
  },
  {
    change: (target) => [
      `update catalog.attribute_value_items set text_value = 'Changed behind its revision'
       where attribute_value_set_id in ${setsOf(target)}`,
    ],
    name: 'value differs from its recorded revision',
  },
  {
    change: (target) => [
      `delete from catalog.attribute_value_revisions where attribute_value_set_id in ${setsOf(target)}`,
    ],
    name: 'missing value revision',
  },
  {
    change: (target) => [
      `update catalog.attribute_definitions set current_revision = current_revision + 1
       where attribute_definition_id in ${definitionsOf(target)}`,
    ],
    name: 'missing definition revision',
  },
  {
    change: (target) => [
      `update catalog.attribute_definitions set meaning = 'Changed behind its revision'
       where attribute_definition_id in ${definitionsOf(target)}`,
    ],
    name: 'definition differs from its revision',
  },
  {
    change: (target) => [`delete from catalog.product_attribute_applicability where ${own(target)}`],
    name: 'missing applicability',
  },
  {
    change: (target) => [`delete from catalog.product_attribute_applicability_revisions where ${own(target)}`],
    name: 'missing applicability revision',
  },
  {
    change: (target) => [`delete from catalog.product_variant_axis_allowed_values where ${own(target)}`],
    name: 'missing allowed values',
  },
  {
    change: (target) => [`delete from catalog.product_variant_axis_allowance_events where ${own(target)}`],
    name: 'missing allowance',
  },
  {
    change: (target) => [`delete from catalog.product_variant_axes where ${own(target)}`],
    name: 'axes differ from their event',
  },
  {
    change: (target) => [
      `update catalog.product_variants set combination_axis_revision = 99
       where ${own(target)} and lifecycle_state = 'ACTIVE'`,
    ],
    name: 'stale Variant combinations',
  },
  {
    change: (target) => [`delete from catalog.product_category_assignments where ${own(target)}`],
    name: 'no Category',
  },
  {
    change: (target) => [
      `update catalog.product_categories set lifecycle_state = 'RETIRED' where category_id in
         (select category_id from catalog.product_category_assignments where ${own(target)})`,
    ],
    name: 'retired Category',
  },
  {
    change: (target) => [
      `with parent as (
         insert into catalog.product_categories
           (tenant_id, name, current_revision, created_by_action_invocation_id, created_by_principal_id)
         select tenant_id, 'Parent ${target.productId}', 1, gen_random_uuid(), created_by_principal_id
         from catalog.products where ${own(target)}
         returning category_id)
       update catalog.product_categories set parent_category_id = (select category_id from parent)
       where category_id in
         (select category_id from catalog.product_category_assignments where ${own(target)})`,
    ],
    name: 'Category with a parent',
  },
  {
    change: (target) => [
      `insert into catalog.set_compositions (tenant_id, product_id, variant_id, current_revision)
       values ('${target.tenantId}', '${target.productId}', '${target.variantId}', 1)`,
    ],
    name: 'owns an unselected Set',
  },
  {
    change: (target) => [
      `insert into catalog.product_configuration_definitions (tenant_id, product_id, current_revision)
       values ('${target.tenantId}', '${target.productId}', 1)`,
    ],
    name: 'unproven Configuration definition',
  },
  {
    change: (target) => [
      `update catalog.product_localized_facts set state = 'REMOVED', name = null, description = null
       where ${own(target)}`,
    ],
    name: 'removed localized name',
  },
  {
    change: (target) => [`delete from catalog.product_localized_fact_revisions where ${own(target)}`],
    name: brokenLocalizedFact,
  },
  { change: controlled('ACTIVE'), name: 'vocabulary values outside the allowed set' },
  { change: controlled('RETIRED'), name: 'retired vocabulary values' },
  {
    change: (target) => [
      ...controlled('ACTIVE')(target),
      `delete from catalog.controlled_attribute_value_revisions
       where attribute_definition_id in ${definitionsOf(target)}`,
    ],
    name: 'vocabulary value without its revision',
  },
];

const encoded = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu;

/** One assessment without its identities and instants. */
const assessmentOf = ({ evidence, missingRoles, sourceChanged, validity }: CatalogSelectionEvidenceServiceResult) => {
  if ('kind' in evidence) {
    return evidence.kind;
  }
  const basis = evidence.basis
    .map(({ axisAllowances, role, source }) => {
      const allowances = axisAllowances === undefined ? '' : `(${axisAllowances.length})`;
      const target =
        role === 'UNIT_TARGET_DIVISIBILITY'
          ? `:${source.resourceRef.resourceType.replace('commerce.catalog.', '')}`
          : '';
      return `${role}@${source.revision}${allowances}${target}`;
    })
    .toSorted();
  return [
    evidence.status,
    'reason' in evidence ? evidence.reason.replaceAll(uuidPattern, '*') : '',
    basis.join(' '),
    `missing=${missingRoles.join(',')}`,
    `changed=${sourceChanged === true}`,
    `attested=${validity !== undefined}`,
  ].join(' | ');
};

/** Everything one assessment decided, with its identities, whatever order its rows were read in. */
const decisionOf = ({ evidence, missingRoles, sourceChanged }: CatalogSelectionEvidenceServiceResult) => {
  if ('kind' in evidence) {
    return [evidence.kind];
  }
  return [
    evidence.status,
    'reason' in evidence ? evidence.reason : '',
    ...evidence.basis.map((fact) => encoded(fact)).toSorted(),
    ...missingRoles,
    `changed=${sourceChanged === true}`,
  ];
};

const withSelection = (
  selection: CatalogSelection,
  changes: { readonly productId?: string; readonly tenantId?: string; readonly variantId?: string },
): CatalogSelection => {
  const tenantId = changes.tenantId ?? selection.productRef.tenantId;
  return Schema.decodeUnknownSync(CatalogSelectionSchema)({
    productRef: {
      ...selection.productRef,
      resourceId: changes.productId ?? selection.productRef.resourceId,
      tenantId,
    },
    variantRef: {
      ...selection.variantRef,
      resourceId: changes.variantId ?? selection.variantRef.resourceId,
      tenantId,
    },
  });
};

/** What the owner services answer inside one scoped runtime transaction. */
const observe = Effect.fn('CatalogEquivalence.observe')(function* observe(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  produced: readonly Produced[],
) {
  const evidence = catalogSelectionEvidenceForScope(transaction, scope);
  const asked: CatalogSelectionEvidenceRequest[] = [];
  const assess = (selection: CatalogSelection, purpose: CatalogSelectionPurpose = 'PURCHASE_ACCEPTANCE') =>
    Effect.suspend(() => {
      asked.push({ purpose, selection });
      return evidence.assess({ purpose, selection }).pipe(Effect.map(assessmentOf));
    });
  const [ready, second] = produced;
  if (ready === undefined || second === undefined) {
    return yield* Effect.die('The equivalence fixture needs at least two Products');
  }
  const assessments: Record<string, string> = {};
  for (const [index, { name }] of cases.entries()) {
    const selected = produced[index]?.selected;
    if (selected !== undefined) {
      assessments[name] = yield* assess(selected);
    }
  }
  assessments['sibling of a retired first Variant'] = yield* assess(produced[3]?.alternate ?? ready.alternate);
  for (const purpose of ['PRICING', 'ASSORTMENT', 'CART_VALIDATION'] as const) {
    assessments[`ready for ${purpose}`] = yield* assess(ready.selected, purpose);
    assessments[`no Category for ${purpose}`] = yield* assess(
      produced[cases.findIndex(({ name }) => name === 'no Category')]?.selected ?? ready.selected,
      purpose,
    );
  }
  for (const name of ['retired Category', 'Category with a parent']) {
    const selected = produced[cases.findIndex((entry) => entry.name === name)]?.selected ?? ready.selected;
    assessments[`${name} for PRICING`] = yield* assess(selected, 'PRICING');
  }
  assessments['selected Package Option'] = yield* assess(ready.packageSelection);
  assessments['Variant of another Product'] = yield* assess(
    withSelection(ready.selected, { variantId: second.selected.variantRef.resourceId }),
  );
  assessments['absent Product'] = yield* assess(withSelection(ready.selected, { productId: absent }));
  assessments['absent Variant'] = yield* assess(withSelection(ready.selected, { variantId: absent }));
  assessments['another Tenant'] = yield* assess(withSelection(ready.selected, { tenantId: otherTenant }));
  assessments['uuid spelled in capitals'] = yield* assess(
    withSelection(ready.selected, { productId: ready.selected.productRef.resourceId.toUpperCase() }),
  );

  // The same rules reading one row at a time answer every request as one load of all of them does.
  const oneRowAtATime = catalogSelectionEvidenceFromCurrentReader(
    catalogSelectionCurrentBasisForScope(transaction, scope),
  );
  const queried = yield* Effect.forEach(asked, oneRowAtATime.assess, { concurrency: 1 });
  const loaded = yield* evidence.assessMany(asked);
  expect(loaded.map(decisionOf)).toStrictEqual(queried.map(decisionOf));

  const reads = customerProductReadsForScope(transaction, scope);
  const customer: Record<string, string> = {};
  for (const [index, { name }] of cases.entries()) {
    const productId = CustomerProductIdSchema.make(produced[index]?.selected.productRef.resourceId ?? absent);
    const readiness = yield* reads.isCatalogReady(productId).pipe(
      Effect.map(String),
      Effect.catch((error) => Effect.succeed(error._tag)),
    );
    const detail = yield* readCustomerProductDetail({ locale: 'en', productId }, reads).pipe(
      Effect.map((value) =>
        [value.translationStatus, 'name' in value ? value.name : '', `variants=${value.variants.length}`].join(' '),
      ),
      Effect.catch((error) => Effect.succeed(error._tag)),
    );
    customer[name] = `ready=${readiness} detail=${detail}`;
  }
  return { assessments, customer };
});

/** The queries one assessment of these cases issues, all assessed VALID. */
const queriesToAssess = Effect.fn('CatalogEquivalence.queries')(function* queriesToAssess(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  selections: readonly CatalogSelection[],
) {
  let issued = 0;
  const counting: ScopedTransactionExecutor = {
    ...transaction,
    get select() {
      issued += 1;
      return transaction.select;
    },
  };
  const results = yield* catalogSelectionEvidenceForScope(counting, scope).assessMany(
    selections.map((selection) => ({ purpose: 'PURCHASE_ACCEPTANCE' as const, selection })),
  );
  expect(results.map(({ evidence }) => ('status' in evidence ? evidence.status : evidence.kind))).toStrictEqual(
    selections.map(() => 'VALID'),
  );
  return issued;
});

/** The stored rows of one Product that another transaction cannot take for writing. */
const lockedRows = Effect.fn('CatalogEquivalence.lockedRows')(function* lockedRows(
  admin: PgClient.PgClient,
  { productId, tenantId }: { readonly productId: string; readonly tenantId: string },
) {
  const product = `tenant_id = '${tenantId}' and product_id = '${productId}'`;
  const type = `product_type_id in (select product_type_id from catalog.product_type_assignments where ${product})`;
  const probes = {
    categoryHierarchy: `catalog.product_category_hierarchy_revisions where tenant_id = '${tenantId}'`,
    product: `catalog.products where ${product}`,
    productType: `catalog.product_types where ${type}`,
    productTypeRevision: `catalog.product_type_revisions where ${type}`,
    typeAssignment: `catalog.product_type_assignments where ${product}`,
    variants: `catalog.product_variants where ${product}`,
  };
  const locked: string[] = [];
  for (const [name, rows] of Object.entries(probes)) {
    // A transaction of its own, so a row the probe does take is released at once.
    const taken = yield* admin.withTransaction(admin.unsafe(`select 1 from ${rows} for update nowait`)).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
    if (!taken) {
      locked.push(name);
    }
  }
  return locked;
});

/** Assesses one selection one way or the other and answers what its Product then has locked. */
const locksAfterAssessing = Effect.fn('CatalogEquivalence.locks')(function* locksAfterAssessing(
  admin: PgClient.PgClient,
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  selection: CatalogSelection | undefined,
  purpose: CatalogSelectionPurpose,
  loadedInSets: boolean,
) {
  if (selection === undefined) {
    return yield* Effect.die('A lock case has no Product');
  }
  const evidence = loadedInSets
    ? catalogSelectionEvidenceForScope(transaction, scope)
    : catalogSelectionEvidenceFromCurrentReader(catalogSelectionCurrentBasisForScope(transaction, scope));
  yield* evidence.assess({ purpose, selection });
  const { resourceId, tenantId } = selection.productRef;
  return yield* lockedRows(admin, { productId: resourceId, tenantId });
});

/** The Product list's summaries of the named cases in one request. */
const pageOf = Effect.fn('CatalogEquivalence.page')(function* pageOf(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  names: ReadonlyMap<CustomerProductId, string>,
  locale: string,
) {
  const [first, ...rest] = [...names.keys()];
  if (first === undefined) {
    return [];
  }
  return yield* readCustomerProductPage(
    { request: { locale, productIds: [first, ...rest], view: 'SUMMARIES' } },
    customerProductReadsForScope(transaction, scope),
  ).pipe(
    Effect.map((page) =>
      page.view === 'SUMMARIES'
        ? [
            ...page.items.map((item) => `${names.get(item.productId)}:${item.translationStatus}`),
            `through ${names.get(page.examinedThrough)}`,
          ]
        : [page.view],
    ),
    Effect.catch((error) => Effect.succeed([error._tag])),
  );
});

it.layer(Layer.merge(retiredSiblingTestServices, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'assesses varied stored facts as the one-row-at-a-time assessment did',
    () =>
      Effect.gen(function* catalogSelectionEquivalence() {
        const composition = yield* makeApplicationCompositionSnapshotFixture(
          ['catalog'],
          ultramodernApiMarker.buildMarker,
        );
        const isolated = yield* makeIsolatedNativeDatabaseFixture({
          compositionSnapshot: composition,
          mode: 'schema-only',
          purpose: 'stabilization-1252-retired-sibling',
        });
        const fixture = yield* Effect.acquireRelease(
          makeLiveOperationFixture({
            access: 'allowed',
            adminConnectionString: Redacted.make(isolated.connections.admin.connectionString),
            allowedAudiences: ['catalog'],
            authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
            compositionRevision: composition.composition.revision,
            moduleKeys: ['commerce.catalog'],
            ownerRegistration: catalogRegistration,
            runtimeConnectionString: Redacted.make(isolated.connections.runtime.connectionString),
          }),
          (value) => value.close().pipe(Effect.orDie),
        );
        const accessContext = yield* Layer.build(fixture.layer.pipe(Layer.provide(createCatalogDeniedAccess().layer)));
        const effectiveAt = DateTime.toDateUtc(composition.observedAt);
        const produced = yield* fixture
          .prepareOwner((transaction, scope) =>
            Effect.forEach(
              cases,
              () =>
                produceCatalogSelection(transaction, scope, fixture.manager.principalId, effectiveAt, undefined, false),
              { concurrency: 1 },
            ),
          )
          .pipe(Effect.provideContext(accessContext));

        const admin = Context.get(
          yield* Layer.build(
            PgClient.layer({ url: Redacted.make(isolated.connections.admin.connectionString) }).pipe(
              Layer.provide(Reactivity.layer),
            ),
          ),
          PgClient.PgClient,
        );
        // Triggers and foreign keys are off, so a case can hold facts no owner command would leave behind.
        yield* admin.withTransaction(
          Effect.gen(function* changeStoredFacts() {
            yield* admin.unsafe(`set local session_replication_role = replica`);
            for (const [index, { change }] of cases.entries()) {
              const item = produced[index];
              if (change !== undefined && item !== undefined) {
                const target = {
                  productId: item.selected.productRef.resourceId,
                  tenantId: item.selected.productRef.tenantId,
                  unitId: item.unitRef.resourceId,
                  variantId: item.selected.variantRef.resourceId,
                };
                for (const statement of change(target)) {
                  yield* admin.unsafe(statement);
                }
              }
            }
          }),
        );

        const observed = yield* fixture
          .prepareOwner((transaction, scope) => observe(transaction, scope, produced))
          .pipe(Effect.provideContext(accessContext));
        const allNames = new Map(
          cases.map(({ name }, index) => [
            CustomerProductIdSchema.make(produced[index]?.selected.productRef.resourceId ?? absent),
            name,
          ]),
        );
        const readableNames = new Map([...allNames].filter(([, name]) => name !== brokenLocalizedFact));
        const pages: Record<string, readonly string[]> = {};
        // Each page has its own transaction, as each request does.
        for (const [label, names, locale] of [
          ['every case in en', allNames, 'en'],
          ['readable cases in en', readableNames, 'en'],
          ['every case in cs', allNames, 'cs'],
        ] as const) {
          pages[label] = yield* fixture
            .prepareOwner((transaction, scope) => pageOf(transaction, scope, names, locale))
            .pipe(Effect.provideContext(accessContext));
        }
        expect({ ...observed, pages }).toStrictEqual(recorded);

        const answers = new Map(Object.entries(recorded.assessments));
        const valid = cases.flatMap(({ name }, index) => {
          const selected = produced[index]?.selected;
          return selected !== undefined && answers.get(name)?.startsWith('VALID') === true ? [selected] : [];
        });
        // One with a Product Type and one without need every query; the others need no further ones.
        const untypedAt = cases.findIndex(({ name }) => name === 'confirmed untyped');
        const both = [produced[0]?.selected, produced[untypedAt]?.selected].flatMap((selected) =>
          selected === undefined ? [] : [selected],
        );
        expect(valid.length).toBeGreaterThan(both.length + 3);
        const queries = yield* Effect.forEach(
          [both, valid],
          (selections) =>
            fixture
              .prepareOwner((transaction, scope) => queriesToAssess(transaction, scope, selections))
              .pipe(Effect.provideContext(accessContext)),
          { concurrency: 1 },
        );
        // Further Products add only the locking read of their own Variants, once for each of the two reads.
        expect((queries[1] ?? 0) - (queries[0] ?? 0)).toBe(2 * (valid.length - both.length));

        // Loading in sets leaves the same rows locked as reading one row at a time, whether the assessment passes the
        // target checks or ends before or after the Variant locks.
        const lockCases = [
          'ready',
          'draft Product',
          'value differs from its recorded revision',
          'missing applicability',
          'no Variant with Unit divisibility',
          'missing Product Type revision',
          'no Category',
          'confirmed untyped',
          'owns an unselected Set',
        ];
        for (const name of lockCases) {
          const selected = produced[cases.findIndex((entry) => entry.name === name)]?.selected;
          for (const purpose of ['PURCHASE_ACCEPTANCE', 'PRICING'] as const) {
            const locksOf = (loadedInSets: boolean) =>
              fixture
                .prepareOwner((transaction, scope) =>
                  locksAfterAssessing(admin, transaction, scope, selected, purpose, loadedInSets),
                )
                .pipe(Effect.provideContext(accessContext));
            const oneRowAtATime = yield* locksOf(false);
            expect(oneRowAtATime.includes('product'), name).toBe(
              name !== 'draft Product' && name !== 'owns an unselected Set',
            );
            expect({ locks: yield* locksOf(true), name, purpose }).toStrictEqual({
              locks: oneRowAtATime,
              name,
              purpose,
            });
          }
        }
      }),
    240_000,
  );
});
