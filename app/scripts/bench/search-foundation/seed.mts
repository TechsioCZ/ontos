#!/usr/bin/env node
import { createHash } from 'node:crypto';

import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Clock, Config, Console, DateTime, Effect, FileSystem, Layer, Option, Ref, Schema } from 'effect';
import type { Redacted } from 'effect';
import { Command, Flag } from 'effect/cli';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';

import { ListAccessPeoplePayloadSchema } from '../../../apps/shell-super-app/shared/access-admin-api.ts';
import type { AccessPersonSchema } from '../../../apps/shell-super-app/shared/access-admin-api.ts';
import { AddProductCategoryAssignmentPayloadSchema } from '../../../verticals/catalog/shared/actions/add-product-category-assignment.ts';
import { CreateProductCategoryPayloadSchema } from '../../../verticals/catalog/shared/actions/create-product-category.ts';
import { GovernDiscoveryAuthorityPayloadSchema } from '../../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { executeAddProductCategoryAssignmentWithAuthorization } from '../../../verticals/catalog/src/api/add-product-category-assignment-action-client.ts';
import { executeCreateProductCategoryWithAuthorization } from '../../../verticals/catalog/src/api/create-product-category-action-client.ts';
import { executeGovernDiscoveryAuthorityWithAuthorization } from '../../../verticals/catalog/src/api/govern-discovery-authority-action-client.ts';
import { governedAction } from '../../search-local/owner-call.mts';
import { describeFailure, ownerRefused, passed, stepFailed, verdictOf } from '../../search-local/outcomes.mts';
import type { HarnessOutcome } from '../../search-local/outcomes.mts';
import { RecorderLive, allOutcomes, runStep } from '../../search-local/recorder.mts';
import {
  REALISTIC_SEED,
  WORST_CASE_MEMBERS,
  recordMarker,
  runToken,
  tokenSeed,
  worstCaseCodes,
} from '../../search-local/seed-data.mts';
import { REALISTIC_PRODUCT_OFFSET, createProduct, seedRun } from '../../search-local/seed.mts';
import type { SearchableRecord, SeedContext } from '../../search-local/seed.mts';
import { decodePayload, openShellClient, signInWithClient } from '../../search-local/session.mts';
import type { StaffSession } from '../../search-local/session.mts';
import { grantRunRole } from '../../search-local/staff-access.mts';
import { setUpStorefront } from '../../search-local/storefront-setup.mts';
import type { StorefrontProductSeed } from '../../search-local/storefront-setup.mts';
import { readPasswords } from './accounts.mts';
import { buildCapacityManifest, capacityClientLimitsConfiguration, restrictedRoleAdmits } from './fixture.mts';
import type { CapacitySeedFacts, SeededProduct, SeededRecord } from './fixture.mts';
import { decodeCapacityFixtureManifest } from './manifest.mts';
import { CapacityTargetError, withStaffSessions } from './targets.mts';
import type { RegisterSignOut } from './targets.mts';

/*
 * Seeds the worst-case population of the DEV capacity job (P-8 G-CAPACITY) on one Tenant through the owners' governed
 * Actions, exactly as the local search harness seeds a run (`scripts/search-local`), and writes the fixture manifest the
 * job reads:
 *
 * - ordinary: Parties, a Category chain, realistic Products, Projects, Content, a Payment Term, a Price Group, a Tax
 *   Rule and a Market (`seedRun`);
 * - variants-1000: one Product with 1,000 Variants, long names in three locales, the current and historical SKU and GTIN
 *   of its ACTIVE Variant;
 * - long-multilocale-texts: the realistic Products' 4,000-character descriptions in cs-CZ, en-GB and de-DE;
 * - deep-categories: a Category chain `--category-depth` deep with one Product on its leaf;
 * - restricted-staff-units: a dedicated benchmark person, who must hold no access of its own, gets a run role over every
 *   read except Party Registry and Projects; the manifest keeps that assignment's id, whose revocation cleans up.
 *
 * Every seeded Category's identity is then granted for guest display and facets, so a Category filter of the storefront
 * reaches the Products under it once the projection is built.
 *
 * The storefront is then set up as the harness does it (application, market association, activation, Assortment rules
 * and Bindings, projection enrollment, search configuration). The dedicated capacity Storefront Client is NOT bound
 * here: `pnpm storefront:client register` binds it to the application this command prints, because that also writes
 * its Core workloads over the administrative database identity.
 *
 * Secrets: passwords come from the accounts file (`--accounts`) and are used only as sign-in bodies; the projection
 * requester's managed key from `ONTOS_CAPACITY_PROJECTION_API_KEY`. Neither is printed. `--dry-run` sends nothing: it
 * writes the manifest of a synthetic seeding, so the job's own dry run can be exercised without DEV.
 */

const DEFAULT_CATEGORY_DEPTH = 16;
const PHASE = 'seed';
const CATALOG = 'catalog';
const CATALOG_MODULE = 'commerce.catalog';
const CATEGORY_TYPE = 'commerce.catalog.product-category';

interface SeedOptions {
  readonly accountsPath: string;
  readonly categoryDepth: number;
  readonly configurationAttempts: number;
  readonly dryRun: boolean;
  readonly legalEntityId: string;
  readonly locale: string;
  readonly manifestPath: string;
  readonly origin: string;
  readonly ownerEmail: string;
  readonly restrictedEmail: string;
  readonly worstCaseMembers: number;
}

const newRunId = SecureRandom.SecureRandom.use((random) => random.uuidV4());

const seededRecord = (record: SearchableRecord): SeededRecord => ({
  kind: record.kind,
  marker: record.marker,
  moduleId: record.moduleId,
  ordinal: record.ordinal,
  resourceId: record.resourceId,
  resourceType: record.resourceType,
});

/** The title a realistic Product was created with: its name in `REALISTIC_SEED` and its marker. */
const realisticTitle = ({ marker, ordinal }: Pick<SeededRecord, 'marker' | 'ordinal'>) =>
  `${REALISTIC_SEED.products[ordinal - REALISTIC_PRODUCT_OFFSET] ?? ''} ${marker}`.trim();

/**
 * The deep-categories cohort: a chain of `depth` Categories, each under the previous one, and one Product on its leaf.
 * A filter on the chain's root reaches the Product only through every ancestor.
 */
const seedDeepChain = (context: SeedContext, depth: number) =>
  Effect.gen(function* deepChain() {
    const categoryIds: string[] = [];
    let leaf: Option.Option<SeededRecord> = Option.none();
    let parentRef: Option.Option<{
      readonly moduleId: string;
      readonly resourceId: string;
      readonly resourceType: string;
      readonly tenantId: string;
    }> = Option.none();
    for (let level = 0; level < depth; level += 1) {
      const ordinal = 100 + level;
      const marker = recordMarker(context.token, ordinal);
      const step = `deep category ${String(level)}`;
      const name = `Úroveň ${String(level + 1)} ${marker}`;
      const created = yield* governedAction({
        audience: CATALOG,
        candidate: Option.match(parentRef, {
          onNone: () => ({ name, reason: `Search capacity seeding ${context.runId}` }),
          onSome: (parent) => ({ name, parentRef: parent, reason: `Search capacity seeding ${context.runId}` }),
        }),
        execute: executeCreateProductCategoryWithAuthorization,
        idempotencyKey: `search-capacity:${context.runId}:${step}`,
        phase: PHASE,
        schema: CreateProductCategoryPayloadSchema,
        session: context.session,
        step,
      });
      const { categoryRef } = created.category;
      categoryIds.push(categoryRef.resourceId);
      parentRef = Option.some({ ...categoryRef, tenantId: context.session.tenantId });
      leaf = Option.some({
        kind: 'category',
        marker,
        moduleId: categoryRef.moduleId,
        ordinal,
        resourceId: categoryRef.resourceId,
        resourceType: categoryRef.resourceType,
      });
    }
    if (Option.isNone(leaf) || Option.isNone(parentRef)) {
      return yield* stepFailed(PHASE, 'deep category chain', 'at least one level', String(depth));
    }
    const marker = recordMarker(context.token, 99);
    const title = `Hluboko zařazený šroubovák ${marker}`;
    const product = yield* createProduct(context, 'deep product', title, 99);
    yield* governedAction({
      audience: CATALOG,
      candidate: {
        categoryRef: parentRef.value,
        productRef: product.productRef,
        reason: `Search capacity seeding ${context.runId}`,
      },
      execute: executeAddProductCategoryAssignmentWithAuthorization,
      idempotencyKey: `search-capacity:${context.runId}:deep product category`,
      phase: PHASE,
      schema: AddProductCategoryAssignmentPayloadSchema,
      session: context.session,
      step: 'deep product category',
    });
    const storefront: StorefrontProductSeed = {
      productId: product.productRef.resourceId,
      revision: yield* Ref.make(product.revision),
      step: 'deep product',
      variantId: product.variantId,
    };
    return {
      categoryIds,
      leaf: leaf.value,
      product: { marker, productId: product.productRef.resourceId, title } satisfies SeededProduct,
      storefront,
    };
  });

/**
 * Catalog's guest-discovery grants of the seeded Categories' identities (display and facet): without them Catalog's
 * search source publishes no Category of a Product, and a Category filter finds nothing. One batch per 25 Categories,
 * Catalog's limit of 50 changes.
 */
export const categoryDiscoveryBatches = (input: {
  readonly categoryIds: readonly string[];
  readonly effectiveFrom: string;
  readonly evidenceRef: string;
  readonly tenantId: string;
}) => {
  const changes = input.categoryIds.flatMap((resourceId) =>
    (['DISPLAY', 'FACET'] as const).map((use) => ({
      decision: {
        effectiveFrom: input.effectiveFrom,
        revision: 1,
        state: 'GRANTED',
        target: {
          field: 'CATEGORY_IDENTITY',
          resourceId,
          resourceType: CATEGORY_TYPE,
          scope: 'B2C_GUEST_DISCOVERY',
          tenantId: input.tenantId,
        },
        use,
      },
      evidenceRefs: [input.evidenceRef],
      expectedRevision: 0,
      kind: 'FIELD_GRANT',
    })),
  );
  return Array.from({ length: Math.ceil(changes.length / 50) }, (_, batch) =>
    changes.slice(batch * 50, (batch + 1) * 50),
  );
};

const grantCategoryDiscovery = (context: SeedContext, categoryIds: readonly string[]) =>
  Effect.gen(function* grantCategories() {
    const batches = categoryDiscoveryBatches({
      categoryIds,
      effectiveFrom: DateTime.formatIso(DateTime.makeUnsafe(yield* Clock.currentTimeMillis)),
      evidenceRef: `search-capacity:${context.runId}`,
      tenantId: context.session.tenantId,
    });
    for (const [index, changes] of batches.entries()) {
      const step = `category discovery ${String(index)}`;
      yield* governedAction({
        audience: CATALOG,
        candidate: { changes, reason: `Search capacity seeding ${context.runId}` },
        execute: executeGovernDiscoveryAuthorityWithAuthorization,
        idempotencyKey: `search-capacity:${context.runId}:${step}`,
        phase: PHASE,
        schema: GovernDiscoveryAuthorityPayloadSchema,
        session: context.session,
        step,
      });
    }
    return categoryIds.length;
  });

/**
 * What a person holds beyond plain membership of the Tenant. The restricted caller must be a dedicated benchmark person
 * that holds nothing, so its effective grants are exactly the run role: a role it already held would widen them.
 */
export const heldAccess = (person: typeof AccessPersonSchema.Type): readonly string[] => [
  ...person.assignments.flatMap(({ roleName, status }) => (status === 'active' ? [`role ${roleName}`] : [])),
  ...person.memberships.flatMap(({ kind, status }) =>
    kind !== 'member' && status !== 'revoked' ? [`${kind} membership`] : [],
  ),
  ...person.teams.map(({ name }) => `team ${name}`),
  ...person.delegations.flatMap(({ status }) => (status === 'active' ? ['a delegation'] : [])),
];

/** The restricted caller's run role: every read of the Tenant except those of the hidden modules. */
const restrictAccount = (owner: StaffSession, runId: string, email: string) =>
  Effect.gen(function* restrict() {
    const step = 'restricted staff role';
    const payload = yield* decodePayload(PHASE, step, 'shell-super-app', ListAccessPeoplePayloadSchema, {
      limit: 100,
      query: email,
    });
    const people = yield* owner.client.accessAdminPeople
      .listAccessPeople({ payload })
      .pipe(Effect.mapError((error) => ownerRefused(PHASE, step, 'shell-super-app', describeFailure(error))));
    const person = people.items.find((candidate) => candidate.email === email);
    if (person === undefined) {
      return yield* stepFailed(PHASE, step, 'a person of the Tenant', 'no person with that email');
    }
    const held = heldAccess(person);
    if (held.length > 0) {
      return yield* stepFailed(PHASE, step, 'a dedicated benchmark person without access', held.join(', '));
    }
    return yield* grantRunRole(owner, runId, step, person.principalId, restrictedRoleAdmits);
  });

/** A step that failed or misses an owner capability; a Blocked step (the client binding left to the operator) is not. */
const fatal = (outcome: HarnessOutcome) => {
  const verdict = verdictOf(outcome);
  return verdict === 'FAIL' || verdict === 'MISSING';
};

const reserveManifest = (options: SeedOptions) =>
  FileSystem.FileSystem.pipe(Effect.flatMap((fs) => fs.open(options.manifestPath, { flag: 'wx', mode: 0o600 })));

const seedOnTarget =
  (options: SeedOptions, projectionApiKey: Redacted.Redacted) => (registerSignOut: RegisterSignOut) =>
    Effect.gen(function* seedTarget() {
      const passwords = yield* readPasswords(options.accountsPath);
      const password = passwords.get(options.ownerEmail);
      if (password === undefined) {
        return yield* new CapacityTargetError({ reason: 'the accounts file has no password for the owner' });
      }
      const client = yield* openShellClient(options.origin);
      yield* registerSignOut(client.authentication.signOut({}));
      const signedIn = yield* runStep(
        signInWithClient(client, PHASE, options.origin, {
          email: options.ownerEmail,
          legalEntityId: options.legalEntityId,
          password,
        }),
        (session) => passed(PHASE, 'owner session', session.principalId),
      );
      if (Option.isNone(signedIn)) {
        return yield* new CapacityTargetError({ reason: 'the owner cannot sign in' });
      }
      // Allow retries after credential errors, but never start a governed write without a private destination.
      const output = yield* reserveManifest(options);
      const session = signedIn.value;
      const runId = yield* newRunId;
      const token = runToken(runId);
      const context: SeedContext = {
        legalEntityId: options.legalEntityId,
        runId,
        session,
        token,
        worstCaseMembers: options.worstCaseMembers,
      };
      yield* Console.log(`seeding run ${runId}, token ${token}`);
      const seeded = yield* seedRun(context);
      const deep = yield* runStep(seedDeepChain(context, options.categoryDepth), ({ categoryIds }) =>
        passed(PHASE, 'deep category chain', `${String(categoryIds.length)} levels`),
      );
      const restricted = yield* runStep(restrictAccount(session, runId, options.restrictedEmail), (assignmentId) =>
        passed(PHASE, 'restricted staff role', `${options.restrictedEmail}: assignment ${assignmentId}`),
      );
      const seededCategoryIds = [
        ...seeded.records.flatMap(({ kind, resourceId }) => (kind === 'category' ? [resourceId] : [])),
        ...Option.toArray(deep).flatMap(({ categoryIds }) => categoryIds),
      ];
      // Before the projection is requested, so its first build already publishes every Category.
      yield* runStep(grantCategoryDiscovery(context, seededCategoryIds), (granted) =>
        passed(PHASE, 'category discovery', `${String(granted)} Categories`),
      );
      const setup = yield* setUpStorefront({
        clientPrincipalId: Option.none(),
        configurationAttempts: options.configurationAttempts,
        languageTag: options.locale,
        legalEntityId: options.legalEntityId,
        market: seeded.market,
        products: [...seeded.storefrontProducts, ...Option.toArray(deep).map(({ storefront }) => storefront)],
        projectionApiKey: Option.some(projectionApiKey),
        runId,
        session,
        worstCase: seeded.worstCase,
      });
      const failures = (yield* allOutcomes).filter(fatal);
      if (
        failures.length > 0 ||
        Option.isNone(setup) ||
        Option.isNone(deep) ||
        Option.isNone(restricted) ||
        Option.isNone(seeded.worstCase)
      ) {
        return yield* new CapacityTargetError({
          reason: `${String(failures.length)} seeding steps did not pass; see the table above`,
        });
      }
      const published = new Set(setup.value.productIds);
      const records = seeded.records.map(seededRecord);
      const products = seeded.records.filter(({ kind, resourceId }) => kind === 'product' && published.has(resourceId));
      const root = records.find(({ kind }) => kind === 'category');
      if (root === undefined) {
        return yield* new CapacityTargetError({ reason: 'no realistic Category was seeded' });
      }
      const facts = {
        deep: { categoryIds: deep.value.categoryIds, leaf: deep.value.leaf, product: deep.value.product },
        languageTag: options.locale,
        legalEntityId: options.legalEntityId,
        ownerEmail: options.ownerEmail,
        records,
        restrictedAssignmentId: restricted.value,
        restrictedEmail: options.restrictedEmail,
        rootCategoryId: root.resourceId,
        storefrontAppId: setup.value.storefrontAppId,
        storefrontProducts: products.map((record) => ({
          marker: record.marker,
          productId: record.resourceId,
          title: realisticTitle(record),
        })),
        tenantId: session.tenantId,
        token,
        worstCase: {
          codes: worstCaseCodes(token, 0, tokenSeed(token) % 10_000),
          members: options.worstCaseMembers,
          productId: seeded.worstCase.value.productId,
          variantId: seeded.worstCase.value.variantId,
        },
      } satisfies CapacitySeedFacts;
      return { facts, output };
    });

/** A lowercase UUID derived from a label, so a dry run is reproducible and names no real record. */
const syntheticId = (label: string) => {
  const hex = createHash('sha256').update(label).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/** The facts a seeding with these options would record, without sending anything. */
const syntheticFacts = (options: SeedOptions): CapacitySeedFacts => {
  const token = runToken(syntheticId('search-capacity-dry-run'));
  const record = (kind: string, moduleId: string, resourceType: string, ordinal: number): SeededRecord => ({
    kind,
    marker: recordMarker(token, ordinal),
    moduleId,
    ordinal,
    resourceId: syntheticId(`${kind}:${String(ordinal)}`),
    resourceType,
  });
  const realistic = REALISTIC_SEED.products.map((_, index) =>
    record('product', CATALOG_MODULE, 'commerce.catalog.product', REALISTIC_PRODUCT_OFFSET + index),
  );
  const leaf = record('category', CATALOG_MODULE, CATEGORY_TYPE, 99 + options.categoryDepth);
  return {
    deep: {
      categoryIds: Array.from({ length: options.categoryDepth }, (_, level) => syntheticId(`deep:${String(level)}`)),
      leaf,
      product: { marker: recordMarker(token, 99), productId: syntheticId('deep-product'), title: 'Hluboko' },
    },
    languageTag: options.locale,
    legalEntityId: options.legalEntityId,
    ownerEmail: options.ownerEmail,
    records: [
      record('party', 'party.registry', 'party.registry.party', 0),
      record('category', CATALOG_MODULE, CATEGORY_TYPE, 10),
      ...realistic,
      record('project', 'projects', 'projects.project', 30),
      record('content', 'commerce.content', 'commerce.content.content', 40),
    ],
    restrictedAssignmentId: syntheticId('restricted-assignment'),
    restrictedEmail: options.restrictedEmail,
    rootCategoryId: syntheticId('category:10'),
    storefrontAppId: syntheticId('storefront'),
    storefrontProducts: realistic.map((product) => ({
      marker: product.marker,
      productId: product.resourceId,
      title: realisticTitle(product),
    })),
    tenantId: syntheticId('tenant'),
    token,
    worstCase: {
      codes: worstCaseCodes(token, 0, tokenSeed(token) % 10_000),
      members: options.worstCaseMembers,
      productId: syntheticId('worst-case'),
      variantId: syntheticId('worst-case-variant'),
    },
  };
};

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const seedCapacity = Effect.fn('SearchCapacity.seed')(function* seedCapacity(options: SeedOptions) {
  const {
    failedSignOuts,
    value: { facts, output },
  } = options.dryRun
    ? { failedSignOuts: 0, value: { facts: syntheticFacts(options), output: yield* reserveManifest(options) } }
    : yield* withStaffSessions(
        seedOnTarget(
          options,
          yield* Config.Redacted('ONTOS_CAPACITY_PROJECTION_API_KEY').pipe(
            Effect.mapError(
              () =>
                new CapacityTargetError({
                  reason: 'Set ONTOS_CAPACITY_PROJECTION_API_KEY to the projection requester key',
                }),
            ),
          ),
        ),
      );
  const manifest = yield* buildCapacityManifest(facts);
  const text = `${yield* encodeJson(manifest)}\n`;
  // The written manifest is exactly what the job decodes: a seeding that produced something else fails here.
  yield* decodeCapacityFixtureManifest(text).pipe(
    Effect.mapError(() => new CapacityTargetError({ reason: 'the built manifest is invalid' })),
  );
  yield* output.writeAll(new TextEncoder().encode(text));
  if (failedSignOuts > 0) {
    return yield* new CapacityTargetError({ reason: 'seed manifest saved but staff sign-out was not confirmed' });
  }
  return yield* Console.log(
    [
      `${options.dryRun ? 'dry run: ' : ''}manifest ${manifest.fixtureId} with ${String(manifest.questions.length)} questions written to ${options.manifestPath}`,
      `storefront application ${facts.storefrontAppId} of tenant ${facts.tenantId}`,
      `edge: ONTOS_STOREFRONT_CLIENT_LIMITS='${yield* capacityClientLimitsConfiguration(facts)}'`,
    ].join('\n'),
  );
});

const cli = Command.make(
  'search-capacity-seed',
  {
    accountsPath: Flag.String('accounts').pipe(
      Flag.withDescription('The DEV account file (accounts.json or the DEV_EXTRA_ACCOUNTS_JSON bundle); never printed'),
    ),
    categoryDepth: Flag.Int('category-depth').pipe(Flag.withDefault(DEFAULT_CATEGORY_DEPTH)),
    configurationAttempts: Flag.Int('configuration-attempts').pipe(
      Flag.withDescription('Seconds the storefront search configuration waits for its first serving slice'),
      Flag.withDefault(600),
    ),
    dryRun: Flag.Boolean('dry-run').pipe(
      Flag.withDefault(false),
      Flag.withDescription('Write the manifest of a synthetic seeding; send nothing'),
    ),
    legalEntityId: Flag.String('legal-entity-id').pipe(
      Flag.withDescription("The Tenant's Selling Legal Entity: the market's seller and the staff company"),
    ),
    locale: Flag.String('locale').pipe(Flag.withDefault('cs-CZ')),
    manifestPath: Flag.String('out').pipe(Flag.withDescription('Where the fixture manifest is written')),
    origin: Flag.String('origin').pipe(Flag.withDefault('https://ontos.web-revolution.cz')),
    ownerEmail: Flag.String('owner-email').pipe(
      Flag.withDescription('The Tenant owner who seeds and administers access'),
      Flag.withDefault('superadmin@ontos.web-revolution.cz'),
    ),
    restrictedEmail: Flag.String('restricted-email').pipe(
      Flag.withDescription(
        'A dedicated benchmark person of the same Tenant holding no role, team or delegation; it gets only the restricted run role',
      ),
    ),
    worstCaseMembers: Flag.Int('worst-case-members').pipe(Flag.withDefault(WORST_CASE_MEMBERS)),
  },
  (flags) =>
    seedCapacity({
      ...flags,
      categoryDepth: Math.max(1, flags.categoryDepth),
      worstCaseMembers: Math.min(WORST_CASE_MEMBERS, Math.max(1, flags.worstCaseMembers)),
    }).pipe(
      Effect.scoped,
      Effect.tapError((failure) => Console.error(`Search capacity seeding: ${failure.message}`)),
    ),
);

if (import.meta.main) {
  const services = Layer.mergeAll(
    NodeServices.layer,
    RecorderLive,
    SecureRandom.layerWebCrypto,
    FetchHttpClient.layer,
    // A redirect could carry a session off the origin the seeding was pointed at.
    Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'error' }),
  );
  NodeRuntime.runMain(Command.run(cli, { version: '1.0.0' }).pipe(Effect.provide(services)));
}
