import { CatalogSearchPricingRequestSchema } from '@app/catalog-selection-contracts/catalog-search-pricing';
import { CatalogRevisionNumberSchema } from '@app/catalog-selection-contracts/catalog-resource-reference';
import { PackageDefinitionRefSchema } from '@app/catalog-selection-contracts/resources/package-definition';
import { ProductUnitRefSchema } from '@app/catalog-selection-contracts/resources/product-unit';
import { VariantRefSchema } from '@app/catalog-selection-contracts/resources/variant';
import { defineDatabaseIdentityEnrollment, findPostgresFailure } from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { makeIsolatedNativeDatabaseFixture } from '@app/core-runtime/testing/isolated-native-database';
import type {
  CatalogSearchBasis,
  CatalogSearchCurrentnessResponse,
  CatalogSearchProductRef,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchPublicClassification } from '@app/catalog-selection-contracts/catalog-search-facts';
import type { CatalogSearchCode } from '@app/catalog-selection-contracts/catalog-search-member';
import type {
  CatalogSearchSourceRequest,
  CatalogSearchSourceResponse,
  CatalogSearchSourceRow,
} from '@app/catalog-selection-contracts/catalog-search-source-contract';
import type {
  DiscoveryClassificationsRequest,
  DiscoveryClassificationsResponse,
} from '@app/catalog-selection-contracts/discovery-classifications-contract';
import {
  PublicCategoryChangesRowSchema,
  PublicCategoryDocumentRowSchema,
  PublicCategoryHitsRowSchema,
} from '@app/catalog-selection-contracts/public-category-documents';
import { publicCategorySearchRoutine } from '@app/catalog-selection-contracts/public-category-search-routine';
import type { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { getReadHandler, getReadServiceFactory } from '@app/core-runtime/testing/reads';
import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { PgClient } from '@effect/sql-pg';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { Cause, DateTime, Effect, Layer, Match, Option, Redacted, Ref, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { Reactivity } from 'effect/reactivity';
import { Statement } from 'effect/sql';
import type { SqlError } from 'effect/sql/SqlError';
import { expect, it } from 'effect-rstest';

import { installOperationalScope } from '../../../../packages/core-runtime/src/db/scoped-transaction.ts';
import { coreRelations } from '../../../../packages/core-runtime/src/db/schema.ts';
import { makeTestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { explainFunctionBody } from '../../../../packages/core-runtime/tests/support/function-body-plan.ts';
import type { TestDatabaseFromClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { grantSharedRuntimeRole, legacySharedEntries } from '../../../../scripts/postgres/runtime-role-bootstrap.mts';

import { DecideProductTypeUnnecessaryPayloadSchema } from '../../shared/actions/decide-product-type-unnecessary.ts';
import { selectionSourcesCurrent } from '../../src/persistence/catalog-search-selections-rows.ts';
import { readCatalogRetailSearchPricing } from '../../src/persistence/catalog-retail-search-pricing.ts';
import { readCatalogSearchPricing } from '../../src/persistence/catalog-search-selections.ts';
import { productTypeUntypedDecisionPersistenceForScope } from '../../src/persistence/product-type-untyped-decision-persistence.ts';
import { productUnitPersistenceForScope } from '../../src/persistence/product-unit-persistence.ts';
import { productUnitTargetBasisForScope } from '../../src/persistence/product-unit-target-basis.ts';
import { attributeValueItems, attributeValueSets } from '../../src/database/schema.ts';
import { effectiveAttributeValueReadsForScope } from '../../src/persistence/effective-attribute-value-reads.ts';
import { catalogSearchSourceRead } from '../../src/api/catalog-search-source.read.ts';
import { assortmentProductClassificationV1SourceForScope } from '../../src/persistence/assortment-product-classification-v1.ts';
import {
  readCatalogSearchBasis,
  readCatalogSearchCurrentness,
} from '../../src/persistence/catalog-search-currentness.ts';
import {
  catalogSearchCodePageStatement,
  catalogSearchCodeStatements,
} from '../../src/persistence/catalog-search-code-facts.ts';
import type { CatalogSearchFamilyStatement } from '../../src/persistence/catalog-search-family-envelope.ts';
import {
  catalogSearchMemberPageStatement,
  catalogSearchMemberStatements,
} from '../../src/persistence/catalog-search-member-facts.ts';
import {
  catalogSearchAuthorityPageStatement,
  readCatalogSearchSource,
} from '../../src/persistence/catalog-search-source-batch.ts';
import {
  catalogSearchValuePageStatement,
  catalogSearchValueStatements,
} from '../../src/persistence/catalog-search-value-facts.ts';
import { readCatalogSearchImpacts } from '../../src/persistence/catalog-search-source-impact.ts';
import { catalogPersistenceForScope } from '../../src/persistence/catalog-persistence.ts';
import { categoryPersistenceForScope } from '../../src/persistence/category-persistence.ts';
import type {
  CategoryAssignmentOutcome,
  CategoryMutationOutcome,
  CategoryPersistence,
} from '../../src/persistence/category-persistence.ts';
import { discoveryClassificationsForScope } from '../../src/persistence/discovery-classifications.ts';
import { CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION } from '../../src/persistence/discovery-fence-sql.ts';
import { observeGuestClassificationFence } from '../../src/persistence/guest-product-classification.ts';
import { localizedFactsReadsForScope } from '../../src/persistence/localized-facts-reads.ts';
import { skuPersistenceForScope } from '../../src/persistence/sku-persistence.ts';
import { allowedValueKeyHash, recordedVariantCombinationKey } from '../../src/persistence/variant-axis-persistence.ts';
import { withUnrecordedStaffWrites } from '../support/recording-staff-writers.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

// Runtime-role PostgreSQL proof of the Catalog build reader: every owner read runs on the scoped
// executor of `ontos_runtime`; fixtures are written by the administrator of an isolated, schema-only
// database (no migration data) that the fixture's own administrator finalizer drops after each test.

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
const uuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());
const migrations = {
  migrationsFolder: new URL('../../drizzle/', import.meta.url).pathname,
  migrationsSchema: 'drizzle',
  migrationsTable: '__drizzle_migrations_catalog',
};
const oneByOne = { concurrency: 1 } as const;
const inOrder = { concurrency: 1, discard: true } as const;
const heavy = 120_000;
const locale = 'cs';
const active = 'ACTIVE';
const display = 'DISPLAY';
const pastInstant = '2026-01-01T00:00:00Z';
const attributeType = 'commerce.catalog.attribute-definition';
const productType = 'commerce.catalog.product';
const specialKind = 'SPECIAL';
const variantType = 'commerce.catalog.variant';
const categoryType = 'commerce.catalog.product-category';
const packageType = 'commerce.catalog.package-definition';
const epochIndex = 'catalog_search_source_impacts_epoch_idx';
const queryPlan = 'QUERY PLAN';
const firstImpact = '0';
/** A future-effective edge strictly inside the millisecond after `edgeReadInstant`. */
const subMillisecondEdge = '2099-01-01T00:00:00.000500Z';
const edgeReadInstant = '2099-01-01T00:00:00.000Z';
const afterEdgeInstant = '2099-01-01T00:00:00.001Z';

type Client = PgClient.PgClient;
type Runtime = TestDatabaseFromClient<typeof coreRelations>;
type Executor = ScopedTransactionExecutor;

// ---------------------------------------------------------------------------------------------
// Isolated database

const setup = Effect.fn('CatalogSearchSourcePostgres.setup')(function* setup(
  beforeInitialFence?: (admin: Client) => Effect.Effect<void, SqlError>,
) {
  const isolated = yield* makeIsolatedNativeDatabaseFixture({
    mode: 'empty',
    purpose: 'implementation-1692-catalog-product-inventory',
  });
  yield* isolated.migrateCoreSchema();
  const reactivity = yield* Reactivity.make;
  const connect = (url: string) =>
    PgClient.make({ maxConnections: 1, url: Redacted.make(url) }).pipe(
      Effect.provideService(Reactivity.Reactivity, reactivity),
    );
  const admin = yield* connect(isolated.connections.admin.connectionString);
  const files = readMigrationFiles(migrations);
  const migrate = (batch: typeof files) => {
    const statements = batch
      .flatMap(({ sql: migration }) => migration)
      .filter((statement) => statement.trim().length > 0);
    return admin.withTransaction(Effect.forEach(statements, (statement) => admin.unsafe(statement), inOrder));
  };
  if (beforeInitialFence !== undefined) {
    const initial = files.findIndex(({ name }) => name.endsWith('_initial-classification-fence'));
    if (initial === -1) {
      return yield* Effect.die('Missing Catalog initial classification fence migration');
    }
    yield* migrate(files.splice(0, initial));
    yield* beforeInitialFence(admin);
  }
  yield* migrate(files);
  yield* Effect.forEach(legacySharedEntries, (entry) => grantSharedRuntimeRole(admin, entry), inOrder);
  const runtimeClient = yield* connect(isolated.connections.runtime.connectionString);
  const runtime = yield* makeTestDatabaseFromClient(runtimeClient, coreRelations);
  const principalId = yield* uuid;
  return { admin, principalId, runtime, runtimeClient };
});

const scopeFor = (tenantId: string, principalId: string): OperationalScope => ({
  authContextRef: `job:catalog-search-source-postgres:${principalId}`,
  authMethod: 'system',
  correlationId: principalId,
  principalId,
  tenantId,
});

/** One runtime-role transaction with the Tenant's operational scope installed. */
const inTenant = <Value, Failure, Requirements>(
  runtime: Runtime,
  scope: OperationalScope,
  work: (transaction: Executor) => Effect.Effect<Value, Failure, Requirements>,
) =>
  runtime.transaction((transaction) =>
    installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([])).pipe(Effect.flatMap(work)),
  );

const defineScope = (client: Client, tenant: string) =>
  client.unsafe("select set_config('ontos.tenant_id', $1, true)", [tenant]);

// ---------------------------------------------------------------------------------------------
// Administrator fixtures

const addProduct = (admin: Client, tenant: string, product: string, lifecycle: typeof active | 'DRAFT') =>
  admin.unsafe(
    `insert into catalog.products
    (tenant_id, product_id, name, lifecycle_state, created_by_action_invocation_id, created_by_principal_id)
    values ($1, $2, 'Owner name', $3, gen_random_uuid(), gen_random_uuid())`,
    [tenant, product, lifecycle],
  );

/** An ACTIVE Product with a complete exact-locale title head; its PRODUCT_TITLE needs no grant. */
const addTitledProduct = (admin: Client, tenant: string, product: string, title: string) =>
  admin.withTransaction(
    Effect.all(
      [
        addProduct(admin, tenant, product, active),
        admin.unsafe(
          `insert into catalog.product_localized_facts (tenant_id, product_id, locale, current_revision, state, name)
          values ($1, $2, $3, 1, 'SET', $4)`,
          [tenant, product, locale, title],
        ),
        admin.unsafe(
          `insert into catalog.product_localized_fact_revisions
          (tenant_id, product_id, locale, revision, state, name, reason, evidence_refs, action_invocation_id, acting_principal_id)
          values ($1, $2, $3, 1, 'SET', $4, 'Initial title', array[]::text[], gen_random_uuid(), gen_random_uuid())`,
          [tenant, product, locale, title],
        ),
      ],
      inOrder,
    ),
  );

const addClassificationFence = (admin: Client, tenant: string) =>
  admin.unsafe(
    `insert into catalog.product_category_hierarchy_revisions (tenant_id, hierarchy_revision, assignment_revision)
    values ($1, 1, 1)`,
    [tenant],
  );

const addCategory = (admin: Client, tenant: string, category: string, parent: string | null) =>
  admin.unsafe(
    `insert into catalog.product_categories
    (tenant_id, category_id, parent_category_id, name, created_by_action_invocation_id, created_by_principal_id)
    values ($1, $2, $3, 'Category', gen_random_uuid(), gen_random_uuid())`,
    [tenant, category, parent],
  );

const assignCategory = (admin: Client, tenant: string, product: string, category: string) =>
  admin.unsafe(
    `insert into catalog.product_category_assignments
    (tenant_id, product_id, category_id, assigned_by_action_invocation_id, assigned_by_principal_id)
    values ($1, $2, $3, gen_random_uuid(), gen_random_uuid())`,
    [tenant, product, category],
  );

interface GrantTarget {
  readonly attributeDefinitionId?: string;
  readonly field: string;
  readonly language?: string;
  readonly memberVariantId: string | null;
  readonly resourceId: string;
  readonly resourceType: string;
  readonly use: string;
}

/** One authored grant head and its first GRANTED decision, in the one commit the head guards require. */
const addGrant = Effect.fn('CatalogSearchSourcePostgres.addGrant')(function* addGrant(
  admin: Client,
  tenant: string,
  target: GrantTarget,
  effectiveFrom = pastInstant,
  effectiveTo: string | null = null,
) {
  const grant = yield* uuid;
  yield* admin.withTransaction(
    Effect.all(
      [
        admin.unsafe(
          `insert into catalog.discovery_field_grants
          (tenant_id, grant_id, scope, field, resource_type, resource_id, member_variant_id, "use", attribute_definition_id, language, current_revision)
          values ($1, $2, 'B2C_GUEST_DISCOVERY', $3, $4, $5, $6, $7, $8, $9, 1)`,
          [
            tenant,
            grant,
            target.field,
            target.resourceType,
            target.resourceId,
            target.memberVariantId,
            target.use,
            target.attributeDefinitionId ?? null,
            target.language ?? null,
          ],
        ),
        admin.unsafe(
          `insert into catalog.discovery_field_grant_revisions
          (tenant_id, grant_id, revision, state, effective_from, effective_to, reason, evidence_refs, action_invocation_id, acting_principal_id)
          values ($1, $2, 1, 'GRANTED', $3::timestamptz, $4::timestamptz, 'Search source proof', array[]::text[], gen_random_uuid(), gen_random_uuid())`,
          [tenant, grant, effectiveFrom, effectiveTo],
        ),
      ],
      inOrder,
    ),
  );
  return grant;
});

const revokeGrant = (admin: Client, tenant: string, grant: string) =>
  admin.withTransaction(
    Effect.all(
      [
        admin.unsafe(
          `update catalog.discovery_field_grants set current_revision = 2
          where tenant_id = $1 and grant_id = $2 and current_revision = 1`,
          [tenant, grant],
        ),
        admin.unsafe(
          `insert into catalog.discovery_field_grant_revisions
          (tenant_id, grant_id, revision, state, effective_from, reason, evidence_refs, action_invocation_id, acting_principal_id)
          values ($1, $2, 2, 'REVOKED', $3::timestamptz, 'Withdraw publication', array[]::text[], gen_random_uuid(), gen_random_uuid())`,
          [tenant, grant, pastInstant],
        ),
      ],
      inOrder,
    ),
  );

const categoryGrant = (category: string): GrantTarget => ({
  field: 'CATEGORY_IDENTITY',
  memberVariantId: null,
  resourceId: category,
  resourceType: categoryType,
  use: display,
});

const variantGrant = (field: 'SKU' | 'VARIANT_IDENTITY', variant: string, use: string): GrantTarget => ({
  field,
  memberVariantId: variant,
  resourceId: variant,
  resourceType: variantType,
  use,
});

/** A granted category under an optional parent. */
const addGrantedCategory = Effect.fn('CatalogSearchSourcePostgres.addGrantedCategory')(function* addGrantedCategory(
  admin: Client,
  tenant: string,
  parent: string | null,
) {
  const category = yield* uuid;
  yield* addCategory(admin, tenant, category, parent);
  yield* addGrant(admin, tenant, categoryGrant(category));
  return category;
});

/** The single recorded member of a Product without axes, complete with its revision. */
const addVariant = Effect.fn('CatalogSearchSourcePostgres.addVariant')(function* addVariant(
  admin: Client,
  tenant: string,
  product: string,
) {
  const variant = yield* uuid;
  const combinationKey = recordedVariantCombinationKey([], tenant);
  yield* admin.unsafe(
    `insert into catalog.product_variant_axis_events
    (tenant_id,product_id,axis_revision,attribute_definition_ids,attribute_definition_revisions,reason,evidence_refs,action_invocation_id,acting_principal_id)
    values ($1,$2,1,array[]::uuid[],array[]::integer[],'Initial axes',array[]::text[],gen_random_uuid(),gen_random_uuid())`,
    [tenant, product],
  );
  yield* admin.unsafe(
    `insert into catalog.product_variants
    (tenant_id,product_id,variant_id,lifecycle_state,combination_key,combination_axis_revision,created_by_action_invocation_id,created_by_principal_id)
    values ($1,$2,$3,'ACTIVE',$4,1,gen_random_uuid(),gen_random_uuid())`,
    [tenant, product, variant, combinationKey],
  );
  yield* admin.unsafe(
    `insert into catalog.product_variant_revisions
    (tenant_id,product_id,variant_id,revision,lifecycle_state,combination_key,combination_axis_revision,change_kind,reason,evidence_refs,action_invocation_id,acting_principal_id)
    values ($1,$2,$3,1,'ACTIVE',$4,1,'CREATED','Initial variant',array[]::text[],gen_random_uuid(),gen_random_uuid())`,
    [tenant, product, variant, combinationKey],
  );
  return variant;
});

/** A selectable Package Option whose second content revision takes effect at `edge`. */
const addOption = Effect.fn('CatalogSearchSourcePostgres.addOption')(function* addOption(
  admin: Client,
  tenant: string,
  product: string,
  variant: string,
  edge: string,
  owner?: { readonly currentRevision: number; readonly unitId: string },
) {
  const unit = owner?.unitId ?? (yield* uuid);
  const definition = yield* uuid;
  if (owner === undefined) {
    yield* admin.unsafe(
      `insert into catalog.product_units
    (tenant_id,unit_id,code,label,lifecycle_state,current_rule_revision) values ($1,$2,'box','Box','ACTIVE',1)`,
      [tenant, unit],
    );
  }
  yield* admin.unsafe(
    `insert into catalog.package_definitions
    (tenant_id,product_id,variant_id,package_definition_id,lifecycle_state,option_state,current_option_revision,current_revision,created_by_action_invocation_id,created_by_principal_id)
    values ($1,$2,$3,$4,'ACTIVE','ACTIVE',1,$5,gen_random_uuid(),gen_random_uuid())`,
    [tenant, product, variant, definition, owner?.currentRevision ?? 1],
  );
  yield* admin.unsafe(
    `insert into catalog.package_content_revisions
    (tenant_id,product_id,variant_id,package_definition_id,revision,lifecycle_state,amount,unit_resource_type,unit_resource_id,effective_at,reason,evidence_refs,action_invocation_id,acting_principal_id)
    select $1,$2,$3,$4,revision,'ACTIVE',1,'commerce.catalog.product-unit',$5,effective_at,
      'Option content',array['evidence'],gen_random_uuid(),gen_random_uuid()
    from (values (1,$6::timestamptz),(2,$7::timestamptz)) as history(revision,effective_at)`,
    [tenant, product, variant, definition, unit, pastInstant, edge],
  );
  yield* admin.unsafe(
    `insert into catalog.package_option_role_revisions
    (tenant_id,product_id,variant_id,package_definition_id,revision,content_revision,state,independently_requested,loose_units_substitutable,effective_at,validation_reason,evidence_refs,action_invocation_id,acting_principal_id)
    values ($1,$2,$3,$4,1,1,'ACTIVE',true,false,$5,'Initial role',array['evidence'],gen_random_uuid(),gen_random_uuid())`,
    [tenant, product, variant, definition, pastInstant],
  );
  return definition;
});

const renameProduct = (admin: Client, product: string, name: string) =>
  admin.unsafe('update catalog.products set name=$2 where product_id=$1', [product, name]);

interface SkuRevision {
  readonly code: string;
  readonly kind: 'ASSIGN' | 'CORRECT' | 'RENAME';
  readonly number: number;
  readonly product: string;
  readonly state: 'CURRENT' | 'HISTORICAL';
  readonly variant: string;
}

const reserveSku = (admin: Client, tenant: string, revision: SkuRevision) =>
  admin.unsafe(
    `insert into catalog.commercial_sku_reservations
    (tenant_id,normalized_code,display_code,product_id,variant_id,state,current_revision)
    values ($1,$2,$2,$3,$4,$5,$6)`,
    [tenant, revision.code, revision.product, revision.variant, revision.state, revision.number],
  );

const reviseSku = (admin: Client, tenant: string, revision: SkuRevision) =>
  admin.unsafe(
    `insert into catalog.commercial_sku_assignment_revisions
    (tenant_id,normalized_code,revision,display_code,product_id,variant_id,state,change_kind,reason,evidence_refs,effective_at,action_invocation_id,acting_principal_id)
    values ($1,$2,$3,$2,$4,$5,$6,$7,'Code history',array['evidence'],clock_timestamp(),gen_random_uuid(),gen_random_uuid())`,
    [tenant, revision.code, revision.number, revision.product, revision.variant, revision.state, revision.kind],
  );

const moveReservation = (admin: Client, tenant: string, revision: SkuRevision) =>
  admin.unsafe(
    `update catalog.commercial_sku_reservations
    set product_id=$3, variant_id=$4, state=$5, current_revision=$6 where tenant_id=$1 and normalized_code=$2`,
    [tenant, revision.code, revision.product, revision.variant, revision.state, revision.number],
  );

/** A new code: its reservation and ASSIGN revision, as the SKU owner writes them. */
const assignSku = (admin: Client, tenant: string, code: string, product: string, variant: string) => {
  const revision: SkuRevision = { code, kind: 'ASSIGN', number: 1, product, state: 'CURRENT', variant };
  return admin.withTransaction(
    Effect.all([reserveSku(admin, tenant, revision), reviseSku(admin, tenant, revision)], inOrder),
  );
};

/** RENAME as the SKU owner writes it: the new code is reserved first, then the old one is retained. */
const renameSku = (admin: Client, tenant: string, from: SkuRevision, to: string) => {
  const retained: SkuRevision = { ...from, kind: 'RENAME', number: from.number + 1, state: 'HISTORICAL' };
  const renamed: SkuRevision = { ...from, code: to, kind: 'RENAME', number: 1, state: 'CURRENT' };
  return admin.withTransaction(
    Effect.all(
      [
        reserveSku(admin, tenant, { ...renamed, state: 'HISTORICAL' }),
        moveReservation(admin, tenant, retained),
        moveReservation(admin, tenant, renamed),
        reviseSku(admin, tenant, retained),
        reviseSku(admin, tenant, renamed),
      ],
      inOrder,
    ),
  );
};

// ---------------------------------------------------------------------------------------------
// Runtime reads and their Effect-native readings

const refOf = (tenantId: string, resourceId: string): CatalogSearchProductRef => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: productType,
  tenantId,
});

const source = (executor: Executor, request: CatalogSearchSourceRequest) => readCatalogSearchSource(executor, request);

const classify = (executor: Executor, request: DiscoveryClassificationsRequest) =>
  discoveryClassificationsForScope(executor).pipe(Effect.flatMap(({ answer }) => answer(request)));

const clockBasis = (executor: Executor, tenantId: string) =>
  readCatalogSearchBasis(executor, { at: 'CLOCK', locale, tenantId });

const currentness = (executor: Executor, expectedBasis: CatalogSearchBasis) =>
  readCatalogSearchCurrentness(executor, { expectedBasis, tenantId: executor.scope.tenantId });

const impactsSince = (executor: Executor, basis: CatalogSearchBasis) =>
  readCatalogSearchImpacts(executor, { afterImpactSeq: firstImpact, basis, limit: 30 });

const rootPage = (executor: Executor) => source(executor, { _tag: 'ROOT', limit: 30, locale });

type Answer = CatalogSearchCurrentnessResponse | CatalogSearchSourceResponse | DiscoveryClassificationsResponse;

/** The owner's answer kind, read exhaustively from its tagged vocabulary. */
const answerOf = (answer: Answer) =>
  Match.value(answer).pipe(
    Match.tag('COVERED', () => 'covered'),
    Match.tag('CURRENT', () => 'current'),
    Match.tag('FENCE_OBSERVED', () => 'fence observed'),
    Match.tag('IMPACTED', () => 'impacted'),
    Match.tag('IMPACTS', () => 'impacts'),
    Match.tag('NOT_COVERED', () => 'not covered'),
    Match.tag('OBSERVED', () => 'observed'),
    Match.tag('PAGE', () => 'page'),
    Match.tag('PARTS', () => 'parts'),
    Match.tag('REBUILD', () => 'rebuild'),
    Match.tag('REFS', () => 'refs'),
    Match.tag('RESTART', () => 'restart'),
    Match.tag('STALE', () => 'stale'),
    Match.tag('UNAVAILABLE', () => 'unavailable'),
    Match.exhaustive,
  );

const rowOf = (row: CatalogSearchSourceRow | undefined) =>
  Match.value(row).pipe(
    Match.tag('CANDIDATE', () => 'candidate'),
    Match.tag('NOT_CANDIDATE', ({ reason }) => `omitted ${reason}`),
    Match.tag('NOT_FOUND', () => 'not found'),
    Match.tag('OVERSIZE', () => 'oversize'),
    Match.orElse(() => expect.unreachable('Expected a row')),
  );

const pageOf = (response: CatalogSearchSourceResponse) =>
  Match.value(response).pipe(
    Match.tag('PAGE', (page) => page),
    Match.orElse(() => expect.unreachable('Expected a PAGE')),
  );
type Page = ReturnType<typeof pageOf>;
const refsOf = (response: CatalogSearchSourceResponse) =>
  Match.value(response).pipe(
    Match.tag('REFS', ({ rows }) => rows),
    Match.orElse(() => expect.unreachable('Expected REFS')),
  );
const receiptOf = (response: CatalogSearchSourceResponse) =>
  Match.value(response).pipe(
    Match.tag('IMPACTS', (receipt) => receipt),
    Match.orElse(() => expect.unreachable('Expected IMPACTS')),
  );
const restartOf = (response: CatalogSearchSourceResponse) =>
  Match.value(response).pipe(
    Match.tag('RESTART', ({ currentBasis }) => currentBasis),
    Match.orElse(() => expect.unreachable('Expected a RESTART')),
  );
const candidateOf = (row: CatalogSearchSourceRow | undefined) =>
  Match.value(row).pipe(
    Match.tag('CANDIDATE', (candidate) => candidate),
    Match.orElse(() => expect.unreachable('Expected a CANDIDATE row')),
  );
const observedOf = (response: DiscoveryClassificationsResponse) =>
  Match.value(response).pipe(
    Match.tag('OBSERVED', ({ observations }) => observations),
    Match.orElse(() => expect.unreachable('Expected OBSERVED')),
  );
const impactedOf = (response: DiscoveryClassificationsResponse) =>
  Match.value(response).pipe(
    Match.tag('IMPACTED', ({ productRefs }) => productRefs),
    Match.orElse(() => expect.unreachable('Expected IMPACTED')),
  );
const impactedSince = (executor: Executor, previousBasis: CatalogSearchBasis) =>
  clockBasis(executor, executor.scope.tenantId).pipe(
    Effect.flatMap((basis) =>
      classify(executor, { _tag: 'IMPACTED', basis, previousBasis }).pipe(Effect.map((answer) => ({ answer, basis }))),
    ),
  );

const cursorOf = (page: Page) =>
  Match.value(page.position).pipe(
    Match.tag('MORE', ({ cursor }) => cursor),
    Match.orElse(() => expect.unreachable('Expected a continuation')),
  );
const positionOf = (page: Page) =>
  Match.value(page.position).pipe(
    Match.tag('MORE', () => 'more'),
    Match.tag('SUFFIX_EXHAUSTED', () => 'exhausted'),
    Match.exhaustive,
  );
const intervalOf = (page: Page) =>
  Match.value(page.interval).pipe(
    Match.tag('AFTER', ({ afterProductId, throughProductId }) => ({
      afterProductId,
      throughProductId: throughProductId ?? null,
    })),
    Match.tag('ROOT', ({ throughProductId }) => ({ afterProductId: null, throughProductId: throughProductId ?? null })),
    Match.exhaustive,
  );
const impactNamesOf = (response: CatalogSearchSourceResponse) => {
  const receipt = receiptOf(response);
  return {
    impacts: receipt.impacts.map((impact) =>
      Match.value(impact).pipe(
        Match.tag('PRODUCT', ({ productRef }) => productRef.resourceId),
        Match.tag('SHARED_KEYED', ({ productRefs }) => productRefs.map(({ resourceId }) => resourceId).join(' ')),
        Match.tag('SHARED_FAMILY', () => 'shared family'),
        Match.exhaustive,
      ),
    ),
    position: Match.value(receipt.position).pipe(
      Match.tag('MORE', () => 'more'),
      Match.tag('WATERMARK_REACHED', () => 'watermark'),
      Match.exhaustive,
    ),
  };
};
const rootInterval = (ids: readonly string[]) => {
  const last = ids.at(-1);
  return last === undefined ? ({ _tag: 'ROOT' } as const) : ({ _tag: 'ROOT', throughProductId: last } as const);
};

interface CategoryIdentity {
  readonly resourceId: string;
}
interface ClassificationPath {
  readonly ancestorRef: CategoryIdentity;
  readonly viaDirectCategories: readonly CategoryIdentity[];
}
interface OwnerClassificationFacts {
  readonly ancestors: readonly ClassificationPath[];
  readonly directCategories: readonly CategoryIdentity[];
  readonly revision: { readonly assignments: number; readonly hierarchy: number };
}

const identities = (refs: readonly CategoryIdentity[]) => refs.map(({ resourceId }) => resourceId).toSorted();
const paths = (ancestors: readonly ClassificationPath[]) =>
  ancestors
    .map(
      ({ ancestorRef, viaDirectCategories }) =>
        `${ancestorRef.resourceId}<${identities(viaDirectCategories).join(',')}`,
    )
    .toSorted();
/** Category paths of the owner's classification read, comparable with the public view. */
const ownerCategories = ({ ancestors, directCategories, revision }: OwnerClassificationFacts) => ({
  ancestors: paths(ancestors),
  direct: identities(directCategories),
  revision,
});
/** Category paths a published row carries; it names no tenant-wide revision. */
const publicCategories = ({ ancestors, direct }: CatalogSearchPublicClassification) => ({
  ancestors: paths(ancestors),
  direct: identities(direct.map(({ categoryRef }) => categoryRef)),
});

/** The existing single-Product classification read of Catalog. */
const singleProductCategories = (executor: Executor, scope: OperationalScope, productId: string) =>
  assortmentProductClassificationV1SourceForScope(executor, scope)
    .read(productId)
    .pipe(
      Effect.map((facts) =>
        Option.match(facts, {
          onNone: () => expect.unreachable('Expected the owner classification'),
          onSome: ownerCategories,
        }),
      ),
    );

interface RecordedStatement {
  readonly params: readonly unknown[];
  readonly sql: string;
}

/** Runs `self` with a statement transformer that records every statement it sends, unchanged. */
const recorded = <Value, Failure, Requirements>(self: Effect.Effect<Value, Failure, Requirements>) =>
  Effect.gen(function* recordStatements() {
    const log = yield* Ref.make<readonly RecordedStatement[]>([]);
    const value = yield* Effect.provideService(self, Statement.CurrentTransformer, (statement) => {
      const [text, params] = statement.compile();
      return Ref.update(log, (list) => [...list, { params, sql: text }]).pipe(Effect.as(statement));
    });
    return { statements: yield* Ref.get(log), value };
  });

type LabelRevision = readonly [label: string, state: 'APPROVED' | 'RETIRED'];

/** A Category label head whose current decision is the last of `revisions`; answers its id. */
const addCategoryLabel = (
  admin: Client,
  tenant: string,
  categoryId: string,
  revisions: readonly LabelRevision[],
  labelLocale = locale,
) =>
  admin.withTransaction(
    Effect.gen(function* addLabel() {
      const labelId = yield* uuid;
      yield* admin.unsafe(
        `insert into catalog.discovery_localized_labels
          (tenant_id, label_id, resource_type, resource_id, locale, current_revision)
          values ($1, $2, $3, $4, $5, 1)`,
        [tenant, labelId, categoryType, categoryId, labelLocale],
      );
      for (const [index, [label, state]] of revisions.entries()) {
        yield* admin.unsafe(
          `insert into catalog.discovery_localized_label_revisions
            (tenant_id, label_id, revision, label, state, reason, action_invocation_id, acting_principal_id)
            values ($1, $2, $3, $4, $5, 'Search source proof', gen_random_uuid(), gen_random_uuid())`,
          [tenant, labelId, index + 1, label, state],
        );
      }
      // A head is created at its first decision and advanced to its latest in the same commit.
      if (revisions.length > 1) {
        yield* admin.unsafe(
          `update catalog.discovery_localized_labels set current_revision = $3 where tenant_id = $1 and label_id = $2`,
          [tenant, labelId, revisions.length],
        );
      }
      return labelId;
    }),
  );

/** A later APPROVED decision `revision` of an existing label head, which the head advances to in the same commit. */
const approveCategoryLabel = (admin: Client, tenant: string, labelId: string, revision: number, label: string) =>
  admin.withTransaction(
    Effect.all(
      [
        admin.unsafe(
          `insert into catalog.discovery_localized_label_revisions
            (tenant_id, label_id, revision, label, state, reason, action_invocation_id, acting_principal_id)
            values ($1, $2, $3, $4, 'APPROVED', 'Search source proof', gen_random_uuid(), gen_random_uuid())`,
          [tenant, labelId, revision, label],
        ),
        admin.unsafe(
          `update catalog.discovery_localized_labels set current_revision = $3 where tenant_id = $1 and label_id = $2`,
          [tenant, labelId, revision],
        ),
      ],
      inOrder,
    ),
  );

const CategoryOmissionSchema = Schema.Literals([
  'identity',
  'display',
  'match',
  'future-match',
  'wrong-language',
  'none',
]);
type CategoryOmission = typeof CategoryOmissionSchema.Type;

/** A Category with a label head and every public grant but the one `omit` names. */
const seedPublicCategory = Effect.fn('CatalogSearchSourcePostgres.seedPublicCategory')(function* seedPublicCategory(
  admin: Client,
  tenant: string,
  title: string,
  omit: CategoryOmission,
  revisions: readonly LabelRevision[] = [[title, 'APPROVED']],
) {
  const id = yield* uuid;
  yield* addCategory(admin, tenant, id, null);
  yield* addCategoryLabel(admin, tenant, id, revisions);
  if (omit !== 'identity') {
    yield* addGrant(admin, tenant, categoryGrant(id));
  }
  const label = { ...categoryGrant(id), field: 'CATEGORY_LABEL', language: locale };
  if (omit !== 'display') {
    yield* addGrant(admin, tenant, label);
  }
  if (omit !== 'match') {
    yield* addGrant(
      admin,
      tenant,
      { ...label, language: omit === 'wrong-language' ? 'en' : locale, use: 'MATCH' },
      omit === 'future-match' ? '2099-01-01T00:00:00Z' : pastInstant,
    );
  }
  return id;
});

const keyedCategoryImpactsScenario = Effect.gen(function* keyedCategoryImpacts() {
  const { admin, principalId, runtime } = yield* setup();
  const tenant = yield* uuid;
  const scope = scopeFor(tenant, principalId);
  const [parent, child, sibling] = [yield* uuid, yield* uuid, yield* uuid];
  const [direct, descendant, other] = [yield* uuid, yield* uuid, yield* uuid];
  yield* addClassificationFence(admin, tenant);
  yield* addCategory(admin, tenant, parent, null);
  yield* addCategory(admin, tenant, child, parent);
  yield* addCategory(admin, tenant, sibling, null);
  yield* Effect.forEach([direct, descendant, other], (id) => addTitledProduct(admin, tenant, id, 'Product'), inOrder);
  yield* assignCategory(admin, tenant, direct, parent);
  yield* assignCategory(admin, tenant, descendant, child);
  yield* assignCategory(admin, tenant, other, sibling);

  const basis = inTenant(runtime, scope, (tx) => clockBasis(tx, tenant));
  // Each distinct entry name once: a grant or label writes its head and its revision as two markers.
  const namesSince = (before: CatalogSearchBasis) =>
    inTenant(runtime, scope, (tx) => impactsSince(tx, before)).pipe(
      Effect.map((response) => {
        const { impacts, position } = impactNamesOf(response);
        expect(position).toBe('watermark');
        return [...new Set(impacts)].toSorted();
      }),
    );
  const subtree = [direct, descendant].toSorted().join(' ');
  // Assortment's IMPACTED check resolves the same markers with the same subtree walk.
  const impactedIdsSince = (before: CatalogSearchBasis) =>
    inTenant(runtime, scope, (tx) => impactedSince(tx, before)).pipe(
      Effect.map(({ answer }) => impactedOf(answer).map(({ resourceId }) => resourceId)),
    );

  // A public authority change of a Category names exactly the Products assigned in its subtree.
  const beforeGrant = yield* basis;
  const parentGrant = yield* addGrant(admin, tenant, categoryGrant(parent));
  expect(yield* namesSince(beforeGrant)).toEqual([subtree]);
  expect(yield* impactedIdsSince(beforeGrant)).toEqual([direct, descendant].toSorted());
  const beforeLabel = yield* basis;
  yield* addCategoryLabel(admin, tenant, child, [['Public', 'APPROVED']]);
  expect(yield* namesSince(beforeLabel)).toEqual([descendant]);
  expect(yield* impactedIdsSince(beforeLabel)).toEqual([descendant]);
  const beforeRevocation = yield* basis;
  yield* revokeGrant(admin, tenant, parentGrant);
  expect(yield* namesSince(beforeRevocation)).toEqual([subtree]);
  expect(yield* impactedIdsSince(beforeRevocation)).toEqual([direct, descendant].toSorted());
  // Both reads span several markers at once and never reach the sibling root's Product.
  expect(yield* impactedIdsSince(beforeGrant)).toEqual([direct, descendant].toSorted());
  // A Category without Products names none, and says so.
  const empty = yield* uuid;
  yield* addCategory(admin, tenant, empty, null);
  const beforeEmpty = yield* basis;
  yield* addGrant(admin, tenant, categoryGrant(empty));
  expect(yield* namesSince(beforeEmpty)).toEqual(['']);
  expect(yield* impactedIdsSince(beforeEmpty)).toEqual([]);

  // A rename also moves the tenant classification counters the Guest coverage seal is stamped with: unbounded.
  const bumpHierarchy = admin.unsafe(
    `update catalog.product_category_hierarchy_revisions set hierarchy_revision = hierarchy_revision + 1
        where tenant_id = $1`,
    [tenant],
  );
  const rename = admin.unsafe(
    `update catalog.product_categories set name = 'Renamed', current_revision = 2
        where tenant_id = $1 and category_id = $2`,
    [tenant, child],
  );
  const beforeRename = yield* basis;
  yield* admin.withTransaction(Effect.all([rename, bumpHierarchy], inOrder));
  expect(yield* namesSince(beforeRename)).toEqual([descendant, 'shared family'].toSorted());
  const renamed = yield* inTenant(runtime, scope, (tx) => impactedSince(tx, beforeRename));
  expect(answerOf(renamed.answer)).toBe('rebuild');
});

// ---------------------------------------------------------------------------------------------
// The classification digest moves if and only if the Product's own public classification does

/** The candidates of the Tenant's first page, by Product id. */
const candidatesById = (runtime: Runtime, scope: OperationalScope) =>
  inTenant(runtime, scope, rootPage).pipe(
    Effect.map(
      (response) =>
        new Map(
          pageOf(response).rows.map((row) => {
            const candidate = candidateOf(row);
            return [candidate.productRef.resourceId, candidate] as const;
          }),
        ),
    ),
  );
type CandidatesById = Effect.Success<ReturnType<typeof candidatesById>>;

/**
 * The Products whose classification digest differs between two reads of the same Products. Every other candidate
 * is byte-identical, its document digest included: nothing but the classification moved them.
 */
const digestMoved = (before: CandidatesById, after: CandidatesById) => {
  const ids = [...before.keys()];
  expect([...after.keys()]).toEqual(ids);
  const moved = ids.filter(
    (id) => before.get(id)?.vector.classification.digest !== after.get(id)?.vector.classification.digest,
  );
  const rewritten = ids.filter((id) => JSON.stringify(before.get(id)) !== JSON.stringify(after.get(id)));
  expect(rewritten).toEqual(moved);
  return moved;
};

/** The direct Categories through which a Product reaches `ancestorId`, one sorted list per published entry. */
const viaOf = (candidates: CandidatesById, product: string, ancestorId: string) =>
  candidates
    .get(product)
    ?.categories.ancestors.filter(({ ancestorRef }) => ancestorRef.resourceId === ancestorId)
    .map(({ viaDirectCategories }) => viaDirectCategories.map(({ resourceId }) => resourceId).toSorted());

type CategoryWriteOutcome = CategoryAssignmentOutcome | CategoryMutationOutcome;

/** What a Catalog owner Category write did, read exhaustively from its tagged vocabulary. */
const categoryWriteOf = (outcome: CategoryWriteOutcome) =>
  Match.value(outcome).pipe(
    Match.tag(
      'added',
      'created',
      'moved',
      'reactivated',
      'removed',
      'renamed',
      'retired',
      'unchanged',
      ({ _tag }) => _tag,
    ),
    Match.tag(
      'hierarchy_conflict',
      'lifecycle_conflict',
      'not_found',
      'reference_conflict',
      'revision_conflict',
      ({ reason }) => `refused: ${reason}`,
    ),
    Match.exhaustive,
  );

/** One Category write of Catalog's own persistence in the Tenant's runtime scope, as the staff Action makes it. */
const categoryOwnerWrite = <E>(
  runtime: Runtime,
  scope: OperationalScope,
  write: (
    categories: CategoryPersistence,
    base: CategoryWriteBase,
  ) => Effect.Effect<CategoryWriteOutcome, E, CoreSearchStaffWriters>,
) =>
  uuid.pipe(
    Effect.flatMap((actionInvocationId) =>
      inTenant(runtime, scope, (transaction) =>
        categoryPersistenceForScope(transaction, scope).pipe(
          Effect.flatMap((categories) =>
            write(categories, {
              actionInvocationId,
              principalId: scope.principalId,
              reason: 'Classification digest proof',
              tenantId: scope.tenantId,
            }),
          ),
          withUnrecordedStaffWrites,
        ),
      ),
    ),
    Effect.map(categoryWriteOf),
  );
interface CategoryWriteBase {
  readonly actionInvocationId: string;
  readonly principalId: string;
  readonly reason: string;
  readonly tenantId: string;
}

/** A Category public by its identity grant under `parent`. */
const addPublicCategory = Effect.fn('CatalogSearchSourcePostgres.addPublicCategory')(function* addPublicCategory(
  admin: Client,
  tenant: string,
  parent: string | null,
) {
  const category = yield* uuid;
  yield* addCategory(admin, tenant, category, parent);
  yield* addGrant(admin, tenant, categoryGrant(category));
  return category;
});

/** `count` titled Products of a fresh Tenant with its classification fence, in ascending id order. */
const digestTenant = Effect.fn('CatalogSearchSourcePostgres.digestTenant')(function* digestTenant(count: number) {
  const { admin, principalId, runtime } = yield* setup();
  const tenant = yield* uuid;
  const scope = scopeFor(tenant, principalId);
  yield* addClassificationFence(admin, tenant);
  const products = (yield* Effect.forEach(Array.from({ length: count }), () => uuid, oneByOne)).toSorted();
  yield* Effect.forEach(products, (id) => addTitledProduct(admin, tenant, id, 'Product'), inOrder);
  return { admin, products, runtime, scope, tenant };
});

const uuidArray = (ids: readonly string[] | null) =>
  ids === null
    ? sql`null::uuid[]`
    : sql`array[${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )}]::uuid[]`;

/** Tuples one transaction has read so far from `relations` and their indexes, from its own statistics counters. */
const tuplesReadFrom = (relations: readonly string[]) => {
  const named = relations.map((relation) => `'${relation}'`).join(', ');
  return sql.raw(`select coalesce(sum(pg_stat_get_xact_tuples_returned(r.oid)), 0)::integer as value
    from (select c.oid from pg_class c where c.oid = any(array[${named}]::regclass[])
      union all select i.indexrelid from pg_index i where i.indrelid = any(array[${named}]::regclass[])) r`);
};

/**
 * The one-column answer of `statement`, run as the runtime role of `scope`, and the tuples it read from `relations`.
 * Index reads joined by nested loops, as a large Tenant's are planned: the tiny tables of a test would otherwise be
 * scanned or hashed whole whatever the function asks for.
 */
const readsOf = (
  runtime: Runtime,
  scope: OperationalScope,
  relations: readonly string[],
  statement: ReturnType<typeof sql>,
) =>
  runtime.transaction((transaction) =>
    Effect.gen(function* measuredRead() {
      yield* installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([]));
      for (const setting of ['enable_seqscan', 'enable_hashjoin', 'enable_mergejoin']) {
        yield* transaction.execute(sql.raw(`set local ${setting} = off`), 'objects');
      }
      const tuplesSoFar = transaction.execute<{ value: number }>(tuplesReadFrom(relations), 'objects');
      const [before] = yield* tuplesSoFar;
      const [row] = yield* transaction.execute<{ value: unknown }>(statement, 'objects');
      const [after] = yield* tuplesSoFar;
      return { tuples: (after?.value ?? Number.NaN) - (before?.value ?? Number.NaN), value: row?.value };
    }),
  );

/** What PostgreSQL said when it refused a statement, as the driver keeps it in the SqlError's cause chain. */
const PostgresRefusalSchema = Schema.Struct({
  code: Schema.String.check(Schema.isPattern(/^[0-9A-Z]{5}$/u)),
  column: Schema.optional(Schema.String),
  constraint: Schema.optional(Schema.String),
  dataType: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
  hint: Schema.optional(Schema.String),
  message: Schema.String,
  position: Schema.optional(Schema.String),
  routine: Schema.optional(Schema.String),
  table: Schema.optional(Schema.String),
  where: Schema.optional(Schema.String),
});
const CauseLinkSchema = Schema.Struct({
  cause: Schema.optionalKey(Schema.Unknown),
  reason: Schema.optionalKey(Schema.Unknown),
});

/**
 * `effect`, failing with the step and PostgreSQL's own code and words when PostgreSQL refuses one of its statements;
 * the SqlError alone prints only "PgConnection: Query failed". Other failures pass through unchanged.
 */
const step =
  (name: string) =>
  <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
    effect.pipe(
      Effect.mapError((failure) => {
        let cursor: unknown = failure;
        for (let depth = 0; depth < 6; depth += 1) {
          const refusal = Schema.decodeUnknownOption(PostgresRefusalSchema)(cursor);
          if (Option.isSome(refusal)) {
            const { code, message, ...context } = refusal.value;
            const said = Object.entries(context).flatMap(([field, value]) =>
              value === undefined ? [] : [`${field}: ${value}`],
            );
            return new Cause.UnknownError(failure, [`${name}: PostgreSQL ${code} ${message}`, ...said].join('\n  '));
          }
          const link = Schema.decodeUnknownOption(CauseLinkSchema)(cursor);
          if (Option.isNone(link)) {
            break;
          }
          cursor = link.value.cause ?? link.value.reason;
        }
        return failure;
      }),
    );

/** The planner settings a measured read runs with. */
const PlannerSchema = Schema.Literals(['forced index plans', "the planner's own settings"]);
type Planner = typeof PlannerSchema.Type;

/** `readsOf` with the planner's own settings instead of forced index plans. */
const readsWith = (
  planner: Planner,
  runtime: Runtime,
  scope: OperationalScope,
  relations: readonly string[],
  statement: ReturnType<typeof sql>,
) =>
  planner === 'forced index plans'
    ? readsOf(runtime, scope, relations, statement)
    : runtime.transaction((transaction) =>
        Effect.gen(function* measuredDefaultRead() {
          yield* installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([]));
          const tuplesSoFar = transaction.execute<{ value: number }>(tuplesReadFrom(relations), 'objects');
          const [before] = yield* tuplesSoFar;
          const [row] = yield* transaction.execute<{ value: unknown }>(statement, 'objects');
          const [after] = yield* tuplesSoFar;
          return { tuples: (after?.value ?? Number.NaN) - (before?.value ?? Number.NaN), value: row?.value };
        }),
      );

const populationTables = [
  'catalog.product_categories',
  'catalog.discovery_localized_labels',
  'catalog.discovery_localized_label_revisions',
  'catalog.discovery_field_grants',
  'catalog.discovery_field_grant_revisions',
];

/**
 * A Tenant of realistic size in one statement each: `count` public Categories, each with its label head, its
 * approved revision and its three granted public uses, and `count` granted Product titles, every decision effective
 * since `pastInstant`. Analysed afterwards, so the planner plans for this size.
 */
const populate = Effect.fn('CatalogSearchSourcePostgres.populate')(function* populate(
  admin: Client,
  tenant: string,
  count: number,
) {
  yield* admin
    .withTransaction(
      admin.unsafe(
        `with category as (
        insert into catalog.product_categories
          (tenant_id, category_id, parent_category_id, name, created_by_action_invocation_id, created_by_principal_id)
        select $1, gen_random_uuid(), null, 'Kategorie ' || n, gen_random_uuid(), gen_random_uuid()
        from generate_series(1, $2::integer) as n
        returning category_id
      ), label as (
        insert into catalog.discovery_localized_labels (tenant_id, label_id, resource_type, resource_id, locale, current_revision)
        select $1, gen_random_uuid(), $3, category.category_id, $4, 1 from category
        returning label_id
      ), label_revision as (
        insert into catalog.discovery_localized_label_revisions
          (tenant_id, label_id, revision, label, state, reason, action_invocation_id, acting_principal_id)
        select $1, label.label_id, 1, 'Kategorie', 'APPROVED', 'Search source proof', gen_random_uuid(), gen_random_uuid()
        from label
      ), granted as (
        insert into catalog.discovery_field_grants
          (tenant_id, grant_id, scope, field, resource_type, resource_id, member_variant_id, "use", attribute_definition_id, language, current_revision)
        select $1, gen_random_uuid(), 'B2C_GUEST_DISCOVERY', public_use.field, $3, category.category_id, null::uuid,
          public_use."use", null::uuid, public_use.language, 1
        from category cross join (values ('CATEGORY_IDENTITY', 'DISPLAY', null::text), ('CATEGORY_LABEL', 'DISPLAY', $4::text),
          ('CATEGORY_LABEL', 'MATCH', $4::text)) as public_use(field, "use", language)
        union all
        -- A union resolves an all-untyped column as text, which no uuid column accepts: the null ids carry their type.
        select $1, gen_random_uuid(), 'B2C_GUEST_DISCOVERY', 'PRODUCT_TITLE', $5, gen_random_uuid(), null::uuid, 'DISPLAY',
          null::uuid, null::text, 1
        from generate_series(1, $2::integer)
        returning grant_id
      )
      insert into catalog.discovery_field_grant_revisions
        (tenant_id, grant_id, revision, state, effective_from, reason, evidence_refs, action_invocation_id, acting_principal_id)
      select $1, granted.grant_id, 1, 'GRANTED', $6::timestamptz, 'Search source proof', array[]::text[],
        gen_random_uuid(), gen_random_uuid()
      from granted`,
        [tenant, count, categoryType, locale, productType, pastInstant],
      ),
    )
    .pipe(step(`seed ${String(count)} public Categories and granted Product titles`));
  yield* admin.unsafe(`analyze ${populationTables.join(', ')}`).pipe(step('analyse the seeded population'));
});

/** The executed plan nodes of one function body statement, as the runtime role of `scope` plans it for a large Tenant. */
const bodyPlanOf = (runtime: Runtime, scope: OperationalScope, input: Parameters<typeof explainFunctionBody>[1]) =>
  runtime.transaction((transaction) =>
    Effect.gen(function* explainedBody() {
      yield* installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([]));
      for (const setting of ['enable_seqscan', 'enable_hashjoin', 'enable_mergejoin']) {
        yield* transaction.execute(sql.raw(`set local ${setting} = off`), 'objects');
      }
      return yield* explainFunctionBody((statement) => transaction.execute(statement, 'objects'), input);
    }),
  );

const familyOf = ({ sql: text }: RecordedStatement) =>
  /\/\* catalog-search-source (?<family>[a-zA-Z.]+) \*\//u.exec(text)?.groups?.['family'] ?? 'owner';

const statementOf = (statements: readonly RecordedStatement[], family: string) =>
  statements.find((statement) => familyOf(statement) === family) ?? expect.unreachable(`Expected ${family}`);

interface JsonPlanRow {
  readonly 'QUERY PLAN': Schema.Json;
}
interface TextPlanRow {
  readonly 'QUERY PLAN': string;
}

/** What ANALYZE and BUFFERS must have added to the top plan node. */
const AnalyzedPlanSchema = Schema.Tuple([
  Schema.Struct({
    'Execution Time': Schema.Number,
    Plan: Schema.Struct({ 'Actual Rows': Schema.Number, 'Shared Hit Blocks': Schema.Number }),
  }),
]);

/** One node of a JSON plan: its type, the CTE it scans and its child plans, init plans and CTEs included. */
interface PlanNode {
  readonly 'CTE Name'?: string;
  readonly 'Node Type': string;
  readonly Plans?: readonly PlanNode[];
}
const PlanNodeSchema: Schema.Codec<PlanNode> = Schema.Struct({
  'CTE Name': Schema.optionalKey(Schema.String),
  'Node Type': Schema.String,
  Plans: Schema.optionalKey(Schema.Array(Schema.suspend(() => PlanNodeSchema))),
});
const PlanTreeSchema = Schema.Tuple([Schema.Struct({ Plan: PlanNodeSchema })]);
const planNodesOf = (node: PlanNode): readonly PlanNode[] => [node, ...(node.Plans ?? []).flatMap(planNodesOf)];

/**
 * `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` of one recorded statement, as the runtime role of its Tenant:
 * every node of its plan.
 */
const explainAnalyze = Effect.fn('CatalogSearchSourcePostgres.explainAnalyze')(function* explainAnalyze(
  client: Client,
  tenant: string,
  family: string,
  statement: RecordedStatement,
) {
  const [row] = yield* client.withTransaction(
    defineScope(client, tenant).pipe(
      Effect.andThen(
        client.unsafe<JsonPlanRow>(`explain (analyze, buffers, format json) ${statement.sql}`, statement.params),
      ),
    ),
  );
  const plan = row?.[queryPlan] ?? expect.unreachable(`Expected the ${family} plan`);
  yield* Effect.logInfo(`catalog-search-source EXPLAIN (ANALYZE, BUFFERS) ${family}`, plan);
  yield* Schema.decodeUnknownEffect(AnalyzedPlanSchema)(plan);
  const [tree] = yield* Schema.decodeUnknownEffect(PlanTreeSchema)(plan);
  return planNodesOf(tree.Plan);
});

class RolledBackPlan extends Schema.TaggedError<RolledBackPlan>()('RolledBackPlan', { plan: Schema.String }) {}

/** The plan with sequential scans disabled, read inside a transaction that is always rolled back. */
const planWithoutSeqscan = (client: Client, tenant: string, statement: RecordedStatement) =>
  client
    .withTransaction(
      Effect.gen(function* rolledBackPlan() {
        yield* defineScope(client, tenant);
        yield* client.unsafe('set local enable_seqscan = off');
        const lines = yield* client.unsafe<TextPlanRow>(`explain ${statement.sql}`, statement.params);
        return yield* Effect.fail(new RolledBackPlan({ plan: lines.map((line) => line[queryPlan]).join('\n') }));
      }),
    )
    .pipe(Effect.catchTag('RolledBackPlan', ({ plan }) => Effect.succeed(plan)));

interface CodeDecision {
  readonly revision: number;
  readonly state: 'CURRENT' | 'HISTORICAL';
  readonly variantId: string | null;
}

/** The exact-code decision of a bulk row: the published SKU of that comparison key, or none. */
const bulkDecision = (codes: readonly CatalogSearchCode[], key: string): CodeDecision | null =>
  Option.match(Option.fromNullishOr(codes.find((code) => 'comparisonKey' in code && code.comparisonKey === key)), {
    onNone: () => null,
    onSome: (code) =>
      Match.value(code).pipe(
        Match.tag('CURRENT_SKU', ({ sourceRevision, target }) => ({
          revision: sourceRevision,
          state: 'CURRENT' as const,
          variantId: 'variantRef' in target ? target.variantRef.resourceId : null,
        })),
        Match.tag('HISTORICAL_SKU', ({ sourceRevision, target }) => ({
          revision: sourceRevision,
          state: 'HISTORICAL' as const,
          variantId: 'variantRef' in target ? target.variantRef.resourceId : null,
        })),
        Match.orElse(() => null),
      ),
  });

type LookupOutcome = Effect.Success<ReturnType<ReturnType<typeof skuPersistenceForScope>['lookup']>>;

/** The exact-code decision of Catalog's bare lookup: a found target, or none. */
const lookupDecision = (outcome: LookupOutcome): CodeDecision | null =>
  Match.value(outcome).pipe(
    Match.tag('found', ({ revision, state, target }) => ({
      revision,
      state,
      variantId: 'variantId' in target ? target.variantId : null,
    })),
    Match.orElse(() => null),
  );
const lookupOf = (outcome: LookupOutcome) =>
  Match.value(outcome).pipe(
    Match.tag('ambiguous', () => 'ambiguous'),
    Match.tag('found', () => 'found'),
    Match.tag('invalid', () => 'invalid'),
    Match.tag('not_found', () => 'not found'),
    Match.exhaustive,
  );

/** The bulk decision and the bare lookup of every code, with only `product` requested. */
const codeDecisions = Effect.fn('CatalogSearchSourcePostgres.codeDecisions')(function* codeDecisions(
  executor: Executor,
  scope: OperationalScope,
  product: string,
  codes: readonly string[],
) {
  const [row] = refsOf(
    yield* source(executor, { _tag: 'BY_REFS', locale, productRefs: [refOf(scope.tenantId, product)] }),
  );
  const published = candidateOf(row).variants.flatMap((member) => member.codes);
  const { lookup } = skuPersistenceForScope(executor, scope);
  const outcomes = yield* Effect.forEach(codes, lookup, oneByOne);
  return {
    bulk: codes.map((code) => bulkDecision(published, code)),
    lookup: outcomes.map(lookupDecision),
    lookupKinds: outcomes.map(lookupOf),
  };
});

const expectRuntimeDenied = (client: Client, tenant: string, statement: string, params: readonly unknown[]) =>
  Effect.gen(function* runtimeDenied() {
    const failure = yield* Effect.flip(
      client.withTransaction(defineScope(client, tenant).pipe(Effect.andThen(client.unsafe(statement, params)))),
    );
    expect(Option.getOrNull(findPostgresFailure(failure))?.code).toBe('42501');
  });

// ---------------------------------------------------------------------------------------------
// Case 1: bulk rows equal the single-Product owner reads on one snapshot

const seedValueAuthority = (admin: Client, tenant: string, product: string, definition: string, type: string) => {
  const reason = 'Catalog search parity';
  return admin.withTransaction(
    Effect.all(
      [
        admin.unsafe(
          `insert into catalog.attribute_definitions
      (tenant_id, attribute_definition_id, name, meaning, value_kind, multiplicity, applicable_levels,
       allows_unknown, allows_none, created_by_action_invocation_id, created_by_principal_id)
      values ($1, $2, 'Finish', 'Surface finish', 'TEXT', 'SINGLE', array['PRODUCT','VARIANT'],
       1, 1, gen_random_uuid(), gen_random_uuid())`,
          [tenant, definition],
        ),
        admin.unsafe(
          `insert into catalog.attribute_definition_revisions
      (tenant_id, attribute_definition_id, revision, name, meaning, value_kind, multiplicity, applicable_levels,
       allows_unknown, allows_none, allows_not_applicable, effective_at, reason, evidence_refs, action_invocation_id, acting_principal_id)
      select tenant_id, attribute_definition_id, current_revision, name, meaning, value_kind, multiplicity, applicable_levels,
       allows_unknown, allows_none, allows_not_applicable, $3::timestamptz, $4, array[]::text[], gen_random_uuid(), gen_random_uuid()
      from catalog.attribute_definitions where (tenant_id, attribute_definition_id) = ($1, $2)`,
          [tenant, definition, pastInstant, reason],
        ),
        admin.unsafe(
          `insert into catalog.product_types
      (tenant_id, product_type_id, name, created_by_action_invocation_id, created_by_principal_id)
      values ($1, $2, 'Finishable', gen_random_uuid(), gen_random_uuid())`,
          [tenant, type],
        ),
        admin.unsafe(
          `insert into catalog.product_type_revisions
      (tenant_id, product_type_id, revision, effective_at, reason, action_invocation_id, acting_principal_id)
      values ($1, $2, 1, $3::timestamptz, $4, gen_random_uuid(), gen_random_uuid())`,
          [tenant, type, pastInstant, reason],
        ),
        admin.unsafe(
          `insert into catalog.product_type_revision_attributes
      (tenant_id, product_type_id, revision, attribute_definition_id, level, requirement)
      values ($1, $2, 1, $3, 'PRODUCT', 'OPTIONAL'), ($1, $2, 1, $3, 'VARIANT', 'OPTIONAL')`,
          [tenant, type, definition],
        ),
        admin.unsafe(
          `insert into catalog.product_type_assignments
      (tenant_id, product_id, product_type_id, assigned_by_action_invocation_id, assigned_by_principal_id)
      values ($1, $2, $3, gen_random_uuid(), gen_random_uuid())`,
          [tenant, product, type],
        ),
        admin.unsafe(
          `insert into catalog.product_type_assignment_events
      (tenant_id, product_id, assignment_revision, previous_product_type_id, next_product_type_id,
       reason, action_invocation_id, acting_principal_id)
      select tenant_id, product_id, 1, null, product_type_id,
       $3, assigned_by_action_invocation_id, assigned_by_principal_id
      from catalog.product_type_assignments where (tenant_id, product_id) = ($1, $2)`,
          [tenant, product, reason],
        ),
        admin.unsafe(
          `insert into catalog.product_attribute_applicability
      (tenant_id, product_id, attribute_definition_id, current_revision, product_level, variant_level)
      values ($1, $2, $3, 1, true, true)`,
          [tenant, product, definition],
        ),
        admin.unsafe(
          `insert into catalog.product_attribute_applicability_revisions
      (tenant_id, product_id, attribute_definition_id, revision, product_level, variant_level,
       reason, evidence_refs, action_invocation_id, acting_principal_id)
      values ($1, $2, $3, 1, true, true, $4, array[]::text[], gen_random_uuid(), gen_random_uuid())`,
          [tenant, product, definition, reason],
        ),
      ],
      inOrder,
    ),
  );
};

const seedRecordedValues = Effect.fn('CatalogSearchSourcePostgres.seedRecordedValues')(function* seedRecordedValues(
  admin: Client,
  tenant: string,
  product: string,
  variant: string,
) {
  const definition = yield* uuid;
  const type = yield* uuid;
  yield* seedValueAuthority(admin, tenant, product, definition, type);
  yield* Effect.forEach(
    [null, variant],
    Effect.fnUntraced(function* seed(member) {
      const id = yield* uuid;
      const state = member === null ? 'UNKNOWN' : 'NONE';
      yield* admin.withTransaction(
        Effect.all(
          [
            admin.unsafe(
              `insert into catalog.attribute_value_sets
        (tenant_id, attribute_value_set_id, product_id, attribute_definition_id, variant_id)
        values ($1, $2, $3, $4, $5)`,
              [tenant, id, product, definition, member],
            ),
            admin.unsafe(
              `insert into catalog.attribute_value_items
        (tenant_id, attribute_value_set_id, attribute_definition_id, ordinal, value_kind, special_state)
        values ($1, $2, $3, 0, $4, $5)`,
              [tenant, id, definition, specialKind, state],
            ),
            admin.unsafe(
              `insert into catalog.attribute_value_revisions
        (tenant_id, attribute_value_set_id, revision, change_kind, value_snapshot,
         reason, evidence_refs, action_invocation_id, acting_principal_id)
        values ($1, $2, 1, 'SET', jsonb_build_object('attributeDefinitionRevision', 1,
         'productTypeId', $3::text, 'productTypeRevision', 1, 'sourceProductValueRevision', null,
         'values', jsonb_build_array(jsonb_build_object('kind', $4::text, 'state', $5::text))),
         'Record Search parity value', array[]::text[], gen_random_uuid(), gen_random_uuid())`,
              [tenant, id, type, specialKind, state],
            ),
          ],
          inOrder,
        ),
      );
      yield* addGrant(admin, tenant, {
        attributeDefinitionId: definition,
        field: 'ATTRIBUTE_VALUE',
        memberVariantId: member,
        resourceId: member ?? product,
        resourceType: member === null ? productType : variantType,
        use: display,
      });
    }),
    inOrder,
  );
  return definition;
});

interface BulkTenant {
  readonly child: string;
  readonly definition: string;
  readonly draft: string;
  readonly ids: readonly string[];
  readonly parent: string;
  readonly scope: OperationalScope;
  readonly variant: string;
  readonly withChild: string;
  readonly withMember: string;
}

const expectOwnerValues = Effect.fn('CatalogSearchSourcePostgres.expectOwnerValues')(function* expectOwnerValues(
  executor: Executor,
  fixture: BulkTenant,
  candidate: ReturnType<typeof candidateOf>,
) {
  const { definition, scope, variant, withMember } = fixture;
  const { tenantId } = scope;
  const productRef = refOf(tenantId, withMember);
  const definitionRef = {
    moduleId: productRef.moduleId,
    resourceId: definition,
    resourceType: attributeType,
    tenantId,
  } as const;
  const variantRef = {
    moduleId: productRef.moduleId,
    resourceId: variant,
    resourceType: variantType,
    tenantId,
  } as const;
  const productValues = yield* executor
    .select({
      revision: attributeValueSets.currentRevision,
      state: attributeValueItems.specialState,
    })
    .from(attributeValueSets)
    .innerJoin(
      attributeValueItems,
      and(
        eq(attributeValueItems.tenantId, attributeValueSets.tenantId),
        eq(attributeValueItems.attributeValueSetId, attributeValueSets.attributeValueSetId),
      ),
    )
    .where(
      and(
        eq(attributeValueSets.tenantId, tenantId),
        eq(attributeValueSets.productId, withMember),
        eq(attributeValueSets.attributeDefinitionId, definition),
        isNull(attributeValueSets.variantId),
      ),
    );
  const owner = yield* effectiveAttributeValueReadsForScope(executor, scope);
  const effective = yield* owner.resolveVariant({
    attributeDefinitionRef: definitionRef,
    productRef,
    variantRef,
  });
  expect(productValues).toEqual([{ revision: 1, state: 'UNKNOWN' }]);
  if (effective.status !== 'CURRENT') {
    expect.unreachable('Expected current owner Variant values');
  }
  expect(effective).toMatchObject({ status: 'CURRENT', values: [{ kind: specialKind, state: 'NONE' }] });
  expect(candidate.productValues).toMatchObject(
    productValues.map(({ revision, state }) => ({
      definitionRef,
      sourceLevel: 'PRODUCT',
      sourceRevision: revision,
      value: { kind: specialKind, state },
    })),
  );
  expect(candidate.variants).toMatchObject([
    {
      effectiveValues: effective.values.map((value) => ({
        definitionRef,
        sourceLevel: effective.source?.level,
        sourceRevision: effective.source?.revision,
        value,
      })),
      variantRef,
    },
  ]);
});

const bulkEqualsSingle = Effect.fn('CatalogSearchSourcePostgres.bulkEqualsSingle')(function* bulkEqualsSingle(
  executor: Executor,
  fixture: BulkTenant,
  effectiveAt: DateTime.Utc,
) {
  const { tenantId } = fixture.scope;
  const refs = fixture.ids.map((id) => refOf(tenantId, id));
  const root = pageOf(yield* source(executor, { _tag: 'ROOT', limit: 2, locale }));
  const after = pageOf(yield* source(executor, { _tag: 'AFTER', ...cursorOf(root), limit: 30 }));
  const bulk = refsOf(yield* source(executor, { _tag: 'BY_REFS', locale, productRefs: refs }));
  const singles = yield* Effect.forEach(
    refs,
    (ref) => source(executor, { _tag: 'BY_REFS', locale, productRefs: [ref] }).pipe(Effect.map(refsOf)),
    oneByOne,
  );
  expect(positionOf(root)).toBe('more');
  expect(positionOf(after)).toBe('exhausted');
  expect(intervalOf(after)).toEqual({
    afterProductId: cursorOf(root).afterProductId,
    throughProductId: fixture.ids.at(-1),
  });
  expect(after.basis).toEqual(root.basis);
  expect([...root.rows, ...after.rows]).toEqual(bulk);
  expect(singles.flat()).toEqual(bulk);
  const byId = new Map(bulk.map((row) => [row.productRef.resourceId, row] as const));
  expect(fixture.ids.map((id) => rowOf(byId.get(id)))).toEqual(
    fixture.ids.map((id) => (id === fixture.draft ? 'omitted PRODUCT_NOT_ACTIVE' : 'candidate')),
  );
  const memberCandidate = candidateOf(byId.get(fixture.withMember));
  yield* expectOwnerValues(executor, fixture, memberCandidate);
  expect(memberCandidate.variants).toMatchObject([
    { identityUses: [display], variantRef: { resourceId: fixture.variant } },
  ]);

  const observed = observedOf(yield* classify(executor, { _tag: 'OBSERVE', effectiveAt, productRefs: refs }));
  const observedFacts = new Map(
    observed.flatMap((answer) => ('facts' in answer ? [[answer.productRef.resourceId, answer.facts] as const] : [])),
  );
  expect(observed.map(({ productRef }) => productRef.resourceId)).toEqual(fixture.ids);
  expect([...observedFacts.keys()].toSorted()).toEqual(fixture.ids.filter((id) => id !== fixture.draft));
  const localized = localizedFactsReadsForScope(executor, fixture.scope);
  yield* Effect.forEach(
    [...observedFacts],
    ([productId, facts]) =>
      Effect.gen(function* sameAsSingleProductReads() {
        const owner = yield* singleProductCategories(executor, fixture.scope, productId);
        const candidate = candidateOf(byId.get(productId));
        expect(publicCategories(candidate.categories)).toEqual({ ancestors: owner.ancestors, direct: owner.direct });
        expect(ownerCategories(facts)).toEqual(owner);
        expect(yield* localized.currentProduct(refOf(tenantId, productId), locale)).toMatchObject({
          kind: 'PRESENT',
          name: candidate.title.text,
          revision: candidate.title.revision,
        });
      }),
    inOrder,
  );
  expect(yield* singleProductCategories(executor, fixture.scope, fixture.withChild)).toEqual({
    ancestors: [`${fixture.parent}<${fixture.child}`],
    direct: [fixture.child],
    revision: { assignments: 1, hierarchy: 1 },
  });
});

const registeredRoot = Effect.fn('CatalogSearchSourcePostgres.registeredRoot')(function* registeredRoot(
  runtime: Runtime,
  tenant: string,
  principal: string,
  product: string,
) {
  const seller = yield* uuid;
  const run = yield* uuid;
  const compositionRevision = 'c'.repeat(64);
  const jobKey = 'commerce.search.run-search-projection-work';
  const workloadKey = 'commerce.search.discovery-projection';
  const scope = trustVerifiedGatewayPrincipalContext(
    { ...scopeFor(tenant, principal), authContextRef: `job:${jobKey}:run:${run}`, legalEntityId: seller },
    compositionRevision,
    undefined,
    undefined,
    yield* Schema.decodeUnknownEffect(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: yield* uuid,
      bindingIncarnation: seller,
      declarationKey: 'commerce.catalog.catalog-search-source.read',
      entrypointKey: 'commerce.catalog.api.catalog-search-source',
      jobKey,
      legalEntityId: seller,
      legalEntityScope: 'required',
      originalOwnerBindingIncarnation: yield* uuid,
      originalPrincipalId: principal,
      originalWorkloadBindingIncarnation: yield* uuid,
      originalWorkloadKey: workloadKey,
      runReference: run,
      schemaVersion: '1',
      sourceAppId: 'commerce-search',
      sourceBuildMarker: 'test-build',
      sourceMode: 'worker',
      workerKey: jobKey,
      workloadKey,
    }),
  );
  const read = yield* inTenant(runtime, scope, (executor) =>
    getReadServiceFactory(catalogSearchSourceRead)(executor, scope, compositionRevision).pipe(
      Effect.flatMap((readServices) =>
        getReadHandler(catalogSearchSourceRead)(
          { _tag: 'ROOT', limit: 30, locale },
          {
            readKey: catalogSearchSourceRead.descriptor.readKey,
            scope,
            services: readServices,
          },
        ),
      ),
    ),
  );
  const page = pageOf(read.result);
  expect(page.rows.find(({ productRef }) => productRef.resourceId === product)?.productRef).toEqual(
    refOf(tenant, product),
  );
  expect(read.evidence.resultCount).toBe(page.rows.length);
});

// ---------------------------------------------------------------------------------------------
// Case 2: Present the same IDs under different Tenant scopes, including a relabelled foreign ID.
// Products and categories have distinct, global keys; equal numeric epochs still have distinct incarnations.

/** The same fixture sequence in every Tenant, so equal steps reach equal epoch numbers. */
const addCategorizedTenant = Effect.fn('CatalogSearchSourcePostgres.addCategorizedTenant')(
  function* addCategorizedTenant(admin: Client, tenant: string) {
    const product = yield* uuid;
    yield* addClassificationFence(admin, tenant);
    const category = yield* addGrantedCategory(admin, tenant, null);
    yield* addTitledProduct(admin, tenant, product, 'Tenant product');
    yield* assignCategory(admin, tenant, product, category);
    return { category, product };
  },
);

interface TenantPair {
  readonly a: { readonly category: string; readonly product: string };
  readonly b: { readonly category: string; readonly product: string };
  readonly basisB: CatalogSearchBasis;
  readonly effectiveAt: DateTime.Utc;
  readonly tenantA: string;
  readonly tenantB: string;
}

const coverOne = (executor: Executor, basis: CatalogSearchBasis, productRef: CatalogSearchProductRef) =>
  classify(executor, {
    _tag: 'COVER',
    basis,
    interval: rootInterval([productRef.resourceId]),
    productRefs: [productRef],
    terminal: true,
  });

const readAsTenantA = Effect.fn('CatalogSearchSourcePostgres.readAsTenantA')(function* readAsTenantA(
  executor: Executor,
  pair: TenantPair,
) {
  const { a, b, basisB, effectiveAt, tenantA, tenantB } = pair;
  const own = refOf(tenantA, a.product);
  const foreign = refOf(tenantA, b.product);
  const basis = yield* clockBasis(executor, tenantA);
  expect(basis.sourceEpoch).toBe(basisB.sourceEpoch);
  expect(basis.incarnation).not.toBe(basisB.incarnation);
  const rows = refsOf(yield* source(executor, { _tag: 'BY_REFS', locale, productRefs: [own, foreign] }));
  expect(rows.map(rowOf)).toEqual(['candidate', 'not found']);
  expect(rows.map(({ productRef }) => productRef)).toEqual([own, foreign]);
  expect(publicCategories(candidateOf(rows[0]).categories).direct).toEqual([a.category]);
  expect(answerOf(yield* source(executor, { _tag: 'BY_REFS', locale, productRefs: [refOf(tenantB, b.product)] }))).toBe(
    'unavailable',
  );
  expect(pageOf(yield* rootPage(executor)).rows.map(({ productRef }) => productRef)).toEqual([own]);
  expect(answerOf(yield* classify(executor, { _tag: 'OBSERVE', effectiveAt, productRefs: [foreign] }))).toBe(
    'unavailable',
  );
  expect(answerOf(yield* coverOne(executor, basis, own))).toBe('covered');
  expect(answerOf(yield* coverOne(executor, basis, foreign))).toBe('not covered');
  expect(answerOf(yield* coverOne(executor, basisB, refOf(tenantB, b.product)))).toBe('stale');
  expect(answerOf(yield* currentness(executor, basis))).toBe('current');
  expect(answerOf(yield* currentness(executor, basisB))).toBe('stale');
  return basis;
});

const catchUpAsTenantA = Effect.fn('CatalogSearchSourcePostgres.catchUpAsTenantA')(function* catchUpAsTenantA(
  executor: Executor,
  pair: TenantPair,
  start: CatalogSearchBasis,
) {
  const current = yield* clockBasis(executor, pair.tenantA);
  expect(impactNamesOf(yield* impactsSince(executor, start))).toEqual({
    impacts: [pair.a.product],
    position: 'watermark',
  });
  expect(impactedOf(yield* classify(executor, { _tag: 'IMPACTED', basis: current, previousBasis: start }))).toEqual([
    refOf(pair.tenantA, pair.a.product),
  ]);
  expect(answerOf(yield* impactsSince(executor, pair.basisB))).toBe('unavailable');
  expect(
    answerOf(yield* classify(executor, { _tag: 'IMPACTED', basis: pair.basisB, previousBasis: pair.basisB })),
  ).toBe('stale');
  expect(answerOf(yield* currentness(executor, start))).toBe('stale');
});

const tenantIsolationScenario = Effect.gen(function* tenantIsolation() {
  const { admin, principalId, runtime } = yield* setup();
  const [tenantA, tenantB] = [yield* uuid, yield* uuid];
  const a = yield* addCategorizedTenant(admin, tenantA);
  const b = yield* addCategorizedTenant(admin, tenantB);
  const scopeA = scopeFor(tenantA, principalId);
  const basisB = yield* inTenant(runtime, scopeFor(tenantB, principalId), (transaction) =>
    Effect.gen(function* readOwnProductInTenantB() {
      const page = pageOf(yield* rootPage(transaction));
      expect(page.rows.map(({ productRef }) => productRef)).toEqual([refOf(tenantB, b.product)]);
      expect(publicCategories(candidateOf(page.rows[0]).categories).direct).toEqual([b.category]);
      return page.basis;
    }),
  );
  const pair: TenantPair = { a, b, basisB, effectiveAt: yield* DateTime.now, tenantA, tenantB };
  const start = yield* inTenant(runtime, scopeA, (transaction) => readAsTenantA(transaction, pair));
  yield* renameProduct(admin, b.product, 'Renamed in the other Tenant');
  yield* renameProduct(admin, a.product, 'Renamed in this Tenant');
  yield* inTenant(runtime, scopeA, (transaction) => catchUpAsTenantA(transaction, pair, start));
});

// ---------------------------------------------------------------------------------------------
// Cases 3 and 4: constant statement count, plans and index usability

const factFamilies = [
  'heads',
  'profile.authority',
  'classifications.fence',
  'classifications.direct',
  'classifications.nodes',
  // The code, member and page value families, each read by one statement keyed by family, and the
  // Tenant's Unit revisions and BOUND bindings, one statement each: never one per Product.
  'codes',
  'values.conversions',
  'members',
  'values.unitSymbols',
  'values',
];
const explainedFamilies = [
  'codes',
  'classifications.fence',
  'classifications.direct',
  'classifications.nodes',
  // The merged authority, member and value page statements: their plans must still reach every
  // family through an index, including the one Category walk both authority families share.
  'profile.authority',
  'members',
  'values',
];

const addPageProduct = Effect.fn('CatalogSearchSourcePostgres.addPageProduct')(function* addPageProduct(
  admin: Client,
  tenant: string,
  category: string,
  position: number,
) {
  const product = yield* uuid;
  yield* addTitledProduct(admin, tenant, product, `Page product ${position}`);
  yield* assignCategory(admin, tenant, product, category);
  return product;
});

// ---------------------------------------------------------------------------------------------
// Case 5: the epoch-zero step

const v4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

const readEpochZero = Effect.fn('CatalogSearchSourcePostgres.readEpochZero')(function* readEpochZero(
  executor: Executor,
  tenant: string,
) {
  const page = pageOf(yield* rootPage(executor));
  expect(page.basis).toEqual({
    incarnation: CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION,
    inventoryEpoch: '0',
    locale,
    schemaVersion: '1',
    sourceEpoch: '0',
    tenantId: tenant,
  });
  expect(intervalOf(page)).toEqual({ afterProductId: null, throughProductId: null });
  expect(positionOf(page)).toBe('exhausted');
  expect(page.rows).toEqual([]);
  return page.basis;
});

const readFirstWrite = Effect.fn('CatalogSearchSourcePostgres.readFirstWrite')(function* readFirstWrite(
  executor: Executor,
  tenant: string,
  start: CatalogSearchBasis,
) {
  const first = yield* clockBasis(executor, tenant);
  expect(first).toMatchObject({ inventoryEpoch: '1', sourceEpoch: '1' });
  expect(first.incarnation).not.toBe(CATALOG_DISCOVERY_FENCE_EPOCH_ZERO_INCARNATION);
  expect(first.incarnation).toMatch(v4);
  expect(answerOf(yield* currentness(executor, first))).toBe('current');
  expect(answerOf(yield* currentness(executor, start))).toBe('stale');
  expect(restartOf(yield* impactsSince(executor, start))).toEqual(first);
  expect(answerOf(yield* classify(executor, { _tag: 'IMPACTED', basis: first, previousBasis: start }))).toBe('rebuild');
});

// ---------------------------------------------------------------------------------------------
// Case 6: an edge crossed without a write, and the restore rotation

/** COVER, currentness, IMPACTED and the ledger read of one start basis against the current one. */
const verdictsOf = Effect.fn('CatalogSearchSourcePostgres.verdictsOf')(function* verdictsOf(
  executor: Executor,
  product: string,
  start: CatalogSearchBasis,
  current: CatalogSearchBasis,
) {
  const answers = yield* Effect.all(
    {
      cover: coverOne(executor, start, refOf(executor.scope.tenantId, product)),
      currentness: currentness(executor, start),
      impacted: classify(executor, { _tag: 'IMPACTED', basis: current, previousBasis: start }),
      impacts: impactsSince(executor, start),
    },
    oneByOne,
  );
  return {
    cover: answerOf(answers.cover),
    currentness: answerOf(answers.currentness),
    impacted: answerOf(answers.impacted),
    impacts: answerOf(answers.impacts),
    restartBasis: Match.value(answers.impacts).pipe(
      Match.tag('RESTART', ({ currentBasis }) => currentBasis),
      Match.orElse(() => null),
    ),
  };
});

const invalidated = { cover: 'stale', currentness: 'stale', impacted: 'rebuild', impacts: 'restart' } as const;

const readBeforeEdge = Effect.fn('CatalogSearchSourcePostgres.readBeforeEdge')(function* readBeforeEdge(
  executor: Executor,
  product: string,
  edge: string,
) {
  const basis = yield* clockBasis(executor, executor.scope.tenantId);
  expect(basis.nextBoundary).toBe(edge);
  expect(pageOf(yield* rootPage(executor)).basis).toEqual(basis);
  expect(yield* verdictsOf(executor, product, basis, basis)).toEqual({
    cover: 'covered',
    currentness: 'current',
    impacted: 'impacted',
    impacts: 'impacts',
    restartBasis: null,
  });
  return basis;
});

const readAfterEdge = Effect.fn('CatalogSearchSourcePostgres.readAfterEdge')(function* readAfterEdge(
  executor: Executor,
  product: string,
  before: CatalogSearchBasis,
) {
  const current = yield* clockBasis(executor, executor.scope.tenantId);
  expect(current.nextBoundary).toBeUndefined();
  expect(current).toMatchObject({ incarnation: before.incarnation, sourceEpoch: before.sourceEpoch });
  expect(yield* verdictsOf(executor, product, before, current)).toEqual({ ...invalidated, restartBasis: current });
  return current;
});

const readAfterRotation = Effect.fn('CatalogSearchSourcePostgres.readAfterRotation')(function* readAfterRotation(
  executor: Executor,
  product: string,
  before: CatalogSearchBasis,
) {
  const rotated = yield* clockBasis(executor, executor.scope.tenantId);
  expect(rotated.incarnation).not.toBe(before.incarnation);
  expect(rotated.sourceEpoch).toBe(before.sourceEpoch);
  expect(yield* verdictsOf(executor, product, before, rotated)).toEqual({ ...invalidated, restartBasis: rotated });
});

// ---------------------------------------------------------------------------------------------
// Case 7: COVER and IMPACTED

type CoverInterval = Extract<DiscoveryClassificationsRequest, { readonly _tag: 'COVER' }>['interval'];

const coverPages = Effect.fn('CatalogSearchSourcePostgres.coverPages')(function* coverPages(
  executor: Executor,
  ids: readonly string[],
  invented: string,
) {
  const { tenantId } = executor.scope;
  const basis = yield* clockBasis(executor, tenantId);
  const cover = (
    productIds: readonly string[],
    terminal: boolean,
    interval: CoverInterval = rootInterval(productIds),
  ) =>
    classify(executor, {
      _tag: 'COVER',
      basis,
      interval,
      productRefs: productIds.map((id) => refOf(tenantId, id)),
      terminal,
    }).pipe(Effect.map(answerOf));
  const [p1 = '', p2 = '', p3 = '', p4 = ''] = ids;
  const verdicts = yield* Effect.all(
    [
      cover([p1, p2], false),
      cover(ids, true),
      cover([p3, p4], true, { _tag: 'AFTER', afterProductId: p2, throughProductId: p4 }),
      cover([], true, { _tag: 'AFTER', afterProductId: p4 }),
      cover([p1, p3], false),
      cover([p1, p2, invented].toSorted(), false),
      cover([p2, p1], false, rootInterval([p1, p2])),
      cover([p1, p2], true),
      cover(ids, false),
      // An exhausted empty suffix that omits the Product behind it.
      cover([], true, { _tag: 'AFTER', afterProductId: p3 }),
    ],
    oneByOne,
  );
  expect(verdicts).toEqual([
    'covered',
    'covered',
    'covered',
    'covered',
    'not covered',
    'not covered',
    'not covered',
    'not covered',
    'not covered',
    'not covered',
  ]);
  return basis;
});

const coverEmptyInventory = Effect.fn('CatalogSearchSourcePostgres.coverEmptyInventory')(function* coverEmpty(
  executor: Executor,
) {
  const basis = yield* clockBasis(executor, executor.scope.tenantId);
  const emptyRoot = (terminal: boolean) =>
    classify(executor, { _tag: 'COVER', basis, interval: { _tag: 'ROOT' }, productRefs: [], terminal }).pipe(
      Effect.map(answerOf),
    );
  expect(yield* Effect.all([emptyRoot(true), emptyRoot(false)], oneByOne)).toEqual(['covered', 'not covered']);
});

const wipInventoryCoverageScenario = Effect.gen(function* wipInventoryCoverage() {
  const { admin, principalId, runtime } = yield* setup();
  const tenant = yield* uuid;
  const { product } = yield* addCategorizedTenant(admin, tenant);
  const scope = scopeFor(tenant, principalId);
  const existing = refOf(tenant, product);
  const before = yield* inTenant(runtime, scope, (transaction) =>
    Effect.gen(function* initialCoverage() {
      const page = pageOf(yield* rootPage(transaction));
      expect(page.rows.map(rowOf)).toEqual(['candidate']);
      expect(answerOf(yield* coverOne(transaction, page.basis, existing))).toBe('covered');
      return page.basis;
    }),
  );
  const random = yield* SecureRandom.SecureRandom;
  const creation = {
    actionInvocationId: yield* uuid,
    description: 'Unpublished inventory',
    name: 'Draft product',
    principalId,
    reason: 'Check complete inventory coverage',
    tenantId: tenant,
    variantId: yield* uuid,
  };
  const outcome = yield* inTenant(runtime, scope, (tx) =>
    catalogPersistenceForScope(tx, scope).pipe(
      Effect.flatMap((catalog) => catalog.create(creation)),
      withUnrecordedStaffWrites,
      Effect.provideService(SecureRandom.SecureRandom, random),
    ),
  );
  const created = yield* Match.value(outcome).pipe(
    Match.tag('created', (result) => Effect.succeed(result)),
    Match.tag('conflict', () => Effect.die('Unexpected draft product identity conflict')),
    Match.exhaustive,
  );
  const draft = created.product.productRef.resourceId;
  yield* inTenant(runtime, scope, (transaction) =>
    Effect.gen(function* fullInventory() {
      const page = pageOf(yield* rootPage(transaction));
      const ids = [product, draft].toSorted();
      const productRefs = ids.map((id) => refOf(tenant, id));
      expect(page.rows.map((row) => row.productRef)).toEqual(productRefs);
      expect(page.rows.map(rowOf)).toEqual(
        ids.map((id) => (id === product ? 'candidate' : 'omitted PRODUCT_NOT_ACTIVE')),
      );
      expect(BigInt(page.basis.inventoryEpoch) - BigInt(before.inventoryEpoch)).toBe(1n);
      expect(BigInt(page.basis.sourceEpoch) - BigInt(before.sourceEpoch)).toBe(3n);
      expect(answerOf(yield* currentness(transaction, before))).toBe('stale');
      expect(answerOf(yield* currentness(transaction, page.basis))).toBe('current');
      expect(answerOf(yield* coverOne(transaction, page.basis, existing))).toBe('not covered');
      const full = yield* classify(transaction, {
        _tag: 'COVER',
        basis: page.basis,
        interval: rootInterval(ids),
        productRefs,
        terminal: true,
      });
      expect(answerOf(full)).toBe('covered');
    }),
  );
  const guest = (presented?: readonly string[]) =>
    inTenant(runtime, scope, (tx) => observeGuestClassificationFence(tx, before, presented));
  expect((yield* guest([product])).searchBasis).toBe('CURRENT');
  expect((yield* guest([])).searchBasis).toBe('CURRENT');
  expect((yield* guest()).searchBasis).toBe('STALE');
  expect((yield* guest([draft])).searchBasis).toBe('STALE');

  // Revision history is not a source statement. Even with unchanged heads and counters,
  // extra owner history makes an initial-creation-only attestation impossible.
  yield* admin.unsafe(
    `insert into catalog.product_revisions
        (tenant_id, product_id, revision, change_kind, lifecycle_state, reason, evidence_refs, action_invocation_id, acting_principal_id)
        values ($1, $2, 2, 'UPDATED', 'DRAFT', 'Later revision', array[]::text[], gen_random_uuid(), $3)`,
    [tenant, draft, principalId],
  );
  expect((yield* guest([product])).searchBasis).toBe('STALE');

  yield* renameProduct(admin, product, 'Renamed active product');
  expect(yield* guest([product])).toMatchObject({ catchUp: { productIds: [product] }, searchBasis: 'STALE' });
  expect(yield* guest([])).toMatchObject({ catchUp: { productIds: [] }, searchBasis: 'STALE' });

  const afterRename = yield* inTenant(runtime, scope, (tx) => clockBasis(tx, tenant));
  yield* admin.unsafe(
    'update catalog.product_variants set current_revision = 2 where tenant_id = $1 and variant_id = $2',
    [tenant, created.variantId],
  );
  const changed = yield* inTenant(runtime, scope, (tx) => observeGuestClassificationFence(tx, afterRename, [product]));
  expect(changed.searchBasis).toBe('STALE');
});

// ---------------------------------------------------------------------------------------------
// Case 9: SKU history against the bare lookup

const grantCodes = (admin: Client, tenant: string, variant: string) =>
  addGrant(admin, tenant, variantGrant('VARIANT_IDENTITY', variant, display)).pipe(
    Effect.andThen(addGrant(admin, tenant, variantGrant('SKU', variant, 'LOOKUP'))),
  );

const exactCodes = Effect.fn('CatalogSearchSourcePostgres.exactCodes')(function* exactCodes(
  executor: Executor,
  scope: OperationalScope,
  targets: { readonly corrected: string; readonly ordinary: string },
  variants: { readonly corrected: string; readonly ordinary: string },
) {
  const corrected = yield* codeDecisions(executor, scope, targets.corrected, ['SKU-MOVED', 'SKU-RENAMED']);
  expect(corrected.lookupKinds).toEqual(['ambiguous', 'found']);
  expect(corrected.bulk).toEqual(corrected.lookup);
  expect(corrected.bulk).toEqual([null, { revision: 1, state: 'CURRENT', variantId: variants.corrected }]);
  const ordinary = yield* codeDecisions(executor, scope, targets.ordinary, ['SKU-OLD', 'SKU-NEW']);
  expect(ordinary.lookupKinds).toEqual(['found', 'found']);
  expect(ordinary.bulk).toEqual(ordinary.lookup);
  expect(ordinary.bulk).toEqual([
    { revision: 2, state: 'HISTORICAL', variantId: variants.ordinary },
    { revision: 1, state: 'CURRENT', variantId: variants.ordinary },
  ]);
});

// ---------------------------------------------------------------------------------------------
// Cases 10 and 6 (last part): member authority and an edge inside the next millisecond

interface PackagedProduct {
  readonly definition: string;
  readonly product: string;
  readonly variant: string;
}

const readPackageGrantAlone = Effect.fn('CatalogSearchSourcePostgres.readPackageGrantAlone')(function* grantAlone(
  executor: Executor,
) {
  const page = pageOf(yield* rootPage(executor));
  expect(page.basis.nextBoundary).toBe(subMillisecondEdge);
  expect(page.rows.map(rowOf)).toEqual(['candidate']);
  expect(candidateOf(page.rows[0]).variants).toEqual([]);
});

const rootAt = Effect.fn('CatalogSearchSourcePostgres.rootAt')(function* rootAt(executor: Executor, instant: string) {
  const captures = yield* Ref.make(0);
  const page = yield* Effect.provideService(rootPage(executor), Statement.CurrentTransformer, (statement, client) => {
    const [text] = statement.compile();
    const captureSelection =
      /^select to_char\(date_trunc\('milliseconds', clock_timestamp\(\)\).*? from (?=\(values \(true\)\) as read_instant\(present\))/u;
    if (!captureSelection.test(text)) {
      return Effect.succeed(statement);
    }
    const fixed = text.replace(captureSelection, () => 'select $1::text as "instant" from ');
    return Ref.update(captures, (count) => count + 1).pipe(Effect.as(client.unsafe(fixed, [instant])));
  });
  expect(yield* Ref.get(captures)).toBe(1);
  return pageOf(page);
});

const readIdentityGranted = Effect.fn('CatalogSearchSourcePostgres.readIdentityGranted')(function* identityGranted(
  executor: Executor,
  packaged: PackagedProduct,
) {
  const before = yield* rootAt(executor, edgeReadInstant);
  const after = yield* rootAt(executor, afterEdgeInstant);
  expect(before.basis.nextBoundary).toBe(subMillisecondEdge);
  expect(after.basis.nextBoundary).toBeUndefined();
  const memberWithPackage = (contentRevision: number, role: string) => ({
    identityUses: [display],
    packages: [{ contentRevision, definitionRef: { resourceId: packaged.definition }, role, uses: [display] }],
    variantRef: { resourceId: packaged.variant },
  });
  const productRefs = [refOf(executor.scope.tenantId, packaged.product)];
  expect(before.rows.map(({ productRef }) => productRef)).toEqual(productRefs);
  expect(after.rows.map(({ productRef }) => productRef)).toEqual(productRefs);
  expect(candidateOf(before.rows[0]).variants).toMatchObject([memberWithPackage(1, 'SELECTABLE_OPTION')]);
  expect(candidateOf(after.rows[0]).variants).toMatchObject([memberWithPackage(2, 'PACKAGE_LEVEL')]);
});

const searchPricingScenario = Effect.gen(function* searchPricing() {
  const { admin, principalId, runtime } = yield* setup();
  const tenant = yield* uuid;
  const scope = scopeFor(tenant, principalId);
  const product = yield* uuid;
  yield* addClassificationFence(admin, tenant);
  yield* addTitledProduct(admin, tenant, product, 'Single piece');
  const variant = yield* addVariant(admin, tenant, product);
  yield* assignCategory(admin, tenant, product, yield* addGrantedCategory(admin, tenant, null));
  const decision = yield* Schema.decodeUnknownEffect(DecideProductTypeUnnecessaryPayloadSchema)({
    decisionState: 'CONFIRMED',
    evidenceRefs: ['catalog:search-pricing'],
    expectedAxisRevision: 1,
    expectedDecisionRevision: 0,
    expectedProductRevision: 1,
    expectedValueRevisionTokens: [],
    expectedVariantRevisionTokens: [`${variant}:1`],
    productRef: refOf(tenant, product),
    reason: 'No structured attributes or variant axes required',
    structuredAttributesRequired: false,
    variantAxesRequired: false,
  });
  const { productRef } = decision;
  const variantRef = yield* Schema.decodeUnknownEffect(VariantRefSchema)({
    ...productRef,
    resourceId: variant,
    resourceType: variantType,
  });
  const unitRef = yield* Schema.decodeUnknownEffect(ProductUnitRefSchema)({
    ...productRef,
    resourceId: yield* uuid,
    resourceType: 'commerce.catalog.product-unit',
  });
  const revision = yield* Schema.decodeUnknownEffect(CatalogRevisionNumberSchema)(1);
  const evidence = { evidenceRefs: ['catalog:search-pricing'], reason: 'Sold in whole pieces' } as const;
  yield* inTenant(runtime, scope, (tx) =>
    Effect.gen(function* prepareVariant() {
      const types = yield* productTypeUntypedDecisionPersistenceForScope(tx, scope);
      yield* types.decide({ actionInvocationId: yield* uuid, payload: decision, principalId });
      const units = productUnitPersistenceForScope(tx, scope, productUnitTargetBasisForScope(tx, scope));
      expect(
        yield* units
          .create({
            actionInvocationId: yield* uuid,
            payload: { ...evidence, code: 'piece', label: 'Piece', rule: { rounding: 'UP', step: '1' }, unitRef },
            principalId,
          })
          .pipe(withUnrecordedStaffWrites),
      ).toMatchObject({ unit: unitRef });
      expect(
        yield* units.setTargetDivisibility({
          actionInvocationId: yield* uuid,
          payload: {
            ...evidence,
            divisible: false,
            expectedSources: {
              product: { resourceRef: productRef, revision },
              variant: { resourceRef: variantRef, revision },
            },
            target: { targetId: variantRef.resourceId, targetType: variantType, tenantId: tenant, unit: unitRef },
          },
          principalId,
        }),
      ).toMatchObject({ changed: true, unit: unitRef });
    }),
  );
  const price = (amount: string) =>
    inTenant(runtime, scope, (tx) =>
      clockBasis(tx, tenant).pipe(
        Effect.flatMap((expectedBasis) =>
          readCatalogSearchPricing(tx, scope, { expectedBasis, productRefs: [productRef] }, amount),
        ),
      ),
    );
  expect(yield* price('2')).toEqual({ kind: 'incomplete' });
  yield* addGrant(admin, tenant, variantGrant('VARIANT_IDENTITY', variant, display));
  expect(yield* price('2')).toMatchObject({
    handoffs: [
      {
        evidence: { purpose: 'PRICING' },
        quantity: { changed: false, requested: '2', resulting: '2' },
        selection: { productRef, variantRef },
        status: 'READY',
        unitRef,
      },
    ],
    kind: 'verified',
  });
  expect(yield* price('1.5')).toEqual({ kind: 'incomplete' });

  const successor = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 3 }));
  const definition = yield* addOption(admin, tenant, product, variant, successor, {
    currentRevision: 2,
    unitId: unitRef.resourceId,
  });
  const optionRef = yield* Schema.decodeUnknownEffect(PackageDefinitionRefSchema)({
    ...productRef,
    resourceId: definition,
    resourceType: packageType,
  });
  const contentRevision = { resourceRef: optionRef, revision };
  yield* inTenant(runtime, scope, (tx) =>
    Effect.gen(function* prepareOption() {
      const units = productUnitPersistenceForScope(tx, scope, productUnitTargetBasisForScope(tx, scope));
      expect(
        yield* units.setTargetDivisibility({
          actionInvocationId: yield* uuid,
          payload: {
            ...evidence,
            divisible: false,
            expectedSources: {
              packageDefinition: contentRevision,
              product: { resourceRef: productRef, revision },
              variant: { resourceRef: variantRef, revision },
            },
            target: { targetId: optionRef.resourceId, targetType: packageType, tenantId: tenant, unit: unitRef },
          },
          principalId,
        }),
      ).toMatchObject({ changed: true, unit: unitRef });
    }),
  );
  expect(yield* price('2')).toEqual({ kind: 'incomplete' });
  yield* addGrant(admin, tenant, {
    field: 'PACKAGE_ROLE',
    memberVariantId: variant,
    resourceId: definition,
    resourceType: packageType,
    use: display,
  });
  const priced = yield* price('2');
  if (priced.kind !== 'verified') {
    expect.unreachable('Expected the complete pricing roster');
  }
  const plain = { productRef, variantRef };
  const option = { ...plain, packageOption: { contentRevision, optionRef } };
  expect(priced.handoffs.map(({ selection }) => selection)).toEqual([plain, option]);
  expect(priced.products).toMatchObject([
    { productRef, selections: [{ selection: plain }, { packageRoleRevision: 1, selection: option }] },
  ]);
  expect(priced.handoffs[1]).toMatchObject({
    completeness: { nextApplicabilityBoundary: successor },
    evidence: { purpose: 'PRICING', validUntil: successor },
    quantity: { changed: false, requested: '2', resulting: '2' },
    status: 'READY',
    unitRef,
  });

  const emptyProduct = yield* uuid;
  yield* addTitledProduct(admin, tenant, emptyProduct, 'No variants');
  const emptyRef = refOf(tenant, emptyProduct);
  const paired = yield* inTenant(runtime, scope, (tx) =>
    Effect.gen(function* retailPricing() {
      const request = yield* Schema.decodeUnknownEffect(CatalogSearchPricingRequestSchema)({
        amount: '2.00',
        expectedBasis: yield* clockBasis(tx, tenant),
        productRefs: [emptyRef, productRef],
      });
      return yield* readCatalogRetailSearchPricing(tx, scope, request);
    }),
  );
  if (paired.kind !== 'verified') {
    expect.unreachable('Expected both owner reads to verify the mixed page');
  }
  expect(paired.selections.products).toEqual([
    { productRef: emptyRef, productRevision: 1, selections: [] },
    ...priced.products,
  ]);
  expect(paired.pricing.products).toEqual(paired.selections.products);
  expect(
    paired.pricing.handoffs.map(({ quantity, selection }) => [selection, quantity.requested, quantity.resulting]),
  ).toEqual([
    [plain, '2', '2'],
    [option, '2', '2'],
  ]);

  // Keep the owner ledger intact: vary only the prepared value, never its target or revision.
  yield* inTenant(runtime, scope, (tx) =>
    Effect.gen(function* checkRelease() {
      const pin = yield* clockBasis(tx, tenant);
      const quantities = priced.handoffs.map(({ divisible, quantityBasis }) => ({ ...quantityBasis, divisible }));
      const release = (prepared: typeof quantities) =>
        selectionSourcesCurrent(tx, pin, [product], prepared, new Map([[product, 1]]), {
          earliestExpiry: successor,
          latestObservation: pastInstant,
        });
      expect(yield* release(quantities)).toBe(true);
      for (const target of [variant, definition]) {
        const mismatched = quantities.map((quantity) =>
          quantity.targetRef.resourceId === target ? { ...quantity, divisible: !quantity.divisible } : quantity,
        );
        expect(yield* release(mismatched)).toBe(false);
      }
      expect(yield* release(quantities)).toBe(true);
    }),
  );
});

// Case 11: the first attested Product establishes a real classification fence.

const recordCreation = (client: Client, tenant: string, product: string) =>
  client.unsafe(
    `insert into catalog.product_revisions
      (tenant_id, product_id, revision, change_kind, lifecycle_state, evidence_refs, action_invocation_id, acting_principal_id)
     select tenant_id, product_id, 1, 'CREATED', 'DRAFT', array[]::text[], created_by_action_invocation_id, created_by_principal_id
     from catalog.products where tenant_id = $1 and product_id = $2`,
    [tenant, product],
  );

const readClassification = (effectiveAt: DateTime.Utc, product: string) => (executor: Executor) =>
  Effect.all(
    {
      observe: classify(executor, {
        _tag: 'OBSERVE',
        effectiveAt,
        productRefs: [refOf(executor.scope.tenantId, product)],
      }),
      root: rootPage(executor),
    },
    oneByOne,
  );

// ---------------------------------------------------------------------------------------------
// Catalog hands Search each measured value with its exact amounts in the Units it converts to.

/** A FACET-granted length attribute of one titled Product, recorded at Product level in its canonical mm. */
const seedMeasuredValue = Effect.fn('CatalogSearchSourcePostgres.seedMeasuredValue')(function* seedMeasuredValue(
  admin: Client,
  tenant: string,
  product: string,
  amount: string,
) {
  const [definition, type, set] = [yield* uuid, yield* uuid, yield* uuid];
  const reason = 'Measured Search hand-over';
  const unit = 'mm';
  yield* admin.withTransaction(
    Effect.all(
      [
        admin.unsafe(
          `insert into catalog.attribute_definitions
          (tenant_id, attribute_definition_id, name, meaning, value_kind, multiplicity, applicable_levels,
           measured_quantity, canonical_unit, decimal_places, created_by_action_invocation_id, created_by_principal_id)
          values ($1, $2, 'Length', 'Outer length', 'MEASUREMENT', 'SINGLE', array['PRODUCT'], 'length', $3, 2,
           gen_random_uuid(), gen_random_uuid())`,
          [tenant, definition, unit],
        ),
        admin.unsafe(
          `insert into catalog.attribute_definition_revisions
          (tenant_id, attribute_definition_id, revision, name, meaning, value_kind, controlled_value_kind, multiplicity,
           applicable_levels, measured_quantity, canonical_unit, minimum_value, maximum_value, decimal_places,
           allows_unknown, allows_none, allows_not_applicable, effective_at, reason, evidence_refs, action_invocation_id,
           acting_principal_id)
          select tenant_id, attribute_definition_id, current_revision, name, meaning, value_kind, controlled_value_kind,
           multiplicity, applicable_levels, measured_quantity, canonical_unit, minimum_value, maximum_value,
           decimal_places, allows_unknown, allows_none, allows_not_applicable, $3::timestamptz, $4, array[]::text[],
           gen_random_uuid(), gen_random_uuid()
          from catalog.attribute_definitions where (tenant_id, attribute_definition_id) = ($1, $2)`,
          [tenant, definition, pastInstant, reason],
        ),
        admin.unsafe(
          `insert into catalog.product_types
          (tenant_id, product_type_id, name, created_by_action_invocation_id, created_by_principal_id)
          values ($1, $2, 'Measured', gen_random_uuid(), gen_random_uuid())`,
          [tenant, type],
        ),
        admin.unsafe(
          `insert into catalog.product_type_revisions
          (tenant_id, product_type_id, revision, effective_at, reason, action_invocation_id, acting_principal_id)
          values ($1, $2, 1, $3::timestamptz, $4, gen_random_uuid(), gen_random_uuid())`,
          [tenant, type, pastInstant, reason],
        ),
        admin.unsafe(
          `insert into catalog.product_type_revision_attributes
          (tenant_id, product_type_id, revision, attribute_definition_id, level, requirement)
          values ($1, $2, 1, $3, 'PRODUCT', 'OPTIONAL')`,
          [tenant, type, definition],
        ),
        admin.unsafe(
          `insert into catalog.product_type_assignments
          (tenant_id, product_id, product_type_id, assigned_by_action_invocation_id, assigned_by_principal_id)
          values ($1, $2, $3, gen_random_uuid(), gen_random_uuid())`,
          [tenant, product, type],
        ),
        admin.unsafe(
          `insert into catalog.product_type_assignment_events
          (tenant_id, product_id, assignment_revision, previous_product_type_id, next_product_type_id,
           reason, action_invocation_id, acting_principal_id)
          select tenant_id, product_id, 1, null, product_type_id,
           $3, assigned_by_action_invocation_id, assigned_by_principal_id
          from catalog.product_type_assignments where (tenant_id, product_id) = ($1, $2)`,
          [tenant, product, reason],
        ),
        admin.unsafe(
          `insert into catalog.product_attribute_applicability
          (tenant_id, product_id, attribute_definition_id, current_revision, product_level, variant_level)
          values ($1, $2, $3, 1, true, false)`,
          [tenant, product, definition],
        ),
        admin.unsafe(
          `insert into catalog.product_attribute_applicability_revisions
          (tenant_id, product_id, attribute_definition_id, revision, product_level, variant_level,
           reason, evidence_refs, action_invocation_id, acting_principal_id)
          values ($1, $2, $3, 1, true, false, $4, array[]::text[], gen_random_uuid(), gen_random_uuid())`,
          [tenant, product, definition, reason],
        ),
        admin.unsafe(
          `insert into catalog.attribute_value_sets
          (tenant_id, attribute_value_set_id, product_id, attribute_definition_id, variant_id)
          values ($1, $2, $3, $4, null)`,
          [tenant, set, product, definition],
        ),
        admin.unsafe(
          `insert into catalog.attribute_value_items
          (tenant_id, attribute_value_set_id, attribute_definition_id, ordinal, value_kind, numeric_value, unit)
          values ($1, $2, $3, 0, 'MEASUREMENT', $4::numeric, $5)`,
          [tenant, set, definition, amount, unit],
        ),
        admin.unsafe(
          `insert into catalog.attribute_value_revisions
          (tenant_id, attribute_value_set_id, revision, change_kind, value_snapshot,
           reason, evidence_refs, action_invocation_id, acting_principal_id)
          values ($1, $2, 1, 'SET', jsonb_build_object('attributeDefinitionRevision', 1,
           'productTypeId', $3::text, 'productTypeRevision', 1, 'sourceProductValueRevision', null,
           'values', jsonb_build_array(jsonb_build_object('amount', $4::numeric, 'kind', 'MEASUREMENT', 'unit', $5::text))),
           $6, array[]::text[], gen_random_uuid(), gen_random_uuid())`,
          [tenant, set, type, amount, unit, reason],
        ),
      ],
      inOrder,
    ),
  );
  yield* addGrant(admin, tenant, {
    attributeDefinitionId: definition,
    field: 'ATTRIBUTE_VALUE',
    memberVariantId: null,
    resourceId: product,
    resourceType: productType,
    use: 'FACET',
  });
  return definition;
});

interface UnitRevisionFixture {
  readonly base?: { readonly numerator: string; readonly unitId: string };
  readonly effectiveFrom: string;
  readonly effectiveTo?: string;
}

/** A merchant's own length Unit with its recorded revisions. */
const addLengthUnit = (
  admin: Client,
  tenant: string,
  unit: string,
  code: string,
  revisions: readonly UnitRevisionFixture[],
) =>
  admin.withTransaction(
    Effect.all(
      [
        admin.unsafe('insert into catalog.configuration_units (tenant_id, unit_id, code) values ($1, $2, $3)', [
          tenant,
          unit,
          code,
        ]),
        ...revisions.map(({ base, effectiveFrom, effectiveTo }, index) =>
          admin.unsafe(
            `insert into catalog.configuration_unit_revisions
            (tenant_id, unit_id, revision, meaning, dimension, lifecycle_state, effective_from, effective_to, reason,
             evidence_refs, base_unit_id, base_unit_revision, base_numerator, base_denominator, action_invocation_id,
             acting_principal_id)
            values ($1, $2, $3, $4, 'length', 'ACTIVE', $5::timestamptz, $10::timestamptz, 'Merchant unit',
             array['merchant:unit'], $6, $7, $8, $9, gen_random_uuid(), gen_random_uuid())`,
            [
              tenant,
              unit,
              index + 1,
              `Merchant unit ${code}`,
              effectiveFrom,
              base?.unitId ?? null,
              base === undefined ? null : 1,
              base?.numerator ?? null,
              base === undefined ? null : '1',
              effectiveTo ?? null,
            ],
          ),
        ),
      ],
      inOrder,
    ),
  );

interface BindingDecision {
  readonly state: 'BOUND' | 'RETIRED';
  readonly unitRevision: number;
}

/** One more decision of a binding, and its head advanced to it, as the head guards require. */
const appendBindingDecision = (
  admin: Client,
  tenant: string,
  binding: string,
  unit: string,
  revision: number,
  { state, unitRevision }: BindingDecision,
) =>
  Effect.all(
    [
      admin.unsafe(
        `insert into catalog.discovery_unit_binding_revisions
        (tenant_id, binding_id, revision, unit_id, unit_revision, state, reason, action_invocation_id, acting_principal_id)
        values ($1, $2, $3, $4, $5, $6, 'Merchant binding', gen_random_uuid(), gen_random_uuid())`,
        [tenant, binding, revision, unit, unitRevision, state],
      ),
      admin.unsafe(
        'update catalog.discovery_unit_bindings set current_revision = $3 where tenant_id = $1 and binding_id = $2',
        [tenant, binding, revision],
      ),
    ],
    inOrder,
  );

/** A symbol binding and its decisions, each naming the Unit revision the merchant approved. */
const addUnitBinding = Effect.fn('CatalogSearchSourcePostgres.addUnitBinding')(function* addUnitBinding(
  admin: Client,
  tenant: string,
  definition: string,
  symbol: string,
  unit: string,
  decisions: readonly BindingDecision[],
) {
  const binding = yield* uuid;
  yield* admin.withTransaction(
    Effect.all(
      [
        admin.unsafe(
          `insert into catalog.discovery_unit_bindings
          (tenant_id, binding_id, attribute_definition_id, unit_symbol, current_revision) values ($1, $2, $3, $4, 1)`,
          [tenant, binding, definition, symbol],
        ),
        ...decisions.map((decision, index) => appendBindingDecision(admin, tenant, binding, unit, index + 1, decision)),
      ],
      inOrder,
    ),
  );
  return binding;
});

const unitRefOf = (tenantId: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType: 'commerce.catalog.unit',
  tenantId,
});

const measuredHandOverScenario = Effect.gen(function* measuredHandOver() {
  const { admin, principalId, runtime } = yield* setup();
  const tenant = yield* uuid;
  yield* addClassificationFence(admin, tenant);
  const [measured, moved, left, lapsed] = [yield* uuid, yield* uuid, yield* uuid, yield* uuid];
  yield* addTitledProduct(admin, tenant, measured, 'Measured product');
  yield* addTitledProduct(admin, tenant, moved, 'Revised Unit, binding moved');
  yield* addTitledProduct(admin, tenant, left, 'Revised Unit, binding left');
  yield* addTitledProduct(admin, tenant, lapsed, 'Revised Unit, later window expired');
  const scope = scopeFor(tenant, principalId);
  const valuesOf = (product: string) =>
    inTenant(runtime, scope, (transaction) =>
      source(transaction, { _tag: 'BY_REFS', locale, productRefs: [refOf(tenant, product)] }),
    ).pipe(Effect.map((response) => candidateOf(refsOf(response)[0]).productValues.map(({ value }) => value)));
  const inUnit = (unit: string, revision = 1) => ({ revision, unitRef: unitRefOf(tenant, unit) });

  // The Tenant's own base-less mm and cm Units, both BOUND on the attribute: Catalog's
  // standard fact hands Search the cm amount of each mm value, and nothing else.
  const [millimetre, centimetre, metre, revised] = [yield* uuid, yield* uuid, yield* uuid, yield* uuid];
  yield* addLengthUnit(admin, tenant, millimetre, 'mm', [{ effectiveFrom: pastInstant }]);
  yield* addLengthUnit(admin, tenant, centimetre, 'cm', [{ effectiveFrom: pastInstant }]);
  const length = yield* seedMeasuredValue(admin, tenant, measured, '80');
  yield* addUnitBinding(admin, tenant, length, 'mm', millimetre, [{ state: 'BOUND', unitRevision: 1 }]);
  const centimetres = yield* addUnitBinding(admin, tenant, length, 'cm', centimetre, [
    { state: 'BOUND', unitRevision: 1 },
  ]);
  expect(yield* valuesOf(measured)).toEqual([
    {
      amount: '80',
      dimension: 'length',
      equivalents: [{ amount: '8', dimension: 'length', unit: inUnit(centimetre) }],
      kind: 'MEASUREMENT',
      unit: inUnit(millimetre),
    },
  ]);
  // A RETIRED cm binding is withdrawn from Search: the mm value carries no cm amount.
  yield* admin.withTransaction(
    appendBindingDecision(admin, tenant, centimetres, centimetre, 2, { state: 'RETIRED', unitRevision: 1 }),
  );
  expect(yield* valuesOf(measured)).toEqual([
    { amount: '80', dimension: 'length', kind: 'MEASUREMENT', unit: inUnit(millimetre) },
  ]);

  // A published Unit revised to add a base: the binding moved to the new revision keeps
  // publishing, the binding left on the superseded revision publishes nothing.
  yield* addLengthUnit(admin, tenant, metre, 'm', [{ effectiveFrom: pastInstant }]);
  yield* addLengthUnit(admin, tenant, revised, 'revised', [
    { effectiveFrom: pastInstant },
    { base: { numerator: '0.001', unitId: metre }, effectiveFrom: '2026-01-02T00:00:00Z' },
  ]);
  const movedLength = yield* seedMeasuredValue(admin, tenant, moved, '80');
  const leftLength = yield* seedMeasuredValue(admin, tenant, left, '80');
  yield* addUnitBinding(admin, tenant, movedLength, 'mm', revised, [
    { state: 'BOUND', unitRevision: 1 },
    { state: 'BOUND', unitRevision: 2 },
  ]);
  yield* addUnitBinding(admin, tenant, leftLength, 'mm', revised, [{ state: 'BOUND', unitRevision: 1 }]);
  expect(yield* valuesOf(moved)).toEqual([
    {
      amount: '80',
      dimension: 'length',
      equivalents: [{ amount: '0.08', dimension: 'length', unit: inUnit(metre) }],
      kind: 'MEASUREMENT',
      unit: inUnit(revised, 2),
    },
  ]);
  expect(yield* valuesOf(left)).toEqual([]);

  // A later revision with a window that has expired still ended the earlier open revision, as
  // ConfigurationUnitPersistence.readCurrent reads it: the Unit has no revision in force, so the
  // binding on revision 1 publishes nothing, though no revision competes with it any more.
  const windowed = yield* uuid;
  yield* addLengthUnit(admin, tenant, windowed, 'windowed', [
    { effectiveFrom: pastInstant },
    { effectiveFrom: '2026-03-01T00:00:00Z', effectiveTo: '2026-04-01T00:00:00Z' },
  ]);
  const lapsedLength = yield* seedMeasuredValue(admin, tenant, lapsed, '80');
  yield* addUnitBinding(admin, tenant, lapsedLength, 'mm', windowed, [{ state: 'BOUND', unitRevision: 1 }]);
  expect(yield* valuesOf(lapsed)).toEqual([]);
});

// ---------------------------------------------------------------------------------------------
// Every family a page statement carries answers exactly the rows of the family's own statement.

/** The rows one family query answers as a statement of its own, as the reader read each family before. */
const ownRows = (executor: Executor, query: SQL) =>
  executor
    .select({ row: sql<Schema.Json>`to_jsonb(own_family)` })
    .from(sql`(${query}) as own_family`)
    .pipe(Effect.map((rows) => rows.map(({ row }) => row)));

const decodeEnvelope = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Array(Schema.Json)));

/** The one envelope a page statement answers: each family's rows under its own name. */
const envelopeOf = <Family extends string>(executor: Executor, page: CatalogSearchFamilyStatement<Family>) =>
  executor
    .select({ families: sql<Schema.Json>`page_families.families` })
    .from(sql`(${page.statement}) as page_families`)
    .pipe(
      Effect.flatMap((rows) => {
        expect(rows).toHaveLength(1);
        return decodeEnvelope(rows[0]?.families);
      }),
    );

const canonicalRows = (rows: readonly Schema.Json[] | undefined) =>
  (rows ?? []).map((row) => JSON.stringify(row)).toSorted();

/**
 * The page statement answers exactly its families, and each family's rows equal, as a multiset, the
 * rows that family's own statement answers on the same snapshot. No family may be empty here, so the
 * equality is never vacuous.
 */
const expectFamiliesAsOwnStatements = Effect.fn('CatalogSearchSourcePostgres.expectFamiliesAsOwnStatements')(
  function* expectFamiliesAsOwnStatements<Family extends string>(
    executor: Executor,
    page: CatalogSearchFamilyStatement<Family>,
    own: Readonly<Record<Family, SQL>>,
  ) {
    const envelope = yield* envelopeOf(executor, page);
    expect(Object.keys(envelope).toSorted()).toEqual(page.families.toSorted());
    for (const family of page.families) {
      const rows = yield* ownRows(executor, own[family]);
      expect(rows.length, family).toBeGreaterThan(0);
      expect(canonicalRows(envelope[family]), family).toEqual(canonicalRows(rows));
    }
    return envelope;
  },
);

/** Exactly these facts, in any order: each matched by one row carrying at least the named fields. */
const expectFacts = (rows: readonly Schema.Json[] | undefined, facts: readonly object[]) => {
  expect(rows).toHaveLength(facts.length);
  expect(rows).toEqual(expect.arrayContaining(facts.map((fact) => expect.objectContaining(fact))));
};

const endedInstant = '2026-02-01T00:00:00Z';
const packageEdge = '2026-01-02T00:00:00Z';
const confirmedGtin = '4006381333931';
const unresolvedGtin = '96385074';
const variantName = 'Matná varianta';

/** One Variant's localized name in `nameLocale`, complete with its revision. */
const addVariantName = (admin: Client, tenant: string, product: string, variant: string, nameLocale: string) =>
  admin.withTransaction(
    Effect.all(
      [
        admin.unsafe(
          `insert into catalog.variant_localized_facts
          (tenant_id, product_id, variant_id, locale, current_revision, state, name)
          values ($1, $2, $3, $4, 1, 'SET', $5)`,
          [tenant, product, variant, nameLocale, variantName],
        ),
        admin.unsafe(
          `insert into catalog.variant_localized_fact_revisions
          (tenant_id, product_id, variant_id, locale, revision, state, name, reason, evidence_refs, action_invocation_id,
           acting_principal_id)
          values ($1, $2, $3, $4, 1, 'SET', $5, 'Variant name', array[]::text[], gen_random_uuid(), gen_random_uuid())`,
          [tenant, product, variant, nameLocale, variantName],
        ),
      ],
      inOrder,
    ),
  );

/** A GTIN of one Variant in `state`, complete with its first revision. */
const addGtin = (admin: Client, tenant: string, product: string, variant: string, gtin: string, state: string) =>
  admin.withTransaction(
    Effect.all(
      [
        admin.unsafe(
          `insert into catalog.commercial_gtin_assignments
          (tenant_id, gtin, product_id, variant_id, package_definition_id, state, current_revision)
          values ($1, $2, $3, $4, null, $5, 1)`,
          [tenant, gtin, product, variant, state],
        ),
        admin.unsafe(
          `insert into catalog.commercial_gtin_assignment_revisions
          (tenant_id, gtin, revision, product_id, variant_id, package_definition_id, state, attribution_evidence_ref,
           reason, effective_at, action_invocation_id, acting_principal_id)
          values ($1, $2, 1, $3, $4, null, $5, 'supplier:sheet', 'Initial GTIN', clock_timestamp(), gen_random_uuid(),
           gen_random_uuid())`,
          [tenant, gtin, product, variant, state],
        ),
      ],
      inOrder,
    ),
  );

/** The one value the Finish axis allows: the Variant's own recorded NONE. */
const noneValue = { kind: specialKind, state: 'NONE' } as const;

/** `definition` becomes the Product's one Variant axis at axis revision 2, with one allowed value. */
const addFinishAxis = (admin: Client, tenant: string, product: string, variant: string, definition: string) =>
  admin.withTransaction(
    Effect.all(
      [
        admin.unsafe(
          `insert into catalog.product_variant_axis_events
          (tenant_id,product_id,axis_revision,attribute_definition_ids,attribute_definition_revisions,reason,evidence_refs,action_invocation_id,acting_principal_id)
          values ($1,$2,2,array[$3::uuid],array[1]::integer[],'Finish axis',array[]::text[],gen_random_uuid(),gen_random_uuid())`,
          [tenant, product, definition],
        ),
        admin.unsafe(
          `insert into catalog.product_variant_axes
          (tenant_id,product_id,attribute_definition_id,axis_revision,definition_revision,ordinal)
          values ($1,$2,$3,2,1,0)`,
          [tenant, product, definition],
        ),
        admin.unsafe(
          `update catalog.product_variants set combination_axis_revision = 2
          where tenant_id = $1 and product_id = $2 and variant_id = $3`,
          [tenant, product, variant],
        ),
        admin.unsafe(
          `insert into catalog.product_variant_axis_allowance_events
          (tenant_id,product_id,attribute_definition_id,allowance_revision,axis_revision,definition_revision,value_count,reason,evidence_refs,action_invocation_id,acting_principal_id)
          values ($1,$2,$3,1,2,1,1,'Finish allowance',array[]::text[],gen_random_uuid(),gen_random_uuid())`,
          [tenant, product, definition],
        ),
        admin.unsafe(
          `insert into catalog.product_variant_axis_allowed_values
          (tenant_id,product_id,attribute_definition_id,allowance_revision,axis_revision,value_key,value_snapshot)
          values ($1,$2,$3,1,2,$4,$5::jsonb)`,
          [tenant, product, definition, allowedValueKeyHash(noneValue), JSON.stringify(noneValue)],
        ),
      ],
      inOrder,
    ),
  );

/** What one page of the every-family case seeded, to compare each family's facts with. */
interface EveryFamilyFixture {
  readonly asOf: DateTime.Utc;
  readonly centimetre: string;
  readonly ended: string;
  readonly finish: string;
  /** Every grant of the page's targets whose window holds at `asOf`. */
  readonly grants: readonly string[];
  readonly label: string;
  readonly length: string;
  readonly measured: string;
  readonly millimetre: string;
  readonly option: string;
  readonly product: string;
  readonly tenant: string;
  readonly variant: string;
}

/** Each page statement against the families read as their own statements, and the facts the seed implies. */
const readEveryFamily = Effect.fn('CatalogSearchSourcePostgres.readEveryFamily')(function* readEveryFamily(
  executor: Executor,
  fixture: EveryFamilyFixture,
) {
  const { asOf, finish, length, measured, product, tenant, variant } = fixture;
  const productIds = [product, measured];
  const page = { asOf, locale, productIds, tenantId: tenant };
  const inWindow = fixture.grants.map((grantId) => ({ grantId, inWindow: true }));

  const authority = yield* envelopeOf(executor, catalogSearchAuthorityPageStatement(tenant, locale, productIds, asOf));
  expectFacts(authority['grants'], [...inWindow, { grantId: fixture.ended, inWindow: false }]);
  expectFacts(authority['labels'], [{ labelId: fixture.label, locale }]);

  const codes = yield* expectFamiliesAsOwnStatements(
    executor,
    catalogSearchCodePageStatement({ productIds, tenantId: tenant }),
    catalogSearchCodeStatements({ productIds, tenantId: tenant }),
  );
  expectFacts(codes['gtins'], [{ code: confirmedGtin, state: 'CONFIRMED', variantId: variant }]);
  expectFacts(codes['skus'], [
    { code: 'SKU-NEW', revision: 1, state: 'CURRENT', variantId: variant },
    { code: 'SKU-OLD', revision: 2, state: 'HISTORICAL', variantId: variant },
  ]);

  const members = yield* expectFamiliesAsOwnStatements(
    executor,
    catalogSearchMemberPageStatement(page),
    catalogSearchMemberStatements(page),
  );
  expectFacts(members['allowances'], [
    { allowanceRevision: 1, attributeDefinitionId: finish, valueKey: allowedValueKeyHash(noneValue) },
  ]);
  expectFacts(members['axes'], [
    { attributeDefinitionId: finish, axisRevision: 2, definitionRevision: 1, ordinal: 0, productId: product },
  ]);
  expectFacts(members['axisHeads'], [{ axisRevision: 2, definitionIds: [finish], productId: product }]);
  expectFacts(members['localized'], [{ locale, name: variantName, variantId: variant }]);
  // The Option's content moved past the revision its role names: the PACKAGE_LEVEL case.
  expectFacts(members['packages'], [
    { definitionId: fixture.option, revision: 2, roleContentRevision: 1, variantId: variant },
  ]);
  expectFacts(members['values'], [
    { attributeDefinitionId: finish, specialState: 'UNKNOWN', variantId: null },
    { attributeDefinitionId: finish, specialState: 'NONE', variantId: variant },
  ]);
  expectFacts(members['variants'], [{ axisRevision: 2, productId: product, variantId: variant }]);

  const valueStatements = catalogSearchValueStatements(page);
  const values = yield* expectFamiliesAsOwnStatements(executor, catalogSearchValuePageStatement(page), valueStatements);
  expectFacts(values['rules'], [
    { attributeDefinitionId: finish, productId: product },
    { attributeDefinitionId: length, productId: measured },
  ]);
  expectFacts(values['sets'], [
    { attributeDefinitionId: finish, productId: product, variantId: null },
    { attributeDefinitionId: finish, productId: product, variantId: variant },
    { attributeDefinitionId: length, productId: measured, variantId: null },
  ]);
  expectFacts(values['units'], [
    {
      attributeDefinitionId: length,
      eligible: true,
      productId: measured,
      unitId: fixture.millimetre,
      unitSymbol: 'mm',
    },
  ]);
  expectFacts(values['variants'], [{ productId: product, variantId: variant }]);
  expectFacts(values['standardConversions'], [
    { denominator: '1', fromSymbol: 'cm', measuredQuantity: 'length', numerator: '10', toSymbol: 'mm' },
    { denominator: '10', fromSymbol: 'mm', measuredQuantity: 'length', numerator: '1', toSymbol: 'cm' },
  ]);
  // The Tenant-wide families stay statements of their own, read as rows.
  expectFacts(yield* ownRows(executor, valueStatements.conversions), [
    { current: true, revision: 1, unitId: fixture.millimetre },
    { current: true, revision: 1, unitId: fixture.centimetre },
  ]);
  expectFacts(yield* ownRows(executor, valueStatements.unitSymbols), [
    { attributeDefinitionId: length, eligible: true, unitId: fixture.millimetre, unitSymbol: 'mm' },
    { attributeDefinitionId: length, eligible: true, unitId: fixture.centimetre, unitSymbol: 'cm' },
  ]);
});

it.layer(Layer.merge(services, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'Guest catch-up drops only the Category authority subtree and refuses ambiguous or time-changing suffixes',
    () =>
      Effect.gen(function* categoryAuthorityFence() {
        const { admin, principalId, runtime } = yield* setup();
        const tenant = yield* uuid;
        const scope = scopeFor(tenant, principalId);
        const [parent, child] = [yield* uuid, yield* uuid];
        const [direct, descendant, other] = [yield* uuid, yield* uuid, yield* uuid];
        const presented = [direct, descendant, other];
        yield* addClassificationFence(admin, tenant);
        yield* addCategory(admin, tenant, parent, null);
        yield* addCategory(admin, tenant, child, parent);
        yield* Effect.forEach(presented, (id) => addTitledProduct(admin, tenant, id, 'Product'), inOrder);
        yield* assignCategory(admin, tenant, direct, parent);
        yield* assignCategory(admin, tenant, descendant, child);
        const variant = yield* addVariant(admin, tenant, other);

        const basis = inTenant(runtime, scope, (tx) => clockBasis(tx, tenant));
        const dropsSince = (before: CatalogSearchBasis) =>
          inTenant(runtime, scope, (tx) => observeGuestClassificationFence(tx, before, presented)).pipe(
            Effect.map((verdict) => {
              expect(verdict.searchBasis).toBe('STALE');
              return 'catchUp' in verdict ? verdict.catchUp?.productIds.toSorted() : undefined;
            }),
          );

        const bumpHierarchy = admin.unsafe(
          `update catalog.product_category_hierarchy_revisions set hierarchy_revision = hierarchy_revision + 1
        where tenant_id = $1`,
          [tenant],
        );
        // Catalog retires only a Category without children or assignments, so a retirement names no Product.
        const beforeApproval = yield* basis;
        const unused = yield* seedPublicCategory(admin, tenant, 'Unassigned', 'none');
        const retire = admin.unsafe(
          `update catalog.product_categories set lifecycle_state = 'RETIRED', current_revision = 2
        where tenant_id = $1 and category_id = $2`,
          [tenant, unused],
        );
        yield* admin.withTransaction(Effect.all([retire, bumpHierarchy], inOrder));
        expect(yield* dropsSince(beforeApproval)).toEqual([]);

        const subtree = [direct, descendant].toSorted();
        const beforeRename = yield* basis;
        const rename = admin.unsafe(
          `update catalog.product_categories set name = 'Renamed', current_revision = 2
        where tenant_id = $1 and category_id = $2`,
          [tenant, parent],
        );
        yield* admin.withTransaction(Effect.all([rename, bumpHierarchy], inOrder));
        expect(yield* dropsSince(beforeRename)).toEqual(subtree);
        const beforeChild = yield* basis;
        yield* addGrant(admin, tenant, categoryGrant(child));
        expect(yield* dropsSince(beforeChild)).toEqual([descendant]);
        const beforeParent = yield* basis;
        const identity = yield* addGrant(admin, tenant, categoryGrant(parent));
        expect(yield* dropsSince(beforeParent)).toEqual(subtree);
        const beforeLabel = yield* basis;
        yield* addCategoryLabel(admin, tenant, parent, [['Public', 'APPROVED']]);
        expect(yield* dropsSince(beforeLabel)).toEqual(subtree);
        const beforeLabelGrant = yield* basis;
        yield* addGrant(admin, tenant, { ...categoryGrant(parent), field: 'CATEGORY_LABEL', language: locale });
        expect(yield* dropsSince(beforeLabelGrant)).toEqual(subtree);
        const beforeRevocation = yield* basis;
        yield* revokeGrant(admin, tenant, identity);
        expect(yield* dropsSince(beforeRevocation)).toEqual(subtree);

        // The former descendant left the revoked subtree, but the move itself still names the child.
        const detach = admin.unsafe(
          `update catalog.product_categories set parent_category_id = null, current_revision = 2
        where tenant_id = $1 and category_id = $2`,
          [tenant, child],
        );
        yield* admin.withTransaction(Effect.all([detach, bumpHierarchy], inOrder));
        expect(yield* dropsSince(beforeRevocation)).toEqual(subtree);

        // One unrelated authority marker defeats the entire suffix, even alongside a keyed revocation.
        yield* addGrant(admin, tenant, variantGrant('VARIANT_IDENTITY', variant, display));
        expect(yield* dropsSince(beforeRevocation)).toBeUndefined();
        const beforeAmbiguous = yield* basis;
        yield* addGrant(admin, tenant, { ...categoryGrant(parent), memberVariantId: variant });
        expect(yield* dropsSince(beforeAmbiguous)).toBeUndefined();
        const beforeEdge = yield* basis;
        yield* addGrant(admin, tenant, { ...categoryGrant(child), use: 'FACET' }, subMillisecondEdge);
        expect(yield* dropsSince(beforeEdge)).toBeUndefined();
      }),
    heavy,
  );

  suite.effect(
    'Search catch-up names the Products under a changed Category and keeps the shared counters unbounded',
    () => keyedCategoryImpactsScenario,
    heavy,
  );

  suite.effect(
    'stamps each Product with the digest of its own public classification and of nothing else in the hierarchy',
    () =>
      Effect.gen(function* ownClassificationDigest() {
        const { admin, principalId, runtime } = yield* setup();
        const tenant = yield* uuid;
        const scope = scopeFor(tenant, principalId);
        const [parent, child, sibling, spare] = [yield* uuid, yield* uuid, yield* uuid, yield* uuid];
        const [direct, descendant, other, bare] = [yield* uuid, yield* uuid, yield* uuid, yield* uuid];
        const products = [direct, descendant, other, bare];
        yield* addClassificationFence(admin, tenant);
        yield* addCategory(admin, tenant, parent, null);
        yield* addCategory(admin, tenant, child, parent);
        yield* addCategory(admin, tenant, sibling, null);
        const parentGrant = yield* addGrant(admin, tenant, categoryGrant(parent));
        yield* addGrant(admin, tenant, categoryGrant(child));
        yield* addGrant(admin, tenant, categoryGrant(sibling));
        yield* Effect.forEach(products, (id) => addTitledProduct(admin, tenant, id, 'Product'), inOrder);
        yield* assignCategory(admin, tenant, direct, parent);
        yield* assignCategory(admin, tenant, descendant, child);
        yield* assignCategory(admin, tenant, other, sibling);
        const bumpHierarchy = admin.unsafe(
          `update catalog.product_category_hierarchy_revisions set hierarchy_revision = hierarchy_revision + 1
        where tenant_id = $1`,
          [tenant],
        );

        const candidates = inTenant(runtime, scope, rootPage).pipe(
          Effect.map(
            (response) =>
              new Map(
                pageOf(response).rows.map((row) => {
                  const candidate = candidateOf(row);
                  return [candidate.productRef.resourceId, candidate] as const;
                }),
              ),
          ),
        );
        type Candidates = Effect.Success<typeof candidates>;
        /** The Products whose classification digest moved; every other candidate stays byte-identical. */
        const movedBetween = (before: Candidates, after: Candidates) => {
          const digestOf = (read: Candidates, id: string) => read.get(id)?.vector.classification.digest;
          const moved = products.filter((id) => digestOf(before, id) !== digestOf(after, id));
          const rewritten = products.filter((id) => JSON.stringify(before.get(id)) !== JSON.stringify(after.get(id)));
          expect(rewritten).toEqual(moved);
          return moved;
        };
        const advanceClassification = Effect.fn('CatalogSearchSourcePostgres.classificationStep')(
          function* classificationStep<E>(
            before: Candidates,
            change: Effect.Effect<unknown, E, SecureRandom.SecureRandom>,
          ) {
            yield* change;
            const after = yield* candidates;
            return { after, moved: movedBetween(before, after) };
          },
        );

        const initial = yield* candidates;
        expect(products.map((id) => initial.get(id)?.vector.classification.state)).toEqual([
          'PRESENT',
          'PRESENT',
          'PRESENT',
          'ESTABLISHED_EMPTY',
        ]);
        expect(initial.get(descendant)?.vector.classification.digest).not.toBe(
          initial.get(direct)?.vector.classification.digest,
        );

        // A use granted on the sibling root changes only the Product assigned to it.
        const used = yield* advanceClassification(
          initial,
          addGrant(admin, tenant, { ...categoryGrant(sibling), use: 'FACET' }),
        );
        expect(used.moved).toEqual([other]);
        // A label published on the child changes only the Product that reaches it.
        const labelled = yield* advanceClassification(
          used.after,
          Effect.all(
            [
              addCategoryLabel(admin, tenant, child, [['Vrtačky', 'APPROVED']]),
              addGrant(admin, tenant, { ...categoryGrant(child), field: 'CATEGORY_LABEL', language: locale }),
            ],
            inOrder,
          ),
        );
        expect(labelled.moved).toEqual([descendant]);
        // Moving the child under the sibling changes only the Product whose ancestry moved.
        const move = admin.unsafe(
          `update catalog.product_categories set parent_category_id = $3, current_revision = 2
        where tenant_id = $1 and category_id = $2`,
          [tenant, child, sibling],
        );
        const moved = yield* advanceClassification(
          labelled.after,
          admin.withTransaction(Effect.all([move, bumpHierarchy], inOrder)),
        );
        expect(moved.moved).toEqual([descendant]);
        // A new Category retired again, both moving the tenant counters, changes no Product at all.
        const retire = admin.unsafe(
          `update catalog.product_categories set lifecycle_state = 'RETIRED', current_revision = 2
        where tenant_id = $1 and category_id = $2`,
          [tenant, spare],
        );
        const retired = yield* advanceClassification(
          moved.after,
          Effect.all(
            [
              admin.withTransaction(Effect.all([addCategory(admin, tenant, spare, null), bumpHierarchy], inOrder)),
              admin.withTransaction(Effect.all([retire, bumpHierarchy], inOrder)),
            ],
            inOrder,
          ),
        );
        expect(retired.moved).toEqual([]);
        // Revoking the parent's grant changes only the Product still under the parent.
        const revoked = yield* advanceClassification(retired.after, revokeGrant(admin, tenant, parentGrant));
        expect(revoked.moved).toEqual([direct]);
        expect(revoked.after.get(direct)?.vector.classification.state).toBe('ESTABLISHED_EMPTY');
      }),
    heavy,
  );

  suite.effect(
    "moves the classification digest with the Product's own assignment, added and removed, and with no other Product's",
    () =>
      Effect.gen(function* ownAssignmentDigest() {
        const { admin, products, runtime, scope, tenant } = yield* digestTenant(2);
        const [own, other] = [products[0] ?? '', products[1] ?? ''];
        const root = yield* addPublicCategory(admin, tenant, null);
        const leaf = yield* addPublicCategory(admin, tenant, root);
        const assignment = (kind: 'addAssignment' | 'removeAssignment', productId: string) =>
          categoryOwnerWrite(runtime, scope, (categories, base) =>
            categories[kind]({ ...base, categoryId: leaf, productId }),
          );
        const read = candidatesById(runtime, scope);

        const initial = yield* read;
        expect([own, other].map((id) => initial.get(id)?.vector.classification.state)).toEqual([
          'ESTABLISHED_EMPTY',
          'ESTABLISHED_EMPTY',
        ]);
        // The Product's own assignment added: its digest moves, the other Product's stays.
        expect(yield* assignment('addAssignment', own)).toBe('added');
        const assigned = yield* read;
        expect(digestMoved(initial, assigned)).toEqual([own]);
        expect(assigned.get(own)?.vector.classification.state).toBe('PRESENT');
        // Another Product's assignment added and removed again: the first Product's digest never moves.
        expect(yield* assignment('addAssignment', other)).toBe('added');
        const otherAssigned = yield* read;
        expect(digestMoved(assigned, otherAssigned)).toEqual([other]);
        expect(otherAssigned.get(other)?.vector.classification).toEqual(assigned.get(own)?.vector.classification);
        expect(yield* assignment('removeAssignment', other)).toBe('removed');
        const otherRemoved = yield* read;
        expect(digestMoved(otherAssigned, otherRemoved)).toEqual([other]);
        expect(otherRemoved).toEqual(assigned);
        // The Product's own assignment removed: its digest moves back to the empty classification's.
        expect(yield* assignment('removeAssignment', own)).toBe('removed');
        const removed = yield* read;
        expect(digestMoved(otherRemoved, removed)).toEqual([own]);
        expect(removed).toEqual(initial);
      }),
    heavy,
  );

  suite.effect(
    'keeps the digest of a Product whose Category Catalog cannot retire, and moves it only with the withdrawal',
    () =>
      Effect.gen(function* retirementDigest() {
        const { admin, products, runtime, scope, tenant } = yield* digestTenant(2);
        const [own, other] = [products[0] ?? '', products[1] ?? ''];
        const root = yield* addPublicCategory(admin, tenant, null);
        const reached = yield* addPublicCategory(admin, tenant, root);
        const unrelated = yield* addPublicCategory(admin, tenant, null);
        yield* assignCategory(admin, tenant, own, reached);
        yield* assignCategory(admin, tenant, other, root);
        const retire = (categoryId: string) =>
          categoryOwnerWrite(runtime, scope, (categories, base) =>
            categories.retireCategory({ ...base, categoryId, expectedRevision: 1 }),
          );
        const read = candidatesById(runtime, scope);

        const initial = yield* read;
        // Catalog never retires a Category a Product reaches: neither one with an assignment nor one with a child.
        // So no retirement can leave a Product reaching a retired Category, and neither refusal moves a digest.
        expect(yield* retire(reached)).toBe('refused: Category has assignments');
        expect(yield* retire(root)).toBe('refused: Category has children');
        expect(digestMoved(initial, yield* read)).toEqual([]);
        // An unrelated Category retired, moving the tenant counters: no Product's digest moves.
        expect(yield* retire(unrelated)).toBe('retired');
        const unrelatedRetired = yield* read;
        expect(digestMoved(initial, unrelatedRetired)).toEqual([]);
        // The Product stops reaching its Category: its digest moves at the withdrawal, which is the change of its
        // public classification, and the retirement that Catalog now accepts moves nothing.
        const withdrawn = yield* categoryOwnerWrite(runtime, scope, (categories, base) =>
          categories.removeAssignment({ ...base, categoryId: reached, productId: own }),
        );
        expect(withdrawn).toBe('removed');
        const afterWithdrawal = yield* read;
        expect(digestMoved(unrelatedRetired, afterWithdrawal)).toEqual([own]);
        expect(yield* retire(reached)).toBe('retired');
        expect(digestMoved(afterWithdrawal, yield* read)).toEqual([]);
      }),
    heavy,
  );

  suite.effect(
    'moves the digest when a label grant of a Category the Product reaches is revoked, and only then',
    () =>
      Effect.gen(function* labelGrantDigest() {
        const { admin, products, runtime, scope, tenant } = yield* digestTenant(2);
        const [own, other] = [products[0] ?? '', products[1] ?? ''];
        const [reached, unrelated] = [
          yield* addPublicCategory(admin, tenant, null),
          yield* addPublicCategory(admin, tenant, null),
        ];
        const labelGrant = (category: string) =>
          addGrant(admin, tenant, { ...categoryGrant(category), field: 'CATEGORY_LABEL', language: locale });
        yield* addCategoryLabel(admin, tenant, reached, [['Vrtačky', 'APPROVED']]);
        yield* addCategoryLabel(admin, tenant, unrelated, [['Zahrada', 'APPROVED']]);
        const reachedLabel = yield* labelGrant(reached);
        const unrelatedLabel = yield* labelGrant(unrelated);
        yield* assignCategory(admin, tenant, own, reached);
        yield* assignCategory(admin, tenant, other, unrelated);
        const read = candidatesById(runtime, scope);

        const initial = yield* read;
        expect(initial.get(own)?.categories.direct[0]?.label?.text).toBe('Vrtačky');
        // The label grant of a Category the Product does not reach revoked: its digest stays.
        yield* revokeGrant(admin, tenant, unrelatedLabel);
        const unrelatedRevoked = yield* read;
        expect(digestMoved(initial, unrelatedRevoked)).toEqual([other]);
        // The label grant of its own Category revoked: the label leaves its classification and its digest moves.
        yield* revokeGrant(admin, tenant, reachedLabel);
        const revoked = yield* read;
        expect(digestMoved(unrelatedRevoked, revoked)).toEqual([own]);
        expect(revoked.get(own)?.categories.direct[0]?.label).toBeUndefined();
      }),
    heavy,
  );

  suite.effect(
    'moves the digest with the text of a label the Product reaches, never with its revision alone',
    () =>
      Effect.gen(function* labelTextDigest() {
        const { admin, products, runtime, scope, tenant } = yield* digestTenant(2);
        const [own, other] = [products[0] ?? '', products[1] ?? ''];
        const root = yield* addPublicCategory(admin, tenant, null);
        const reached = yield* addPublicCategory(admin, tenant, root);
        const unrelated = yield* addPublicCategory(admin, tenant, null);
        const labelGrant = (category: string) =>
          addGrant(admin, tenant, { ...categoryGrant(category), field: 'CATEGORY_LABEL', language: locale });
        // The Product reaches the root's label through an ancestor path, the other Product an unrelated label.
        const rootLabel = yield* addCategoryLabel(admin, tenant, root, [['Nářadí', 'APPROVED']]);
        const unrelatedLabel = yield* addCategoryLabel(admin, tenant, unrelated, [['Zahrada', 'APPROVED']]);
        yield* labelGrant(root);
        yield* labelGrant(unrelated);
        yield* assignCategory(admin, tenant, own, reached);
        yield* assignCategory(admin, tenant, other, unrelated);
        const read = candidatesById(runtime, scope);
        const ancestorLabel = (candidates: CandidatesById) => candidates.get(own)?.categories.ancestors[0]?.label;

        const initial = yield* read;
        expect(ancestorLabel(initial)).toMatchObject({ revision: 1, text: 'Nářadí' });
        // An unrelated label renamed: only the Product reaching it moves.
        yield* approveCategoryLabel(admin, tenant, unrelatedLabel, 2, 'Zahrádka');
        const unrelatedRenamed = yield* read;
        expect(digestMoved(initial, unrelatedRenamed)).toEqual([other]);
        // The label it reaches renamed: its digest moves.
        yield* approveCategoryLabel(admin, tenant, rootLabel, 2, 'Kladiva');
        const renamed = yield* read;
        expect(digestMoved(unrelatedRenamed, renamed)).toEqual([own]);
        expect(ancestorLabel(renamed)).toMatchObject({ revision: 2, text: 'Kladiva' });
        // The same text approved again: no text, locale or use changed, so the public classification and its digest
        // stay; the document still names the new label revision, so the candidate and its document digest move.
        yield* approveCategoryLabel(admin, tenant, rootLabel, 3, 'Kladiva');
        const reapproved = yield* read;
        expect([...reapproved.values()].map(({ vector }) => vector.classification)).toEqual(
          [...renamed.values()].map(({ vector }) => vector.classification),
        );
        expect(ancestorLabel(reapproved)).toMatchObject({ revision: 3, text: 'Kladiva' });
        expect(reapproved.get(own)?.docDigest).not.toBe(renamed.get(own)?.docDigest);
        expect(reapproved.get(other)).toEqual(renamed.get(other));
      }),
    heavy,
  );

  suite.effect(
    'moves the digest when a second path reaches an ancestor the Product already reaches, and only then',
    () =>
      Effect.gen(function* secondPathDigest() {
        const { admin, products, runtime, scope, tenant } = yield* digestTenant(2);
        const [own, other] = [products[0] ?? '', products[1] ?? ''];
        // The Product sits in `first` under `ancestor` and in the root `second`; the other Product likewise in its own.
        const ancestor = yield* addPublicCategory(admin, tenant, null);
        const first = yield* addPublicCategory(admin, tenant, ancestor);
        const second = yield* addPublicCategory(admin, tenant, null);
        const otherAncestor = yield* addPublicCategory(admin, tenant, null);
        const otherFirst = yield* addPublicCategory(admin, tenant, otherAncestor);
        const otherSecond = yield* addPublicCategory(admin, tenant, null);
        yield* Effect.forEach(
          [
            [own, first],
            [own, second],
            [other, otherFirst],
            [other, otherSecond],
          ] as const,
          ([product, category]) => assignCategory(admin, tenant, product, category),
          inOrder,
        );
        const move = (categoryId: string, parentCategoryId: string) =>
          categoryOwnerWrite(runtime, scope, (categories, base) =>
            categories.moveCategory({ ...base, categoryId, expectedRevision: 1, parentCategoryId }),
          );
        const read = candidatesById(runtime, scope);

        const initial = yield* read;
        expect(viaOf(initial, own, ancestor)).toEqual([[first]]);
        // Another Product gains a second path to its own ancestor: only that Product moves.
        expect(yield* move(otherSecond, otherAncestor)).toBe('moved');
        const otherPath = yield* read;
        expect(digestMoved(initial, otherPath)).toEqual([other]);
        // The Product's other direct Category moves under the ancestor it already reaches: its direct Categories are
        // unchanged, but the ancestor is now reached through both, so its classification and digest move.
        expect(yield* move(second, ancestor)).toBe('moved');
        const secondPath = yield* read;
        expect(digestMoved(otherPath, secondPath)).toEqual([own]);
        expect(viaOf(secondPath, own, ancestor)).toEqual([[first, second].toSorted()]);
        expect(secondPath.get(own)?.categories.direct).toEqual(otherPath.get(own)?.categories.direct);
      }),
    heavy,
  );

  suite.effect(
    'names exactly 1,000 Products under a changed Category and answers 1,001 as unbounded, never as a cut set',
    () =>
      Effect.gen(function* keyedLookAhead() {
        const { admin, principalId, runtime } = yield* setup();
        const tenant = yield* uuid;
        const scope = scopeFor(tenant, principalId);
        yield* addClassificationFence(admin, tenant);
        const [parent, child] = [yield* uuid, yield* uuid];
        yield* addCategory(admin, tenant, parent, null);
        yield* addCategory(admin, tenant, child, parent);
        /** `count` new Products of the Tenant, each assigned to `category` in the same commit. */
        const assignedProducts = (count: number, category: string) =>
          admin.withTransaction(
            Effect.all(
              [
                admin.unsafe(
                  `insert into catalog.products
                  (tenant_id, product_id, name, lifecycle_state, created_by_action_invocation_id, created_by_principal_id)
                select $1, gen_random_uuid(), 'Owner name', 'ACTIVE', gen_random_uuid(), gen_random_uuid()
                from generate_series(1, $2::integer)`,
                  [tenant, count],
                ),
                // Every earlier Product already has an assignment, so the unassigned ones are exactly the new ones.
                admin.unsafe(
                  `insert into catalog.product_category_assignments
                  (tenant_id, product_id, category_id, assigned_by_action_invocation_id, assigned_by_principal_id)
                select p.tenant_id, p.product_id, $2, gen_random_uuid(), gen_random_uuid() from catalog.products p
                where p.tenant_id = $1 and not exists (
                  select 1 from catalog.product_category_assignments a
                  where a.tenant_id = p.tenant_id and a.product_id = p.product_id
                )`,
                  [tenant, category],
                ),
              ],
              inOrder,
            ),
          );
        const productIds = admin
          .unsafe<{ readonly product_id: string }>(
            'select product_id::text as product_id from catalog.products where tenant_id = $1 order by product_id',
            [tenant],
          )
          .pipe(Effect.map((rows) => rows.map(({ product_id: id }) => id)));
        // 998 parent-only, one child-only and one shared Product: 1,001 assignments of 1,000 distinct Products.
        // The child-only Product can sort first, so give the shared Product its own identity.
        yield* assignedProducts(998, parent);
        yield* assignedProducts(1, child);
        const shared = yield* uuid;
        yield* addProduct(admin, tenant, shared, active);
        yield* assignCategory(admin, tenant, shared, parent);
        yield* assignCategory(admin, tenant, shared, child);
        const all = yield* productIds;
        expect(all).toHaveLength(1000);
        yield* admin.unsafe(
          'analyze catalog.products, catalog.product_category_assignments, catalog.product_categories',
        );

        const basis = inTenant(runtime, scope, (tx) => clockBasis(tx, tenant));
        const namesSince = (before: CatalogSearchBasis) =>
          inTenant(runtime, scope, (tx) => impactsSince(tx, before)).pipe(
            Effect.map((response) => [...new Set(impactNamesOf(response).impacts)]),
          );
        const impacted = (before: CatalogSearchBasis) =>
          inTenant(runtime, scope, (tx) => impactedSince(tx, before)).pipe(Effect.map(({ answer }) => answer));

        // One Category marker alone: a name change of the parent, without the tenant counters (whose own marker is
        // unbounded) and without a grant (whose head and revision would write two markers sharing one keyed budget).
        const rename = (name: string) =>
          admin.unsafe(
            `update catalog.product_categories set name = $3, current_revision = current_revision + 1
          where tenant_id = $1 and category_id = $2`,
            [tenant, parent, name],
          );

        // Exactly 1,000 distinct Products: both reads name all of them, ascending.
        const beforeKeyed = yield* basis;
        yield* rename('Renamed');
        expect(yield* namesSince(beforeKeyed)).toEqual([all.join(' ')]);
        expect(impactedOf(yield* impacted(beforeKeyed)).map(({ resourceId }) => resourceId)).toEqual(all);

        // One more Product in the subtree: 1,001 distinct Products. Neither read presents any 1,000 of them as the set.
        yield* assignedProducts(1, child);
        expect(yield* productIds).toHaveLength(1001);
        const beforeUnbounded = yield* basis;
        yield* rename('Renamed again');
        expect(yield* namesSince(beforeUnbounded)).toEqual(['shared family']);
        expect(answerOf(yield* impacted(beforeUnbounded))).toBe('rebuild');
      }),
    heavy,
  );

  suite.effect(
    'the public_category_search routine ranks and limits public categories after all three grants and the current label',
    () =>
      Effect.gen(function* publicCategorySearch() {
        const { admin, principalId, runtime } = yield* setup();
        const tenant = yield* uuid;
        const seed = (title: string, omit: CategoryOmission, revisions?: readonly LabelRevision[]) =>
          seedPublicCategory(admin, tenant, title, omit, revisions);
        for (const omission of ['identity', 'display', 'match', 'future-match', 'wrong-language'] as const) {
          yield* seed('Židle', omission);
          yield* seed('Židle', omission);
        }
        // Fully granted, but the label that matched best is no longer the current approved decision.
        yield* seed('Židle', 'none', [
          ['Židle', 'APPROVED'],
          ['Stoly', 'APPROVED'],
        ]);
        yield* seed('Židle', 'none', [['Židle', 'RETIRED']]);
        // Hidden from customers, itself and through its parent, although each would rank first.
        const hiddenParent = yield* seed('Židle', 'none');
        yield* admin.unsafe(`update catalog.product_categories set hidden = true where category_id = $1`, [
          hiddenParent,
        ]);
        yield* admin.unsafe(`update catalog.product_categories set parent_category_id = $1 where category_id = $2`, [
          hiddenParent,
          yield* seed('Židle', 'none'),
        ]);
        const shown = yield* seed('Židle dřevěné', 'none');
        const trailing = yield* seed('Dřevěné židle', 'none');
        // Fully granted with the same label, but retired: a retired Category is never answered.
        const retired = yield* seed('Židle dřevěné', 'none');
        yield* admin.unsafe(
          `update catalog.product_categories set lifecycle_state = 'RETIRED', current_revision = 2
        where tenant_id = $1 and category_id = $2`,
          [tenant, retired],
        );
        // Another Tenant's fully granted Category is never answered.
        yield* seedPublicCategory(admin, yield* uuid, 'Židle dřevěné', 'none');
        const search = (query: string, wordPrefix: boolean, limit: number) =>
          inTenant(runtime, scopeFor(tenant, principalId), (transaction) =>
            transaction.invoke(publicCategorySearchRoutine, [locale, query, wordPrefix, limit]),
          );
        expect(yield* search('zidl', true, 1)).toEqual([{ categoryId: shown, title: 'Židle dřevěné' }]);
        // Leading match first, then every token anywhere; ties by label.
        expect(yield* search('zidle', false, 24)).toEqual([
          { categoryId: shown, title: 'Židle dřevěné' },
          { categoryId: trailing, title: 'Dřevěné židle' },
        ]);
        expect(yield* search('zidl', false, 24)).toEqual([]);
      }),
    heavy,
  );

  suite.effect(
    'Catalog hands Search public Category documents by page or key, the changes since an epoch and edge, and keyed hits',
    () =>
      Effect.gen(function* publicCategoryDocuments() {
        const { admin, principalId, runtime } = yield* setup();
        const tenant = yield* uuid;
        // Each statement answers one row with one column, `value`.
        const read = <Value, Encoded>(schema: Schema.Codec<Value, Encoded>, statement: ReturnType<typeof sql>) =>
          runtime
            .transaction((transaction) =>
              installOperationalScope(
                transaction,
                scopeFor(tenant, principalId),
                defineDatabaseIdentityEnrollment([]),
              ).pipe(Effect.andThen(transaction.execute<{ value: unknown }>(statement, 'objects'))),
            )
            .pipe(Effect.flatMap(([row]) => Schema.decodeUnknownEffect(schema)(row?.value)));
        const start = yield* read(Schema.String, sql`select epoch::text as value from catalog.search_source_basis()`);
        const documents = (after: string | null, ids: readonly string[] | null, limit: number) =>
          read(
            Schema.Array(PublicCategoryDocumentRowSchema),
            sql`select coalesce(jsonb_agg(to_jsonb(d) order by d."categoryId"), '[]'::jsonb) as value
            from catalog.public_category_documents(${tenant}::uuid, ${locale}, ${after}::uuid, ${uuidArray(ids)}, ${limit}::integer) d`,
          );
        const changesSince = (epoch: string, edgesAfter: string | null, limit = 1000) =>
          read(
            PublicCategoryChangesRowSchema,
            sql`select catalog.public_category_changes(${tenant}::uuid, ${epoch}::bigint, ${edgesAfter}::timestamptz, ${limit}::integer) as value`,
          );
        const hitsOf = (presented: readonly (readonly [string, number])[], covered: string) =>
          read(
            PublicCategoryHitsRowSchema,
            sql`select catalog.public_category_hits(${locale}, ${uuidArray(presented.map(([id]) => id))},
            array[${sql.join(
              presented.map(([, revision]) => sql`${revision}::integer`),
              sql`, `,
            )}]::integer[], ${covered}::bigint) as value`,
          );

        const hidden = yield* Effect.forEach(
          ['identity', 'display', 'match', 'future-match', 'wrong-language'] as const,
          (omission) => seedPublicCategory(admin, tenant, 'Skryté', omission),
          oneByOne,
        );
        // Both labels and all grants are public; only the parent's visibility excludes this subtree.
        const parent = yield* seedPublicCategory(admin, tenant, 'Nábytek', 'none');
        const child = yield* seedPublicCategory(admin, tenant, 'Křesla', 'none');
        yield* admin.unsafe(
          `update catalog.product_categories set hidden = true where tenant_id = $1 and category_id = $2`,
          [tenant, parent],
        );
        yield* admin.unsafe(
          `update catalog.product_categories set parent_category_id = $1 where tenant_id = $2 and category_id = $3`,
          [parent, tenant, child],
        );
        const retiredLabel = yield* seedPublicCategory(admin, tenant, 'Židle', 'none', [['Židle', 'RETIRED']]);
        const relabelled = yield* seedPublicCategory(admin, tenant, 'Židle', 'none', [
          ['Stoly', 'APPROVED'],
          ['Židle', 'APPROVED'],
        ]);
        const shown = yield* seedPublicCategory(admin, tenant, 'Mikiny/svetry', 'none');
        // Another Tenant's fully granted Category is never handed over.
        yield* seedPublicCategory(admin, yield* uuid, 'Cizí', 'none');
        const shownDocument = { categoryId: shown, label: 'Mikiny/svetry', labelRevision: 1 };
        const relabelledDocument = { categoryId: relabelled, label: 'Židle', labelRevision: 2 };
        // Lowercase canonical ids sort in UTF-16 code unit order as PostgreSQL sorts uuid.
        const publicDocuments =
          [shown, relabelled].toSorted()[0] === shown
            ? [shownDocument, relabelledDocument]
            : [relabelledDocument, shownDocument];
        const [first, second] = publicDocuments;

        // Inventory pages by Category id; a keyed re-read leaves out what is no longer public.
        expect(yield* documents(null, null, 500)).toEqual(publicDocuments);
        expect(yield* documents(null, null, 1)).toEqual([first]);
        expect(yield* documents(first?.categoryId ?? null, null, 1)).toEqual([second]);
        expect(yield* documents(second?.categoryId ?? null, null, 1)).toEqual([]);
        expect(yield* documents(null, [shown, parent, child, retiredLabel, ...hidden], 500)).toEqual([
          { categoryId: shown, label: 'Mikiny/svetry', labelRevision: 1 },
        ]);

        // Every keyed Category change since the start epoch, with the epoch the answer covers.
        const seeded = [...hidden, parent, child, retiredLabel, relabelled, shown].toSorted();
        const changed = yield* changesSince(start, null);
        expect(changed).toMatchObject({ categoryIds: seeded, more: false, restart: false });
        // The next edge is answered whether or not this read covers edges: a rebuild starts from such a read and wakes at
        // it. Here it is the future MATCH grant of a hidden Category.
        expect(changed.nextEdge.pipe(Option.map((edge) => DateTime.formatIso(edge)))).toEqual(
          Option.some('2099-01-01T00:00:00.000Z'),
        );
        expect(changed.watermark).toBe(changed.sourceEpoch);
        expect((yield* changesSince(start, null, 1)).more).toBe(true);
        expect((yield* changesSince(`${BigInt(changed.sourceEpoch) + 5n}`, null)).restart).toBe(true);
        // Grant revisions that took effect after the edge instant name their Categories; the future one is the next edge.
        const edges = yield* changesSince(changed.watermark, '2025-12-31T00:00:00Z');
        expect(edges).toMatchObject({ categoryIds: seeded, restart: false });
        expect(edges.nextEdge.pipe(Option.map((edge) => DateTime.formatIso(edge)))).toEqual(
          Option.some('2099-01-01T00:00:00.000Z'),
        );
        const coveredAt = DateTime.formatIso(DateTime.add(edges.edgesAt, { milliseconds: 1 }));
        expect((yield* changesSince(edges.watermark, coveredAt)).categoryIds).toEqual([]);

        // Keyed hits: only the presented Categories public now with the indexed label revision.
        const presented = [
          [shown, 1],
          [relabelled, 1],
          [relabelled, 2],
          [retiredLabel, 1],
          [hidden[0] ?? '', 1],
        ] as const;
        expect(yield* hitsOf(presented, edges.watermark)).toMatchObject({
          hits: [
            { categoryId: shown, label: 'Mikiny/svetry' },
            { categoryId: relabelled, label: 'Židle' },
          ],
          oldestImpactAt: Option.none(),
        });

        yield* admin.unsafe(
          `update catalog.product_categories set lifecycle_state = 'RETIRED', current_revision = 2
        where tenant_id = $1 and category_id = $2`,
          [tenant, shown],
        );
        expect((yield* changesSince(edges.watermark, coveredAt)).categoryIds).toEqual([shown]);
        expect(yield* documents(null, [shown], 500)).toEqual([]);
        const afterRetire = yield* hitsOf(presented, edges.watermark);
        expect(afterRetire.hits).toEqual([{ categoryId: relabelled, label: 'Židle' }]);
        expect(Option.isSome(afterRetire.oldestImpactAt)).toBe(true);
      }),
    heavy,
  );

  suite.effect(
    'Category reads grow with presented ids and Category changes, never with the Category population or Products',
    () =>
      Effect.gen(function* categoryReadBounds() {
        const { admin, principalId, runtime } = yield* setup();
        const tenant = yield* uuid;
        const scope = scopeFor(tenant, principalId);
        const epochNow = readsOf(
          runtime,
          scope,
          [],
          sql`select epoch::text as value from catalog.search_source_basis()`,
        ).pipe(Effect.flatMap(({ value }) => Schema.decodeUnknownEffect(Schema.String)(value)));
        const changesSince = (epoch: string, limit: number) =>
          readsOf(
            runtime,
            scope,
            ['catalog.discovery_field_grants', 'catalog.discovery_field_grant_revisions'],
            sql`select catalog.public_category_changes(${tenant}::uuid, ${epoch}::bigint, null::timestamptz, ${limit}::integer) as value`,
          );

        const categories = yield* Effect.forEach(
          [1, 2, 3, 4, 5, 6],
          () => seedPublicCategory(admin, tenant, 'Židle', 'none'),
          oneByOne,
        );
        const [presented = ''] = categories;
        // A keyed hit probes the presented Category only, however many Categories the Tenant has.
        const hits = yield* readsOf(
          runtime,
          scope,
          ['catalog.product_categories'],
          sql`select catalog.public_category_hits(${locale}, array[${presented}::uuid], array[1]::integer[], 0::bigint)
          as value`,
        );
        expect(hits.value).toMatchObject({ hits: [{ categoryId: presented, label: 'Židle' }] });
        expect(hits.tuples).toBeLessThanOrEqual(1);

        // Future Product grant edges are not read one by one: the next edge is two index probes, and no Category edge
        // comes before it.
        const beforeEdges = yield* epochNow;
        const granted = yield* Effect.forEach(
          Array.from({ length: 30 }, (_ignored, index) => index),
          () => uuid,
          oneByOne,
        );
        yield* Effect.forEach(
          granted,
          (resourceId) =>
            addGrant(
              admin,
              tenant,
              { field: 'PRODUCT_TITLE', memberVariantId: null, resourceId, resourceType: productType, use: display },
              '2098-06-01T00:00:00Z',
            ),
          inOrder,
        );
        const edges = yield* changesSince(beforeEdges, 1000);
        expect(edges.value).toMatchObject({ categoryIds: [], nextEdge: '2098-06-01T00:00:00.000000Z', restart: false });
        expect(edges.tuples).toBeLessThan(10);

        // One statement with more Product impacts than the limit changes no Category: no restart, nothing to apply.
        const products = yield* Effect.forEach([1, 2, 3], () => uuid, oneByOne);
        yield* Effect.forEach(products, (product) => addProduct(admin, tenant, product, 'DRAFT'), inOrder);
        const beforeBulk = yield* epochNow;
        yield* admin.unsafe(`update catalog.products set name = 'Renamed in bulk' where tenant_id = $1`, [tenant]);
        const bulk = yield* changesSince(beforeBulk, 2).pipe(
          Effect.flatMap(({ value }) => Schema.decodeUnknownEffect(PublicCategoryChangesRowSchema)(value)),
        );
        expect(bulk).toMatchObject({ categoryIds: [], more: false, restart: false });
        expect(BigInt(bulk.watermark)).toBe(BigInt(beforeBulk) + 1n);
        expect(bulk.watermark).toBe(bulk.sourceEpoch);
      }),
    heavy,
  );

  /*
   * D26 review finding 8: the hit check and the change read of a runner turn on a Tenant of 3,000 public Categories and
   * 3,000 granted Product titles, analysed. Each read runs with forced index plans, as the plan gates, and with
   * PostgreSQL's own settings, so it fails if PostgreSQL would not choose the keyed plan by itself. The change read's
   * edge scan must not grow with the grant revisions outside the asked window.
   */
  suite.effect(
    "hit checks and edge scans read only the presented Categories and the asked window, also with the planner's own settings",
    () =>
      Effect.gen(function* realisticReads() {
        const { admin, principalId, runtime } = yield* setup().pipe(step('migrate the isolated database'));
        const tenant = yield* uuid;
        const scope = scopeFor(tenant, principalId);
        const presented = yield* seedPublicCategory(admin, tenant, 'Židle', 'none').pipe(
          step('seed the presented Category'),
        );
        const population = 3000;
        yield* populate(admin, tenant, population);
        const epochNow = readsOf(
          runtime,
          scope,
          [],
          sql`select epoch::text as value from catalog.search_source_basis()`,
        ).pipe(
          step('read the source epoch'),
          Effect.flatMap(({ value }) => Schema.decodeUnknownEffect(Schema.String)(value)),
        );
        // Covered up to the current epoch, so no impact names a Category: only the edge scan can.
        const changesAfter = (covered: string) =>
          sql`select catalog.public_category_changes(${tenant}::uuid, ${covered}::bigint,
          statement_timestamp() - interval '1 minute', 1000) as value`;
        const changes = changesAfter(yield* epochNow);
        const gate = Effect.fnUntraced(function* gate(
          planner: Planner,
          read: { readonly allowed: number; readonly name: string; readonly statement: ReturnType<typeof sql> },
        ) {
          const measured = yield* readsWith(planner, runtime, scope, populationTables, read.statement).pipe(
            step(`measure ${read.name} with ${planner}`),
          );
          expect(
            measured.tuples,
            `${read.name} read ${String(measured.tuples)} tuples of the Category population with ${planner}; allowed ${String(read.allowed)}`,
          ).toBeLessThanOrEqual(read.allowed);
          return measured.value;
        });
        const planners = PlannerSchema.literals;

        for (const planner of planners) {
          // One presented Category: its key, label and three grants, never the 3,000 others.
          const hits = yield* gate(planner, {
            allowed: 30,
            name: 'public_category_hits',
            statement: sql`select catalog.public_category_hits(${locale}, array[${presented}::uuid], array[1]::integer[],
            0::bigint) as value`,
          });
          expect(hits).toMatchObject({ hits: [{ categoryId: presented, label: 'Židle' }] });
          // No grant decision takes effect in the asked minute: the 15,000 revisions before it are not read.
          expect(
            yield* gate(planner, { allowed: 10, name: 'public_category_changes edge scan', statement: changes }),
          ).toMatchObject({
            categoryIds: [],
          });
        }

        // One Category grant takes effect inside the window: the edge scan reads it, still not the population. The
        // epoch is read again after the decision, so its own impact cannot name the Category in the edge scan's place.
        const edged = yield* uuid;
        yield* addCategory(admin, tenant, edged, null).pipe(step('add the Category decided inside the window'));
        const recent = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { seconds: 10 }));
        yield* addGrant(admin, tenant, categoryGrant(edged), recent).pipe(
          step('grant that Category inside the window'),
        );
        const edgeChanges = changesAfter(yield* epochNow);
        for (const planner of planners) {
          const answer = yield* gate(planner, {
            allowed: 10,
            name: 'public_category_changes edge scan',
            statement: edgeChanges,
          });
          expect(answer).toMatchObject({ categoryIds: [edged] });
        }
      }),
    heavy,
  );

  suite.effect(
    'the body statement of public_category_hits probes only the presented Categories, whatever the population',
    () =>
      Effect.gen(function* categoryHitsPlan() {
        const { admin, principalId, runtime } = yield* setup();
        const tenant = yield* uuid;
        const categories = yield* Effect.forEach(
          [1, 2, 3, 4, 5, 6, 7, 8],
          () => seedPublicCategory(admin, tenant, 'Židle', 'none'),
          oneByOne,
        );
        const [presented = ''] = categories;
        // Explaining the call shows one function scan; the gate explains the stored body with the call's arguments.
        const nodes = yield* bodyPlanOf(runtime, scopeFor(tenant, principalId), {
          literals: [`'${locale}'`, `array['${presented}']::uuid[]`, 'array[1]::integer[]', '0::bigint'],
          parameters: [
            ['p_locale', 'text'],
            ['p_ids', 'uuid[]'],
            ['p_label_revisions', 'integer[]'],
            ['p_covered_epoch', 'bigint'],
          ],
          signature: 'catalog.public_category_hits(text,uuid[],integer[],bigint)',
        });
        const scans = nodes.filter(({ relation }) => relation !== undefined);
        // Keyed probes only: an index or bitmap index scan of each table, never a scan of the Tenant's population.
        expect(scans.filter(({ type }) => type === 'Seq Scan').map(({ relation }) => relation)).toEqual([]);
        const categoryScans = scans.filter(({ relation }) => relation === 'product_categories');
        expect(categoryScans.length).toBeGreaterThan(0);
        // One presented id: every probe of the Category table returns that Category at most, never the other seven.
        expect(categoryScans.map(({ rows }) => rows)).toEqual(categoryScans.map(() => 1));
      }),
    heavy,
  );

  suite.effect(
    'reads bulk ROOT, AFTER and BY_REFS rows equal to the single-Product owner reads on one snapshot',
    () =>
      Effect.gen(function* bulkRows() {
        const { admin, principalId, runtime } = yield* setup();
        const tenant = yield* uuid;
        yield* addClassificationFence(admin, tenant);
        const parent = yield* addGrantedCategory(admin, tenant, null);
        const child = yield* addGrantedCategory(admin, tenant, parent);
        const [withChild, withParent, withMember, draft] = [yield* uuid, yield* uuid, yield* uuid, yield* uuid];
        yield* addTitledProduct(admin, tenant, withChild, 'Child category product');
        yield* addTitledProduct(admin, tenant, withParent, 'Parent category product');
        yield* addTitledProduct(admin, tenant, withMember, 'Uncategorized member product');
        yield* addProduct(admin, tenant, draft, 'DRAFT');
        yield* assignCategory(admin, tenant, withChild, child);
        yield* assignCategory(admin, tenant, withParent, parent);
        const variant = yield* addVariant(admin, tenant, withMember);
        yield* addGrant(admin, tenant, variantGrant('VARIANT_IDENTITY', variant, display));
        const scope = scopeFor(tenant, principalId);
        const definition = yield* seedRecordedValues(admin, tenant, withMember, variant);
        const fixture: BulkTenant = {
          child,
          definition,
          draft,
          ids: [withChild, withParent, withMember, draft].toSorted(),
          parent,
          scope,
          variant,
          withChild,
          withMember,
        };
        const effectiveAt = yield* DateTime.now;
        yield* runtime.transaction((transaction) =>
          transaction.execute(sql`set transaction isolation level repeatable read`).pipe(
            Effect.andThen(installOperationalScope(transaction, scope, defineDatabaseIdentityEnrollment([]))),
            Effect.flatMap((executor) => bulkEqualsSingle(executor, fixture, effectiveAt)),
          ),
        );
        yield* registeredRoot(runtime, tenant, principalId, withMember);
      }),
    heavy,
  );

  suite.effect(
    "never lets one Tenant's Product, category, ledger or basis answer for another Tenant",
    () => tenantIsolationScenario,
    heavy,
  );

  suite.effect(
    'issues the same statements for 1 and 30 Products and records the code, classification and impact plans',
    () =>
      Effect.gen(function* statementBudget() {
        const { admin, principalId, runtime, runtimeClient } = yield* setup();
        const tenant = yield* uuid;
        yield* addClassificationFence(admin, tenant);
        const category = yield* addGrantedCategory(admin, tenant, null);
        const created = yield* Effect.forEach(
          Array.from({ length: 30 }, (_, index) => index + 1),
          (position) => addPageProduct(admin, tenant, category, position),
          oneByOne,
        );
        const refs = created.toSorted().map((id) => refOf(tenant, id));
        const scope = scopeFor(tenant, principalId);
        const read = (request: CatalogSearchSourceRequest) =>
          inTenant(runtime, scope, (transaction) => recorded(source(transaction, request)));

        const one = yield* read({ _tag: 'BY_REFS', locale, productRefs: refs.slice(0, 1) });
        const thirty = yield* read({ _tag: 'BY_REFS', locale, productRefs: refs });
        const rootOne = yield* read({ _tag: 'ROOT', limit: 1, locale });
        const rootThirty = yield* read({ _tag: 'ROOT', limit: 30, locale });
        expect(refsOf(one.value).map(rowOf)).toEqual(['candidate']);
        expect(refsOf(thirty.value).map(rowOf)).toEqual(refs.map(() => 'candidate'));
        expect(pageOf(rootOne.value).rows).toHaveLength(1);
        expect(pageOf(rootThirty.value).rows).toHaveLength(30);
        expect(thirty.statements).toHaveLength(one.statements.length);
        expect(rootThirty.statements).toHaveLength(rootOne.statements.length);
        expect(thirty.statements.map(familyOf)).toEqual(one.statements.map(familyOf));
        expect(rootThirty.statements.map(familyOf)).toEqual(rootOne.statements.map(familyOf));
        expect(rootThirty.statements.map(familyOf).filter((family) => family !== 'owner')).toEqual(factFamilies);
        const plans = new Map(
          yield* Effect.forEach(
            explainedFamilies,
            (family) =>
              explainAnalyze(runtimeClient, tenant, family, statementOf(rootThirty.statements, family)).pipe(
                Effect.map((nodes) => [family, nodes] as const),
              ),
            oneByOne,
          ),
        );
        // Both authority heads sets share the one Category walk, and each inlines `page_resources` as
        // its own statement did: the closure is never materialised and rescanned once per Product.
        const authorityPlan = plans.get('profile.authority') ?? expect.unreachable('Expected the authority plan');
        expect(authorityPlan.filter((node) => node['Node Type'] === 'Recursive Union')).toHaveLength(1);
        expect(authorityPlan.filter((node) => node['CTE Name'] === 'page_resources')).toEqual([]);

        // A representative ledger: many settled rows of this Tenant below the catch-up start.
        yield* Effect.forEach(
          Array.from({ length: 60 }, (_, index) => index + 1),
          (round) =>
            admin.unsafe('update catalog.products set name=$2 where tenant_id=$1', [tenant, `Bulk rename ${round}`]),
          inOrder,
        );
        const start = yield* inTenant(runtime, scope, (transaction) => clockBasis(transaction, tenant));
        const changed = refs[0]?.resourceId ?? expect.unreachable('Expected a Product');
        yield* renameProduct(admin, changed, 'Single rename after the start');
        yield* admin.unsafe('analyze catalog.search_source_impacts');
        const impact = yield* inTenant(runtime, scope, (transaction) => recorded(impactsSince(transaction, start)));
        expect(impactNamesOf(impact.value)).toEqual({ impacts: [changed], position: 'watermark' });
        expect(impact.statements).toHaveLength(1);
        const impactStatement = impact.statements[0] ?? expect.unreachable('Expected the impact statement');
        yield* explainAnalyze(runtimeClient, tenant, 'impacts', impactStatement);

        // Usability, not choice: the index exists, is valid, and serves the impact statement without seq scans.
        expect(
          yield* admin.unsafe(
            `select i.indisvalid as valid from pg_catalog.pg_index i
          join pg_catalog.pg_class c on c.oid = i.indexrelid
          join pg_catalog.pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'catalog' and c.relname = $1`,
            [epochIndex],
          ),
        ).toEqual([{ valid: true }]);
        expect(yield* planWithoutSeqscan(runtimeClient, tenant, impactStatement)).toContain(epochIndex);
      }),
    heavy,
  );

  suite.effect(
    'steps a Tenant without an epoch row from the epoch-zero incarnation to a random one at its first write',
    () =>
      Effect.gen(function* epochZero() {
        const { admin, principalId, runtime } = yield* setup();
        const tenant = yield* uuid;
        const scope = scopeFor(tenant, principalId);
        const start = yield* inTenant(runtime, scope, (transaction) => readEpochZero(transaction, tenant));
        yield* addProduct(admin, tenant, yield* uuid, 'DRAFT');
        yield* inTenant(runtime, scope, (transaction) => readFirstWrite(transaction, tenant, start));
      }),
    heavy,
  );

  suite.effect(
    'invalidates every reader at an edge crossed without a write and again after the restore rotation',
    () =>
      Effect.gen(function* edgeAndRotation() {
        const { admin, principalId, runtime } = yield* setup();
        const tenant = yield* uuid;
        const product = yield* uuid;
        yield* addClassificationFence(admin, tenant);
        yield* addTitledProduct(admin, tenant, product, 'Edge product');
        const [ahead] = yield* admin.unsafe<{ edge: string }>(
          `select to_char((clock_timestamp() + interval '3 seconds') at time zone 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as edge`,
        );
        const edge = ahead?.edge ?? expect.unreachable('Expected an edge');
        yield* addGrant(admin, tenant, categoryGrant(yield* uuid), edge);
        const scope = scopeFor(tenant, principalId);
        const before = yield* inTenant(runtime, scope, (transaction) => readBeforeEdge(transaction, product, edge));
        yield* admin.unsafe(
          'select pg_sleep(least(5, greatest(0, extract(epoch from ($1::timestamptz - clock_timestamp())) + 0.005)))',
          [edge],
        );
        const crossed = yield* admin
          .unsafe<{ crossed: boolean }>('select clock_timestamp() > $1::timestamptz as crossed', [edge])
          .pipe(Effect.map(([row]) => row?.crossed === true));
        expect(crossed).toBe(true);
        const afterEdge = yield* inTenant(runtime, scope, (transaction) => readAfterEdge(transaction, product, before));
        const [rotation] = yield* admin.unsafe<{ rotated: number }>(
          'select catalog.rotate_search_source_incarnation()::int as rotated',
        );
        expect(rotation?.rotated).toBeGreaterThanOrEqual(1);
        yield* inTenant(runtime, scope, (transaction) => readAfterRotation(transaction, product, afterEdge));
      }),
    heavy,
  );

  suite.effect(
    'requires a WIP-only Product in full inventory coverage even though it adds no candidate',
    () => wipInventoryCoverageScenario,
    heavy,
  );

  suite.effect(
    'covers exactly the enumerated identities and names the distinct changed Products of a range',
    () =>
      Effect.gen(function* coverAndImpacted() {
        const { admin, principalId, runtime } = yield* setup();
        const [tenant, emptyTenant, invented] = [yield* uuid, yield* uuid, yield* uuid];
        const ids = (yield* Effect.forEach([1, 2, 3, 4], () => uuid, oneByOne)).toSorted();
        yield* Effect.forEach(ids, (id) => addProduct(admin, tenant, id, 'DRAFT'), inOrder);
        const [first = '', , third = ''] = ids;
        const scope = scopeFor(tenant, principalId);
        const start = yield* inTenant(runtime, scope, (transaction) => coverPages(transaction, ids, invented));
        yield* inTenant(runtime, scopeFor(emptyTenant, principalId), coverEmptyInventory);

        yield* renameProduct(admin, third, 'Third renamed');
        yield* renameProduct(admin, first, 'First renamed');
        yield* renameProduct(admin, third, 'Third renamed again');
        const changed = yield* inTenant(runtime, scope, (transaction) => impactedSince(transaction, start));
        expect(impactedOf(changed.answer)).toEqual([first, third].map((id) => refOf(tenant, id)));
        // A Category authority change is keyed: it names the Products in the Category's subtree, here none.
        yield* addGrant(admin, tenant, categoryGrant(yield* uuid));
        const keyed = yield* inTenant(runtime, scope, (transaction) => impactedSince(transaction, changed.basis));
        const keyedWhole = yield* inTenant(runtime, scope, (transaction) => impactedSince(transaction, start));
        expect(impactedOf(keyed.answer)).toEqual([]);
        expect(impactedOf(keyedWhole.answer)).toEqual([first, third].map((id) => refOf(tenant, id)));
        // A shared impact keyed by no Category cannot name its Products: every range holding it rebuilds.
        yield* addGrant(admin, tenant, {
          field: 'PRODUCT_TITLE',
          memberVariantId: null,
          resourceId: first,
          resourceType: productType,
          use: display,
        });
        const shared = yield* inTenant(runtime, scope, (transaction) => impactedSince(transaction, keyed.basis));
        const whole = yield* inTenant(runtime, scope, (transaction) => impactedSince(transaction, start));
        expect([answerOf(shared.answer), answerOf(whole.answer)]).toEqual(['rebuild', 'rebuild']);
      }),
    heavy,
  );

  suite.effect(
    'decides an exact code like the bare SKU lookup after a target-changing correction and a rename',
    () =>
      Effect.gen(function* skuHistory() {
        const { admin, principalId, runtime } = yield* setup();
        const tenant = yield* uuid;
        const [original, corrected, ordinary] = [yield* uuid, yield* uuid, yield* uuid];
        yield* addClassificationFence(admin, tenant);
        yield* addTitledProduct(admin, tenant, original, 'Original code target');
        yield* addTitledProduct(admin, tenant, corrected, 'Corrected code target');
        yield* addTitledProduct(admin, tenant, ordinary, 'Ordinary renamed target');
        const originalVariant = yield* addVariant(admin, tenant, original);
        const correctedVariant = yield* addVariant(admin, tenant, corrected);
        const ordinaryVariant = yield* addVariant(admin, tenant, ordinary);
        yield* Effect.forEach(
          [originalVariant, correctedVariant, ordinaryVariant],
          (variant) => grantCodes(admin, tenant, variant),
          inOrder,
        );
        // ASSIGN to the original Product, CORRECT to another Product, then RENAME on the corrected target.
        yield* assignSku(admin, tenant, 'SKU-MOVED', original, originalVariant);
        const correction: SkuRevision = {
          code: 'SKU-MOVED',
          kind: 'CORRECT',
          number: 2,
          product: corrected,
          state: 'CURRENT',
          variant: correctedVariant,
        };
        yield* admin.withTransaction(
          Effect.all([reviseSku(admin, tenant, correction), moveReservation(admin, tenant, correction)], inOrder),
        );
        yield* renameSku(admin, tenant, correction, 'SKU-RENAMED');
        // An ordinary rename on one unchanged target.
        yield* assignSku(admin, tenant, 'SKU-OLD', ordinary, ordinaryVariant);
        yield* renameSku(
          admin,
          tenant,
          { code: 'SKU-OLD', kind: 'ASSIGN', number: 1, product: ordinary, state: 'CURRENT', variant: ordinaryVariant },
          'SKU-NEW',
        );
        const scope = scopeFor(tenant, principalId);
        yield* inTenant(runtime, scope, (transaction) =>
          exactCodes(
            transaction,
            scope,
            { corrected, ordinary },
            { corrected: correctedVariant, ordinary: ordinaryVariant },
          ),
        );
      }),
    heavy,
  );

  suite.effect(
    'publishes a member only by its own identity grant and keeps an edge inside the next millisecond out of the page',
    () =>
      Effect.gen(function* memberAuthority() {
        const { admin, principalId, runtime } = yield* setup();
        const tenant = yield* uuid;
        const product = yield* uuid;
        yield* addClassificationFence(admin, tenant);
        yield* addTitledProduct(admin, tenant, product, 'Packaged product');
        const variant = yield* addVariant(admin, tenant, product);
        const definition = yield* addOption(admin, tenant, product, variant, subMillisecondEdge);
        yield* addGrant(admin, tenant, {
          field: 'PACKAGE_ROLE',
          memberVariantId: variant,
          resourceId: definition,
          resourceType: packageType,
          use: display,
        });
        const scope = scopeFor(tenant, principalId);
        yield* inTenant(runtime, scope, readPackageGrantAlone);
        yield* addGrant(admin, tenant, variantGrant('VARIANT_IDENTITY', variant, display));
        yield* inTenant(runtime, scope, (transaction) =>
          readIdentityGranted(transaction, { definition, product, variant }),
        );
      }),
    heavy,
  );

  // ---------------------------------------------------------------------------------------------
  suite.effect(
    'prices the complete classified Variant and selectable Option roster only with both display grants',
    () => searchPricingScenario,
    heavy,
  );

  suite.effect(
    'requires creation evidence for the initial pair, shared across sellers until the first Category write',
    () =>
      Effect.gen(function* missingFence() {
        const { admin, principalId, runtime, runtimeClient } = yield* setup();
        const tenant = yield* uuid;
        const product = yield* uuid;
        yield* addTitledProduct(admin, tenant, product, 'Unfenced product');
        const scope = { ...scopeFor(tenant, principalId), legalEntityId: yield* uuid };
        const otherSeller = { ...scope, legalEntityId: yield* uuid };
        const reads = readClassification(yield* DateTime.now, product);
        const unfenced = yield* inTenant(runtime, scope, reads);
        expect([answerOf(unfenced.observe), answerOf(unfenced.root)]).toEqual(['unavailable', 'unavailable']);
        yield* runtimeClient.withTransaction(
          defineScope(runtimeClient, tenant).pipe(Effect.andThen(recordCreation(runtimeClient, tenant, product))),
        );
        const fenced = yield* inTenant(runtime, scope, reads);
        const page = pageOf(fenced.root);
        expect(publicCategories(candidateOf(page.rows[0]).categories)).toEqual({ ancestors: [], direct: [] });
        expect(observedOf(fenced.observe)).toMatchObject([{ facts: { directCategories: [] } }]);
        const guest = inTenant(runtime, otherSeller, (tx) => observeGuestClassificationFence(tx, page.basis));
        expect(yield* guest).toEqual({ classificationBasis: 'assignments:0;hierarchy:0', searchBasis: 'CURRENT' });

        const creation = {
          actionInvocationId: yield* uuid,
          categoryId: yield* uuid,
          name: 'First category',
          principalId,
          reason: 'First classification change',
          tenantId: tenant,
        };
        const created = yield* inTenant(runtime, scope, (tx) =>
          categoryPersistenceForScope(tx, scope).pipe(
            Effect.flatMap((categories) => categories.createCategory(creation)),
            withUnrecordedStaffWrites,
          ),
        );
        expect(created).toMatchObject({ changed: true, hierarchyRevision: 1 });
        expect(yield* guest).toEqual({ classificationBasis: 'assignments:0;hierarchy:1', searchBasis: 'STALE' });
      }),
    heavy,
  );

  suite.effect(
    'backfills only attested Catalogs without Categories and leaves inconsistent or unknown Tenants unfenced',
    () =>
      Effect.gen(function* classificationBackfill() {
        const [tenant, broken, unknownTenant, product, category, orphan] = yield* Effect.all([
          uuid,
          uuid,
          uuid,
          uuid,
          uuid,
          uuid,
        ]);
        const { admin, principalId, runtime } = yield* setup((client) =>
          Effect.all(
            [
              addTitledProduct(client, tenant, product, 'Legacy product'),
              recordCreation(client, tenant, product),
              addCategory(client, broken, category, null),
              addProduct(client, broken, orphan, active),
              recordCreation(client, broken, orphan),
            ],
            inOrder,
          ),
        );
        const fence = (id: string) =>
          inTenant(runtime, scopeFor(id, principalId), (tx) => classify(tx, { _tag: 'OBSERVE_FENCE' }));
        const migrated = yield* fence(tenant);
        expect(answerOf(migrated)).toBe('fence observed');
        expect(migrated).toMatchObject({ classificationBasis: 'assignments:0;hierarchy:0' });
        expect(answerOf(yield* fence(unknownTenant))).toBe('unavailable');
        expect(answerOf(yield* fence(broken))).toBe('unavailable');
        const second = yield* uuid;
        yield* addProduct(admin, broken, second, active);
        yield* recordCreation(admin, broken, second);
        expect(answerOf(yield* fence(broken))).toBe('unavailable');
      }),
    heavy,
  );

  // ---------------------------------------------------------------------------------------------
  // Case 8: append-only ledger

  suite.effect(
    'refuses every runtime write to the impact ledger and the source epochs',
    () =>
      Effect.gen(function* appendOnly() {
        const { admin, runtimeClient } = yield* setup();
        const tenant = yield* uuid;
        const product = yield* uuid;
        yield* addProduct(admin, tenant, product, 'DRAFT');
        const owned = Effect.all(
          [
            admin.unsafe(
              'select impact_seq::text, epoch::text, product_id from catalog.search_source_impacts where tenant_id=$1 order by impact_seq',
              [tenant],
            ),
            admin.unsafe('select incarnation::text, epoch::text from catalog.search_source_epochs where tenant_id=$1', [
              tenant,
            ]),
          ],
          oneByOne,
        );
        const [ledger, epochs] = yield* owned;
        expect(ledger.length).toBeGreaterThan(0);
        expect(epochs).toHaveLength(1);
        yield* Effect.forEach(
          [
            {
              params: [tenant, product],
              statement: `insert into catalog.search_source_impacts (tenant_id, family, impact_kind, product_id, statement_id)
              values ($1, 'PRODUCT', 'PRODUCT', $2, 1)`,
            },
            { params: [tenant], statement: 'update catalog.search_source_impacts set epoch=epoch where tenant_id=$1' },
            { params: [tenant], statement: 'delete from catalog.search_source_impacts where tenant_id=$1' },
            {
              params: [tenant],
              statement:
                'insert into catalog.search_source_epochs (tenant_id, incarnation, epoch) values ($1, gen_random_uuid(), 1)',
            },
            { params: [tenant], statement: 'update catalog.search_source_epochs set epoch=epoch+1 where tenant_id=$1' },
            { params: [tenant], statement: 'delete from catalog.search_source_epochs where tenant_id=$1' },
          ],
          ({ params, statement }) => expectRuntimeDenied(runtimeClient, tenant, statement, params),
          inOrder,
        );
        expect(yield* owned).toEqual([ledger, epochs]);
      }),
    heavy,
  );

  suite.effect(
    'hands Search each measured value in the Units Catalog converts it to, through the bindings that publish it',
    () => measuredHandOverScenario,
    heavy,
  );

  suite.effect(
    'answers every family of a page statement exactly as the family read as its own statement',
    () =>
      Effect.gen(function* everyFamily() {
        const { admin, principalId, runtime } = yield* setup();
        const tenant = yield* uuid;
        const [product, measured, outside] = [yield* uuid, yield* uuid, yield* uuid];
        const [parent, child] = [yield* uuid, yield* uuid];
        yield* addClassificationFence(admin, tenant);
        yield* addTitledProduct(admin, tenant, product, 'Every family');
        yield* addTitledProduct(admin, tenant, measured, 'Measured family');
        yield* addTitledProduct(admin, tenant, outside, 'Outside the page');
        yield* addCategory(admin, tenant, parent, null);
        yield* addCategory(admin, tenant, child, parent);
        yield* assignCategory(admin, tenant, product, child);

        // Members: one Variant on a Finish axis with an allowance, its name in two locales, a Package
        // Option whose content moved past its role (PACKAGE_LEVEL), a GTIN, a renamed (historical) SKU.
        const variant = yield* addVariant(admin, tenant, product);
        const finish = yield* seedRecordedValues(admin, tenant, product, variant);
        yield* addFinishAxis(admin, tenant, product, variant, finish);
        yield* addVariantName(admin, tenant, product, variant, locale);
        yield* addVariantName(admin, tenant, product, variant, 'en');
        const option = yield* addOption(admin, tenant, product, variant, packageEdge);
        yield* addGtin(admin, tenant, product, variant, confirmedGtin, 'CONFIRMED');
        yield* addGtin(admin, tenant, product, variant, unresolvedGtin, 'UNRESOLVED');
        yield* assignSku(admin, tenant, 'SKU-OLD', product, variant);
        yield* renameSku(
          admin,
          tenant,
          { code: 'SKU-OLD', kind: 'ASSIGN', number: 1, product, state: 'CURRENT', variant },
          'SKU-NEW',
        );

        // Values: a measured mm value with the Tenant's mm and cm Units both BOUND on its attribute.
        const [millimetre, centimetre] = [yield* uuid, yield* uuid];
        yield* addLengthUnit(admin, tenant, millimetre, 'mm', [{ effectiveFrom: pastInstant }]);
        yield* addLengthUnit(admin, tenant, centimetre, 'cm', [{ effectiveFrom: pastInstant }]);
        const length = yield* seedMeasuredValue(admin, tenant, measured, '80');
        yield* addUnitBinding(admin, tenant, length, 'mm', millimetre, [{ state: 'BOUND', unitRevision: 1 }]);
        yield* addUnitBinding(admin, tenant, length, 'cm', centimetre, [{ state: 'BOUND', unitRevision: 1 }]);

        // Authority: grants up the Category walk and on the members, one whose window has ended, one in
        // another language and one of a Product outside the page; labels in the page locale and another.
        const label = { ...categoryGrant(child), field: 'CATEGORY_LABEL', language: locale };
        const granted = [
          yield* addGrant(admin, tenant, categoryGrant(parent)),
          yield* addGrant(admin, tenant, categoryGrant(child)),
          yield* addGrant(admin, tenant, label),
          yield* addGrant(admin, tenant, variantGrant('VARIANT_IDENTITY', variant, display)),
          yield* addGrant(admin, tenant, variantGrant('SKU', variant, 'LOOKUP')),
          yield* addGrant(admin, tenant, {
            field: 'PACKAGE_ROLE',
            memberVariantId: variant,
            resourceId: option,
            resourceType: packageType,
            use: display,
          }),
        ];
        const ended = yield* addGrant(admin, tenant, { ...label, use: 'MATCH' }, pastInstant, endedInstant);
        yield* addGrant(admin, tenant, { ...label, language: 'en' });
        yield* addGrant(admin, tenant, {
          ...categoryGrant(outside),
          field: 'PRODUCT_TITLE',
          resourceType: productType,
        });
        // The value seeds' own ATTRIBUTE_VALUE grants: on the Product, its Variant and the measured Product.
        const seeded = yield* admin.unsafe<{ readonly grantId: string }>(
          `select grant_id::text as "grantId" from catalog.discovery_field_grants
        where tenant_id = $1 and attribute_definition_id = any($2::uuid[])`,
          [tenant, [finish, length]],
        );
        expect(seeded).toHaveLength(3);
        const pageLabel = yield* addCategoryLabel(admin, tenant, child, [['Židle', 'APPROVED']]);
        yield* addCategoryLabel(admin, tenant, child, [['Chair', 'APPROVED']], 'en');

        const fixture: EveryFamilyFixture = {
          asOf: yield* DateTime.now,
          centimetre,
          ended,
          finish,
          grants: [...granted, ...seeded.map(({ grantId }) => grantId)],
          label: pageLabel,
          length,
          measured,
          millimetre,
          option,
          product,
          tenant,
          variant,
        };
        yield* runtime.transaction((transaction) =>
          transaction.execute(sql`set transaction isolation level repeatable read`).pipe(
            Effect.andThen(
              installOperationalScope(transaction, scopeFor(tenant, principalId), defineDatabaseIdentityEnrollment([])),
            ),
            Effect.flatMap((executor) => readEveryFamily(executor, fixture)),
          ),
        );
      }),
    heavy,
  );
});
