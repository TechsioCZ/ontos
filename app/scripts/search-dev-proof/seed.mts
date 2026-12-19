import { Clock, DateTime, Effect, Match, Option, Schema } from 'effect';
import type { HttpClient } from 'effect/http';

import { AddProductCategoryAssignmentPayloadSchema } from '../../verticals/catalog/shared/actions/add-product-category-assignment.ts';
import { CreateProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/create-product-category.ts';
import { CreateProductPayloadSchema } from '../../verticals/catalog/shared/actions/create-product.ts';
import {
  DISCOVERY_FIELD_GRANT_CHANGE,
  GovernDiscoveryAuthorityPayloadSchema,
} from '../../verticals/catalog/shared/actions/govern-discovery-authority.ts';
import { SetProductLocalizedFactsPayloadSchema } from '../../verticals/catalog/shared/actions/localized-facts.ts';
import { RenameProductCategoryPayloadSchema } from '../../verticals/catalog/shared/actions/rename-product-category.ts';
import { executeAddProductCategoryAssignmentWithAuthorization } from '../../verticals/catalog/src/api/add-product-category-assignment-action-client.ts';
import { executeCreateProductCategoryWithAuthorization } from '../../verticals/catalog/src/api/create-product-category-action-client.ts';
import { executeRenameProductCategoryWithAuthorization } from '../../verticals/catalog/src/api/rename-product-category-action-client.ts';
import { executeCreateProductWithAuthorization } from '../../verticals/catalog/src/api/create-product-action-client.ts';
import { executeGovernDiscoveryAuthorityWithAuthorization } from '../../verticals/catalog/src/api/govern-discovery-authority-action-client.ts';
import { executeSetProductLocalizedFactsWithAuthorization } from '../../verticals/catalog/src/api/set-product-localized-facts-action-client.ts';
import {
  CreatePartyPayloadSchema,
  UpdatePartyPayloadSchema,
} from '../../verticals/party-registry/shared/command-api.ts';
import type { PartyRef } from '../../verticals/party-registry/shared/resources/party.ts';
import {
  createPartyWithAuthorization,
  updatePartyWithAuthorization,
} from '../../verticals/party-registry/src/api/party-command-client.ts';
import { ArchiveProjectPayloadSchema } from '../../verticals/projects/shared/actions/archive-project.ts';
import { CreateProjectPayloadSchema } from '../../verticals/projects/shared/actions/create-project.ts';
import { executeArchiveProjectWithAuthorization } from '../../verticals/projects/src/api/archive-project-action-client.ts';
import { executeCreateProjectWithAuthorization } from '../../verticals/projects/src/api/create-project-action-client.ts';
import { stepFailed } from '../search-local/outcomes.mts';
import type { HarnessStepError } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import type { GovernedActionOptions } from '../search-local/owner-call.mts';
import { longText, recordMarker } from '../search-local/seed-data.mts';
import type { StaffSession } from '../search-local/session.mts';
import { check, record } from './report.mts';
import type { ProofFields, ProofPhase } from './report.mts';

/*
 * What one run creates in the OntOS Demo tenant, as demo-owner, through the owners' governed Actions with
 * run-stable idempotency keys (main's generated `execute…WithAuthorization` clients, each candidate decoded through
 * the owner's payload schema first, via the local harness's `governedAction`): an organization in Party Registry, a
 * Category and a Product in Catalog, and a Project. Every title carries the run's own word, so a run only ever asks
 * for its own records and a rerun never collides with an earlier one.
 */

export const OWNER_ACTOR = 'search-dev-proof';

/**
 * How staff search decides a record: the owner's LIST capability and the scope it is granted in. A capability whose
 * declaration selects records (`recordModuleKey`) is decided per record, so the Shell explains it only for a named one.
 */
export interface ListAccess {
  readonly capabilityKey: string;
  readonly recordModuleKey?: string;
  readonly scope: 'company' | 'tenant';
}

const FACILITY = 'facility.operations';

/** Staff search units the proof knows, by resource type: the list read each one is decided on. */
export const LIST_ACCESS = new Map<string, ListAccess>([
  ['commerce.catalog.product', { capabilityKey: 'commerce.catalog.product.list', scope: 'tenant' }],
  ['commerce.catalog.product-category', { capabilityKey: 'commerce.catalog.product-category.list', scope: 'tenant' }],
  [
    'commerce.catalog.variant',
    { capabilityKey: 'commerce.catalog.variant.read', recordModuleKey: 'commerce.catalog', scope: 'tenant' },
  ],
  [
    'commerce.promotion.promotion',
    { capabilityKey: 'commerce.promotion.promotion.read', recordModuleKey: 'commerce.promotion', scope: 'company' },
  ],
  [
    'privacy.core.processing-purpose',
    { capabilityKey: 'privacy.core.processing-purpose.read', recordModuleKey: 'privacy.core', scope: 'company' },
  ],
  [
    'party.registry.party',
    { capabilityKey: 'party.registry.party.search', recordModuleKey: 'party.registry', scope: 'tenant' },
  ],
  ['projects.project', { capabilityKey: 'projects.core.project.list', scope: 'company' }],
  ['integration.symmy.import-job', { capabilityKey: 'integration.symmy.import-job.read', scope: 'company' }],
  ['work.tasks.task', { capabilityKey: 'work.tasks.task.read', recordModuleKey: 'work.tasks', scope: 'company' }],
  [
    'demo.workforce.employee',
    { capabilityKey: 'demo.workforce.employee.read', recordModuleKey: 'demo.workforce', scope: 'company' },
  ],
  ['demo.tagging.tag', { capabilityKey: 'demo.tagging.tag.read', recordModuleKey: 'demo.tagging', scope: 'company' }],
  [
    'facility.operations.asset',
    { capabilityKey: 'facility.operations.asset.read', recordModuleKey: FACILITY, scope: 'company' },
  ],
  [
    'facility.operations.device',
    { capabilityKey: 'facility.operations.device.read', recordModuleKey: FACILITY, scope: 'company' },
  ],
  [
    'facility.operations.document',
    { capabilityKey: 'facility.operations.document.read', recordModuleKey: FACILITY, scope: 'company' },
  ],
  [
    'facility.operations.meter',
    { capabilityKey: 'facility.operations.meter.read', recordModuleKey: FACILITY, scope: 'company' },
  ],
]);

export interface ProofRecord {
  readonly kind: 'category' | 'party' | 'product' | 'project';
  readonly marker: string;
  readonly moduleId: string;
  readonly resourceId: string;
  readonly resourceType: string;
}

/** The run's Product as Catalog created it, for the storefront to publish and rename. */
export interface SeededProduct {
  readonly assignedCategoryId?: string;
  readonly marker: string;
  readonly ordinal: number;
  readonly productId: string;
  readonly revision: number;
  readonly variantId: string;
}

export interface SeedContext {
  readonly runId: string;
  readonly session: StaffSession;
  readonly token: string;
}

type OwnerEffect<A> = Effect.Effect<A, HarnessStepError, HttpClient.HttpClient>;

export interface SeedResult {
  readonly archiveProject: Option.Option<OwnerEffect<unknown>>;
  readonly product: Option.Option<SeededProduct>;
  readonly records: readonly ProofRecord[];
  /** Renames the run Category, which the run Product is assigned to: a shared Catalog change. */
  readonly renameCategory: Option.Option<(marker: string) => OwnerEffect<unknown>>;
  /** Renames the Party so its title carries the new word instead. */
  readonly renameParty: Option.Option<(marker: string) => OwnerEffect<unknown>>;
}

const PHASE = 'seed';
const STAFF_PHASE = 'staff-search';
/** Catalog's storefront language; the Product's localized facts carry its searchable name there. */
export const STOREFRONT_LOCALE = 'cs';
const PARTY_NAME = 'Železářství Kůň s.r.o.';
const PARTY_REGISTRY = 'party-registry';
const CATALOG = 'catalog';
const PROJECTS = 'projects';
const sameProduct = Schema.toEquivalence(AddProductCategoryAssignmentPayloadSchema.fields.productRef);
const sameCategory = Schema.toEquivalence(AddProductCategoryAssignmentPayloadSchema.fields.categoryRef);
const CATEGORY_NAME = 'Šroubováky';
export const PRODUCT_NAME = 'Šroubovák nerezový';
const PROJECT_NAME = 'Rekonstrukce dílny';
/** Record ordinals of the run: each gives the record its own word (`recordMarker`). */
const ORDINAL = { category: 1, party: 0, product: 2, project: 3 } as const;

export const idempotencyKey = (context: Pick<SeedContext, 'runId'>, step: string) =>
  `${OWNER_ACTOR}:${context.runId}:${step}`.slice(0, 200);
export const reason = (context: Pick<SeedContext, 'runId'>) => `Search DEV proof run ${context.runId}`;
const isoNow = Clock.currentTimeMillis.pipe(Effect.map((millis) => DateTime.formatIso(DateTime.makeUnsafe(millis))));

/** The fields of an owner's refusal, as the local harness typed it. */
export const refusalFields = ({ outcome }: HarnessStepError): ProofFields =>
  Match.value(outcome).pipe(
    Match.tagsExhaustive({
      Blocked: ({ blockedBy }): ProofFields => ({ blockedBy, outcome: 'Blocked' }),
      CapabilityMissing: ({ capability, owner }): ProofFields => ({ capability, outcome: 'CapabilityMissing', owner }),
      Failed: ({ observed }): ProofFields => ({ observed, outcome: 'Failed' }),
      OwnerRefused: ({ owner, reason: refusal }): ProofFields => ({ outcome: 'OwnerRefused', owner, reason: refusal }),
      PayloadRefused: ({ issue, owner }): ProofFields => ({ issue, outcome: 'PayloadRefused', owner }),
    }),
  );

/** Runs one owner step and records it: PASS with the fields of its answer, FAIL with the owner's refusal. */
export const ownerStep = <A, R>(
  phase: ProofPhase,
  step: string,
  effect: Effect.Effect<A, HarnessStepError, R>,
  fieldsOf: (value: A) => ProofFields,
) =>
  Effect.matchEffect(effect, {
    onFailure: (error) =>
      record(
        check(phase, step, 'FAIL', { expected: 'the owner commits the Action', fields: refusalFields(error) }),
      ).pipe(Effect.as(Option.none<A>())),
    onSuccess: (value) =>
      record(check(phase, step, 'PASS', { fields: fieldsOf(value) })).pipe(Effect.as(Option.some(value))),
  });

/** Party Registry's command client takes the correlation inside its options; this adapts it to one call shape. */
export const partyCommand =
  <Payload, Success, Failure, Requirements>(
    command: (
      payload: Payload,
      header: string,
      options: GovernedActionOptions & { readonly correlationId: string },
    ) => Effect.Effect<Success, Failure, Requirements>,
  ) =>
  (payload: Payload, header: string, requestCorrelation: string, options: GovernedActionOptions) =>
    command(payload, header, { ...options, correlationId: requestCorrelation });

/** The Party's new title, which carries `renamed`; a new Party is at revision 1. */
const renameParty = (context: SeedContext, partyRef: PartyRef, renamed: string) =>
  Effect.gen(function* rename() {
    const step = 'party rename';
    return yield* governedAction({
      audience: PARTY_REGISTRY,
      candidate: {
        businessName: `${PARTY_NAME} ${renamed}`,
        expectedRevision: 1,
        partyRef,
        provenanceMethod: 'manual',
        provenanceSource: OWNER_ACTOR,
        validFrom: yield* isoNow,
      },
      execute: partyCommand(updatePartyWithAuthorization),
      idempotencyKey: idempotencyKey(context, step),
      phase: STAFF_PHASE,
      schema: UpdatePartyPayloadSchema,
      session: context.session,
      step,
    });
  });

const seedParty = (context: SeedContext, marker: string) =>
  Effect.gen(function* party() {
    const step = 'party';
    const validFrom = yield* isoNow;
    const created = yield* ownerStep(
      PHASE,
      `create party "${marker}"`,
      governedAction({
        audience: PARTY_REGISTRY,
        candidate: {
          candidate: {
            businessName: `${PARTY_NAME} ${marker}`,
            evidenceRefs: [],
            officialIdentifiers: [],
            partyType: 'ORGANIZATION',
            provenance: { method: 'manual', source: OWNER_ACTOR },
            // The owner admits a manual Party only on the acting staff person's attestation of one subject.
            subjectEvidence: [
              {
                basis: 'REVIEWED_DOCUMENT',
                evidenceRef: `${OWNER_ACTOR}/${marker}`,
                kind: 'ACTOR_ATTESTATION',
                observedSubject: 'ORGANIZATION',
                statement: 'Reviewed by the search DEV proof',
                subjectKey: `${OWNER_ACTOR}-${marker}`,
              },
            ],
            validFrom,
          },
        },
        execute: partyCommand(createPartyWithAuthorization),
        idempotencyKey: idempotencyKey(context, step),
        phase: PHASE,
        schema: CreatePartyPayloadSchema,
        session: context.session,
        step,
      }).pipe(
        Effect.flatMap((outcome) =>
          outcome.outcome === 'AMBIGUOUS'
            ? Effect.fail(stepFailed(PHASE, step, 'CREATED', 'AMBIGUOUS duplicate candidate'))
            : Effect.succeed(outcome.partyRef),
        ),
      ),
      (partyRef) => ({ resourceId: partyRef.resourceId }),
    );
    return created.pipe(
      Option.map((partyRef) => ({
        record: {
          kind: 'party',
          marker,
          moduleId: partyRef.moduleId,
          resourceId: partyRef.resourceId,
          resourceType: partyRef.resourceType,
        } satisfies ProofRecord,
        rename: (renamed: string) => renameParty(context, partyRef, renamed),
      })),
    );
  });

const seedCategory = (context: SeedContext, marker: string) =>
  ownerStep(
    PHASE,
    `create category "${marker}"`,
    governedAction({
      audience: CATALOG,
      candidate: { name: `${CATEGORY_NAME} ${marker}`, reason: reason(context) },
      execute: executeCreateProductCategoryWithAuthorization,
      idempotencyKey: idempotencyKey(context, 'category'),
      phase: PHASE,
      schema: CreateProductCategoryPayloadSchema,
      session: context.session,
      step: 'category',
    }).pipe(
      Effect.filterOrFail(
        ({ category, changed }) =>
          changed &&
          category.categoryRef.tenantId === context.session.tenantId &&
          category.name === `${CATEGORY_NAME} ${marker}` &&
          category.lifecycle === 'ACTIVE' &&
          category.revision === 1,
        () => stepFailed(PHASE, 'category', 'a new active run Category', 'mismatched creation receipt'),
      ),
    ),
    (created) => ({ resourceId: created.category.categoryRef.resourceId }),
  ).pipe(
    Effect.map((created) =>
      created.pipe(
        Option.map(({ category }) => ({
          categoryRef: category.categoryRef,
          record: {
            kind: 'category',
            marker,
            moduleId: category.categoryRef.moduleId,
            resourceId: category.categoryRef.resourceId,
            resourceType: category.categoryRef.resourceType,
          } satisfies ProofRecord,
          rename: (renamed: string) =>
            governedAction({
              audience: CATALOG,
              candidate: {
                categoryRef: category.categoryRef,
                expectedRevision: category.revision,
                name: `${CATEGORY_NAME} ${renamed}`,
                reason: reason(context),
              },
              execute: executeRenameProductCategoryWithAuthorization,
              idempotencyKey: idempotencyKey(context, 'category rename'),
              phase: PHASE,
              schema: RenameProductCategoryPayloadSchema,
              session: context.session,
              step: 'category rename',
            }),
        })),
      ),
    ),
  );

/** The Product's localized facts in the storefront language; the name carries `marker`. */
export const productFacts = (marker: string, ordinal: number) => ({
  description: longText('cs-CZ', ordinal, 600),
  name: `${PRODUCT_NAME} ${marker}`,
});

export const seedProduct = (context: SeedContext) => {
  const marker = recordMarker(context.token, ORDINAL.product);
  return ownerStep(
    PHASE,
    `create product "${marker}"`,
    Effect.gen(function* product() {
      const created = yield* governedAction({
        audience: CATALOG,
        candidate: {
          classification: { kind: 'INDEPENDENT_PRODUCT' },
          description: longText('cs-CZ', ORDINAL.product, 600),
          name: `${PRODUCT_NAME} ${marker}`,
          reason: reason(context),
        },
        execute: executeCreateProductWithAuthorization,
        idempotencyKey: idempotencyKey(context, 'product'),
        phase: PHASE,
        schema: CreateProductPayloadSchema,
        session: context.session,
        step: 'product',
      });
      const { productRef } = created.product;
      if (productRef.tenantId !== context.session.tenantId || created.product.name !== `${PRODUCT_NAME} ${marker}`) {
        return yield* stepFailed(PHASE, 'product', 'the run Product', 'mismatched creation receipt');
      }
      // The facts are at revision 0 before their first set; the storefront rename expects 1.
      yield* governedAction({
        audience: CATALOG,
        candidate: {
          evidenceRefs: [`${OWNER_ACTOR}:${context.runId}`],
          expectedRevision: 0,
          facts: productFacts(marker, ORDINAL.product),
          locale: STOREFRONT_LOCALE,
          productRef,
          reason: reason(context),
        },
        execute: executeSetProductLocalizedFactsWithAuthorization,
        idempotencyKey: idempotencyKey(context, `product facts ${STOREFRONT_LOCALE}`),
        phase: PHASE,
        schema: SetProductLocalizedFactsPayloadSchema,
        session: context.session,
        step: `product facts ${STOREFRONT_LOCALE}`,
      });
      return {
        product: {
          marker,
          ordinal: ORDINAL.product,
          productId: productRef.resourceId,
          revision: created.product.revision,
          variantId: created.variantId,
        } satisfies SeededProduct,
        productRef,
        record: {
          kind: 'product',
          marker,
          moduleId: productRef.moduleId,
          resourceId: productRef.resourceId,
          resourceType: productRef.resourceType,
        } satisfies ProofRecord,
      };
    }),
    ({ product }) => ({ productId: product.productId, variantId: product.variantId }),
  );
};

const seedProject = (context: SeedContext, marker: string) =>
  Effect.gen(function* project() {
    // A project prefix is short upper-case letters; the run token's letters keep it unique per run.
    const prefix = context.token.slice(2, 6).toUpperCase();
    const created = yield* ownerStep(
      PHASE,
      `create project "${marker}"`,
      governedAction({
        audience: PROJECTS,
        candidate: { name: `${PROJECT_NAME} ${marker}`, ownerPrincipalId: context.session.principalId, prefix },
        execute: executeCreateProjectWithAuthorization,
        idempotencyKey: idempotencyKey(context, 'project'),
        phase: PHASE,
        schema: CreateProjectPayloadSchema,
        session: context.session,
        step: 'project',
      }),
      ({ projectId }) => ({ prefix, resourceId: projectId }),
    );
    return created.pipe(
      Option.map(({ projectId }) => ({
        archive: governedAction({
          audience: PROJECTS,
          candidate: { projectId },
          execute: executeArchiveProjectWithAuthorization,
          idempotencyKey: idempotencyKey(context, 'project archive'),
          phase: STAFF_PHASE,
          schema: ArchiveProjectPayloadSchema,
          session: context.session,
          step: 'project archive',
        }),
        record: {
          kind: 'project',
          marker,
          moduleId: 'projects.core',
          resourceId: projectId,
          resourceType: 'projects.project',
        } satisfies ProofRecord,
      })),
    );
  });

const grantCategoryFacet = (
  context: SeedContext,
  categoryRef: typeof AddProductCategoryAssignmentPayloadSchema.fields.categoryRef.Type,
) =>
  Effect.gen(function* grant() {
    const step = 'category facet';
    const { resourceId, resourceType, tenantId } = categoryRef;
    return yield* ownerStep(
      PHASE,
      `grant guest facet for category ${resourceId}`,
      governedAction({
        audience: CATALOG,
        candidate: {
          changes: [
            {
              decision: {
                effectiveFrom: yield* isoNow,
                revision: 1,
                state: 'GRANTED',
                target: {
                  field: 'CATEGORY_IDENTITY',
                  resourceId,
                  resourceType,
                  scope: 'B2C_GUEST_DISCOVERY',
                  tenantId,
                },
                use: 'FACET',
              },
              evidenceRefs: [`${OWNER_ACTOR}:${context.runId}`],
              expectedRevision: 0,
              kind: DISCOVERY_FIELD_GRANT_CHANGE,
            },
          ],
          reason: reason(context),
        },
        execute: executeGovernDiscoveryAuthorityWithAuthorization,
        idempotencyKey: idempotencyKey(context, step),
        phase: PHASE,
        schema: GovernDiscoveryAuthorityPayloadSchema,
        session: context.session,
        step,
      }).pipe(
        Effect.filterOrFail(
          ({ changes }) =>
            changes.length === 1 && changes[0].kind === DISCOVERY_FIELD_GRANT_CHANGE && changes[0].revision === 1,
          () => stepFailed(PHASE, step, 'one field grant at revision 1', 'mismatched authority receipt'),
        ),
      ),
      ({ changes }) => ({ grantId: changes[0].id, resourceId }),
    );
  });

/** The record of a seeded value, when the owner created it. */
const recordOf = <T extends { readonly record: ProofRecord }>(created: Option.Option<T>) =>
  Option.toArray(created.pipe(Option.map((seeded) => seeded.record)));

/** The run's four records; a record whose owner refused is simply absent and its FAIL is already recorded. */
export const seedRun = (context: SeedContext & { readonly grantGuestCategoryFacet?: boolean }) =>
  Effect.gen(function* seed() {
    const marker = (ordinal: number) => recordMarker(context.token, ordinal);
    const party = yield* seedParty(context, marker(ORDINAL.party));
    const category = yield* seedCategory(context, marker(ORDINAL.category));
    const product = yield* seedProduct(context);
    let assignedCategoryId: string | undefined;
    let assignedCategory: typeof category = Option.none();
    if (Option.isSome(category) && Option.isSome(product)) {
      const { categoryRef } = category.value;
      const { productRef } = product.value;
      const step = 'category assignment';
      const assignment = yield* ownerStep(
        PHASE,
        `assign product "${product.value.product.marker}" to category "${category.value.record.marker}"`,
        governedAction({
          audience: CATALOG,
          candidate: {
            categoryRef,
            productRef,
            reason: reason(context),
          },
          execute: executeAddProductCategoryAssignmentWithAuthorization,
          idempotencyKey: idempotencyKey(context, step),
          phase: PHASE,
          schema: AddProductCategoryAssignmentPayloadSchema,
          session: context.session,
          step,
        }).pipe(
          Effect.flatMap((assigned) =>
            assigned.changed &&
            assigned.assignmentRevision > 0 &&
            sameProduct(assigned.productRef, productRef) &&
            sameCategory(assigned.categoryRef, categoryRef)
              ? Effect.succeed(assigned)
              : Effect.fail(
                  stepFailed(PHASE, step, 'the run Product and Category refs', 'mismatched first assignment receipt'),
                ),
          ),
        ),
        (assigned) => ({ assignmentRevision: assigned.assignmentRevision }),
      );
      if (Option.isSome(assignment)) {
        assignedCategory = category;
        // Shared staff and assortment fixtures must not change guest discovery authority.
        if (
          context.grantGuestCategoryFacet === true &&
          Option.isSome(yield* grantCategoryFacet(context, categoryRef))
        ) {
          assignedCategoryId = categoryRef.resourceId;
        }
      }
    }
    const project = yield* seedProject(context, marker(ORDINAL.project));
    return {
      archiveProject: project.pipe(Option.map(({ archive }) => archive)),
      product: product.pipe(
        Option.map((created): SeededProduct =>
          assignedCategoryId === undefined ? created.product : { ...created.product, assignedCategoryId },
        ),
      ),
      records: [...recordOf(party), ...recordOf(category), ...recordOf(product), ...recordOf(project)],
      renameCategory: assignedCategory.pipe(Option.map(({ rename }) => rename)),
      renameParty: party.pipe(Option.map(({ rename }) => rename)),
    } satisfies SeedResult;
  });
