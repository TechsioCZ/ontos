import { symmyCustomerSourceRecordId } from '@app/shared-contracts/symmy';
import { DateTime, Effect, Option, Schema } from 'effect';

import { SYMMY_EFFECT_ASSIGNED_AT_ADMISSION } from '../../shared/domain/symmy-customer-batch.ts';
import type { SymmyGroupCustomerRows } from '../../shared/domain/symmy-customer-group-batch.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import type {
  SymmyPriceListCustomerFact,
  SymmyPriceListCustomersFacts,
} from '../../shared/domain/symmy-price-list-customers.ts';
import { uuidFromDigest } from './derived-identity.ts';
import type { Digest } from './symmy-price-list-plan.ts';

const commerceModuleId = 'commerce.customer-context';

const SYMMY_PRICE_LIST_ASSIGNMENT_REASON = 'Qualified Symmy source assigns the customer to this price list';

export const priceGroupAssignmentOperations = {
  counterparty: {
    entrypointKey: 'commerce.customer-context.assign-counterparty-price-group',
    moduleId: commerceModuleId,
    schemaVersion: '1',
  },
  retail: {
    entrypointKey: 'commerce.customer-context.assign-customer-price-group',
    moduleId: commerceModuleId,
    schemaVersion: '1',
  },
} as const;

/** The source the admitted route enrolls for its customers: the one `POST /customers/batch` recorded them under. */
export interface SymmyPriceListCustomerAuthority {
  readonly mappingRevision: string;
  readonly routeId: string;
  readonly routeRevision: string;
}

export interface SymmyPriceListCustomersPlanInput<Failure> {
  readonly authority: SymmyPriceListCustomerAuthority;
  readonly digest: Digest<Failure>;
  readonly facts: SymmyPriceListCustomersFacts | undefined;
  readonly idempotencyKey: string;
  /** The instant of the first admission. A replay never reaches this builder, it reads the saved plan. */
  readonly receivedAt: DateTime.Utc;
  readonly rows: SymmyGroupCustomerRows;
  readonly template: SymmyFixtureExecutionPlan;
}

interface AssignmentContext {
  readonly authority: SymmyPriceListCustomerAuthority;
  readonly occurrenceId: string;
  readonly priceGroupRef: SymmyPriceListCustomersFacts['priceGroupRef'];
  readonly receivedAt: DateTime.Utc;
  readonly source: {
    readonly entityKind: string;
    readonly issuerId: string;
    readonly sourceNamespace: string;
    readonly sourceRecordId: string;
  };
}

/** The list the customer already holds, with no end, is not assigned again. */
export const holdsPriceGroup = (
  { priceGroupAssignment }: Pick<SymmyPriceListCustomerFact, 'priceGroupAssignment'>,
  { resourceId, tenantId }: { readonly resourceId: string; readonly tenantId: string },
) =>
  priceGroupAssignment !== undefined &&
  priceGroupAssignment.effectiveTo === undefined &&
  priceGroupAssignment.priceGroupRef.resourceId === resourceId &&
  priceGroupAssignment.priceGroupRef.tenantId === tenantId;

const assignmentKey = 'price-list-assignment';

const keptAssignmentEffect = (fact: SymmyPriceListCustomerFact, context: AssignmentContext) => {
  const { authority, priceGroupRef, source } = context;
  return {
    effectKey: assignmentKey,
    intent: {
      _tag: 'NoOwnerWrite',
      keptAssignment: {
        priceGroupRef,
        request: {
          issuer: source.issuerId,
          mappingRevision: authority.mappingRevision,
          namespace: source.sourceNamespace,
          profileRefs: [fact.profile],
          recordType: source.entityKind,
          route: { id: authority.routeId, revision: authority.routeRevision },
        },
      },
      status: 'accepted_no_change',
    },
    operation:
      'counterpartyRef' in fact ? priceGroupAssignmentOperations.counterparty : priceGroupAssignmentOperations.retail,
  };
};

const assignmentEffect = (fact: SymmyPriceListCustomerFact, context: AssignmentContext) => {
  const { authority, occurrenceId, priceGroupRef, receivedAt, source } = context;
  const order = Math.floor(DateTime.toEpochMillis(receivedAt) / 1000);
  // No effectiveFrom: the owner starts the assignment at its own recording time.
  const common = {
    expectedProfileRevision: fact.profileRevision,
    priceGroupRef,
    source: {
      effectId: SYMMY_EFFECT_ASSIGNED_AT_ADMISSION,
      issuer: source.issuerId,
      mappingRevision: authority.mappingRevision,
      namespace: source.sourceNamespace,
      occurrenceId,
      order,
      recordId: source.sourceRecordId,
      recordType: source.entityKind,
      revision: `symmy-price-list-assignment-${order}`,
      route: { id: authority.routeId, revision: authority.routeRevision },
    },
  };
  const { moduleId, resourceId, resourceType, tenantId } = fact.profile;
  const originalTarget = { moduleId, resourceId, resourceType, tenantId };
  if (!('counterpartyRef' in fact)) {
    const { profile } = fact;
    return {
      effectKey: assignmentKey,
      intent: {
        _tag: 'AssignCustomerPriceGroup',
        authorizationSubject: { kind: profile.kind },
        payload: { ...common, profile, reason: SYMMY_PRICE_LIST_ASSIGNMENT_REASON },
      },
      operation: priceGroupAssignmentOperations.retail,
      originalTarget,
    };
  }
  const { counterpartyRef, profile } = fact;
  return {
    effectKey: assignmentKey,
    intent: {
      _tag: 'AssignCounterpartyPriceGroup',
      authorizationSubject: { counterpartyRef, kind: profile.kind },
      payload: {
        ...common,
        counterpartyRef,
        profile,
        // An organization is assigned as business data only: the owner takes no free-text reason for it.
        ...(fact.processingKind === 'ORG_BUSINESS_REFERENCE'
          ? { processingKind: 'ORGANIZATION_BUSINESS' }
          : { reason: SYMMY_PRICE_LIST_ASSIGNMENT_REASON }),
      },
    },
    operation: priceGroupAssignmentOperations.counterparty,
    originalTarget,
  };
};

/**
 * One item per submitted customer, in request order. A customer the owner holds no active profile for keeps its item
 * without an owner effect and is refused alone. Missing facts, or a profile resolved from another source than the
 * one the route enrolls, yield no plan, so nothing is admitted.
 */
export const buildSymmyPriceListCustomersPlan = Effect.fn('SymmyPriceListCustomersPlan.build')(
  function* buildSymmyPriceListCustomersPlan<Failure>(input: SymmyPriceListCustomersPlanInput<Failure>) {
    const { authority, digest, facts, idempotencyKey, receivedAt, rows, template } = input;
    const [{ source }] = template.items;
    if (facts === undefined) {
      return Option.none<SymmyFixtureExecutionPlan>();
    }
    const enrolledSource = facts.profiles.every(
      (fact) =>
        fact.issuer === source.issuerId &&
        fact.namespace === source.sourceNamespace &&
        fact.recordType === source.entityKind &&
        fact.mappingRevision === authority.mappingRevision &&
        fact.route.id === authority.routeId &&
        fact.route.revision === authority.routeRevision,
    );
    if (!enrolledSource) {
      return Option.none<SymmyFixtureExecutionPlan>();
    }
    const profiles = new Map<string, SymmyPriceListCustomerFact>(facts.profiles.map((fact) => [fact.recordId, fact]));
    const items = yield* Effect.forEach(
      rows,
      Effect.fn('SymmyPriceListCustomersPlan.row')(function* planRow({ customerId }, index) {
        const [sourceRecordId, occurrence] = yield* Effect.all(
          [
            symmyCustomerSourceRecordId(customerId, digest),
            digest(`price-list-customer\u0000${idempotencyKey}\u0000${index}`),
          ],
          { concurrency: 2 },
        );
        const itemSource = {
          entityKind: source.entityKind,
          issuerId: source.issuerId,
          sourceNamespace: source.sourceNamespace,
          sourceRecordId,
        };
        const occurrenceId = uuidFromDigest(occurrence);
        const identity = {
          itemKey: `price-list-customer-${index}`,
          source: itemSource,
          sourceOccurrenceId: occurrenceId,
        };
        const fact = profiles.get(sourceRecordId);
        const context = {
          authority,
          occurrenceId,
          priceGroupRef: facts.priceGroupRef,
          receivedAt,
          source: itemSource,
        };
        const assigned = (found: SymmyPriceListCustomerFact) =>
          holdsPriceGroup(found, facts.priceGroupRef)
            ? keptAssignmentEffect(found, context)
            : assignmentEffect(found, context);
        const effect = fact === undefined ? undefined : assigned(fact);
        return effect === undefined
          ? { ...identity, effects: [], unsupportedBranches: [{ branchKey: 'customer', kind: 'CustomerHint' }] }
          : { ...identity, effects: [effect] };
      }),
      { concurrency: 1 },
    );
    return Schema.decodeUnknownOption(SymmyFixtureExecutionPlanSchema)({ items });
  },
);
