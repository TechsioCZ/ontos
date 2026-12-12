import { defineScopedRoutine } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffEpochState,
  CoreSearchStaffWriterTransaction,
} from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import { withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { and, eq } from 'drizzle-orm';
import { Context, Effect, Option, Schema } from 'effect';

import { AssortmentPolicyPersistenceUnavailable } from '../../shared/domain/policy-errors.ts';
import {
  applicabilityBindingEndFacts,
  applicabilityBindings,
  closedBoundaries,
  closedBoundaryEndFacts,
  ruleRetirementFacts,
  ruleRevisions,
  stableRules,
} from '../database/schema.ts';
import type { AssortmentStaffSearchTransaction } from '../database/types.ts';
import {
  backfillApplicabilityBindingStaffIndexEntry,
  beginApplicabilityBindingStaffIndexRebuild,
  flipApplicabilityBindingStaffIndexRebuild,
  upsertApplicabilityBindingStaffIndexEntry,
} from '../search/applicability-binding.staff-index.ts';
import type { ApplicabilityBindingStaffIndexEntry } from '../search/applicability-binding.staff-index.ts';
import {
  backfillClosedAssortmentBoundaryStaffIndexEntry,
  beginClosedAssortmentBoundaryStaffIndexRebuild,
  flipClosedAssortmentBoundaryStaffIndexRebuild,
  upsertClosedAssortmentBoundaryStaffIndexEntry,
} from '../search/closed-assortment-boundary.staff-index.ts';
import type { ClosedAssortmentBoundaryStaffIndexEntry } from '../search/closed-assortment-boundary.staff-index.ts';
import {
  backfillRuleRevisionStaffIndexEntry,
  beginRuleRevisionStaffIndexRebuild,
  flipRuleRevisionStaffIndexRebuild,
  upsertRuleRevisionStaffIndexEntry,
} from '../search/rule-revision.staff-index.ts';
import type { RuleRevisionStaffIndexEntry } from '../search/rule-revision.staff-index.ts';
import {
  backfillStableRuleStaffIndexEntry,
  beginStableRuleStaffIndexRebuild,
  flipStableRuleStaffIndexRebuild,
  upsertStableRuleStaffIndexEntry,
} from '../search/stable-rule.staff-index.ts';
import type { StableRuleStaffIndexEntry } from '../search/stable-rule.staff-index.ts';

/** The narrow part of an owner transaction a staff write needs: its routine invoker and its scope. */
const writerTransaction = ({ invoke, scope }: CoreSearchStaffWriterTransaction): CoreSearchStaffWriterTransaction => ({
  invoke,
  scope,
});

/*
 * The Assortment units of the OntOS Search staff corpus, each decided under its staff detail read
 * (`commerce.assortment.<record>.read`). A Rule is titled by its stable code and a Rule Revision by its Rule's code and
 * number with its purpose, effect and selector; both are Tenant records found in every company
 * (`unrecorded-legal-entity`), a Rule until its retirement takes effect (the entry expires then). A Binding is titled
 * by the Rule Revision it binds with its audience and commercial scope, a Boundary by its subject with its purpose and
 * commercial scope; each belongs to its company and is found while the owner's visibility function finds it current
 * (from its effective start until its end, after which the entry expires). Every Action that writes a record writes its
 * entry in the same transaction; the entry of a record is rebuilt from the stored record, never from the request.
 */

const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });
const words = (...values: readonly (string | null | undefined)[]): string =>
  values.filter((value): value is string => value !== null && value !== undefined && value !== '').join(' ');
const epochOf = (instant: Date | undefined): number | undefined => instant?.getTime();

/** The stored facts of one Rule its entry carries. */
interface StableRuleStaffFacts {
  readonly retiredAt?: Date | undefined;
  readonly stableCode: string;
  readonly stableRuleId: string;
}

/** The stored facts of one Rule Revision its entry carries. */
interface RuleRevisionStaffFacts {
  readonly effect: string;
  readonly purpose: string;
  readonly revisionNumber: number;
  readonly ruleRevisionId: string;
  readonly selectorKind: string;
  readonly stableCode: string;
}

/** The stored facts of one Applicability Binding its entry carries. */
interface ApplicabilityBindingStaffFacts {
  readonly applicabilityBindingId: string;
  readonly bindingKind: string;
  readonly channelResourceId: string;
  readonly customerGroupResourceId: string | null;
  readonly endsAt?: Date | undefined;
  readonly legalEntityId: string;
  readonly marketResourceId: string | null;
  readonly revisionNumber: number;
  readonly stableCode: string;
  readonly storefrontResourceId: string | null;
  readonly subjectKind: string | null;
  readonly subjectResourceId: string | null;
}

/** The stored facts of one Closed Assortment Boundary its entry carries. */
interface ClosedAssortmentBoundaryStaffFacts {
  readonly channelResourceId: string;
  readonly closedBoundaryId: string;
  readonly endsAt?: Date | undefined;
  readonly legalEntityId: string;
  readonly marketResourceId: string | null;
  readonly purpose: string;
  readonly storefrontResourceId: string | null;
  readonly subjectKind: string;
  readonly subjectResourceId: string;
}

/** The staff entry of one Rule; it expires when the Rule's retirement takes effect. */
export const stableRuleStaffIndexEntry = (facts: StableRuleStaffFacts): StableRuleStaffIndexEntry => ({
  expiresAtEpochMillis: epochOf(facts.retiredAt),
  fields: {
    stableCode: shown(facts.stableCode),
    status: shown(facts.retiredAt === undefined ? 'active' : `retired ${facts.retiredAt.toISOString()}`),
  },
  listAccess: { recordKey: facts.stableRuleId },
  resourceId: facts.stableRuleId,
  title: facts.stableCode,
  version: facts.retiredAt === undefined ? '1' : '2',
});

/** The staff entry of one Rule Revision; a Revision never changes. */
export const ruleRevisionStaffIndexEntry = (facts: RuleRevisionStaffFacts): RuleRevisionStaffIndexEntry => {
  const title = `${facts.stableCode} #${String(facts.revisionNumber)}`;
  return {
    fields: {
      meaning: shown(words(facts.purpose, facts.effect, facts.selectorKind)),
      revision: shown(title),
      ruleCode: [shown(facts.stableCode)],
    },
    listAccess: { recordKey: facts.ruleRevisionId },
    resourceId: facts.ruleRevisionId,
    title,
    version: '1',
  };
};

/** The staff entry of one Applicability Binding; it expires when the Binding's end takes effect. */
export const applicabilityBindingStaffIndexEntry = (
  facts: ApplicabilityBindingStaffFacts,
): ApplicabilityBindingStaffIndexEntry => {
  const title = `${facts.stableCode} #${String(facts.revisionNumber)}`;
  return {
    expiresAtEpochMillis: epochOf(facts.endsAt),
    fields: {
      audience: shown(
        words(facts.bindingKind, facts.customerGroupResourceId, facts.subjectKind, facts.subjectResourceId),
      ),
      bindingScope: shown(words(facts.channelResourceId, facts.marketResourceId, facts.storefrontResourceId)),
      boundRuleCode: [shown(facts.stableCode)],
      rule: shown(title),
    },
    legalEntityId: facts.legalEntityId,
    listAccess: { recordKey: facts.applicabilityBindingId },
    resourceId: facts.applicabilityBindingId,
    title,
    version: facts.endsAt === undefined ? '1' : '2',
  };
};

/** The staff entry of one Closed Assortment Boundary; it expires when the Boundary's end takes effect. */
export const closedAssortmentBoundaryStaffIndexEntry = (
  facts: ClosedAssortmentBoundaryStaffFacts,
): ClosedAssortmentBoundaryStaffIndexEntry => {
  const title = `${facts.subjectKind} ${facts.subjectResourceId}`;
  return {
    expiresAtEpochMillis: epochOf(facts.endsAt),
    fields: {
      boundaryScope: shown(words(facts.channelResourceId, facts.marketResourceId, facts.storefrontResourceId)),
      purpose: shown(facts.purpose),
      subject: shown(title),
    },
    legalEntityId: facts.legalEntityId,
    listAccess: { recordKey: facts.closedBoundaryId },
    resourceId: facts.closedBoundaryId,
    title,
    version: facts.endsAt === undefined ? '1' : '2',
  };
};

type PersistenceUnavailable = InstanceType<typeof AssortmentPolicyPersistenceUnavailable>;

const unavailable = (cause: unknown): PersistenceUnavailable =>
  Object.defineProperty(
    new AssortmentPolicyPersistenceUnavailable({
      code: 'assortment_policy_persistence_unavailable',
      reason: 'Assortment staff search indexing is temporarily unavailable',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

/** The stored facts of Rule `stableRuleId` of the session's Tenant. */
const stableRuleFacts = Effect.fn('AssortmentStaffIndex.ruleFacts')(function* stableRuleFacts(
  transaction: AssortmentStaffSearchTransaction,
  stableRuleId: string,
) {
  const { tenantId } = transaction.scope;
  const [[rule], [retirement]] = yield* Effect.all(
    [
      transaction
        .select({ stableCode: stableRules.stableCode, stableRuleId: stableRules.stableRuleId })
        .from(stableRules)
        .where(and(eq(stableRules.tenantId, tenantId), eq(stableRules.stableRuleId, stableRuleId)))
        .limit(1),
      transaction
        .select({ effectiveAt: ruleRetirementFacts.effectiveAt })
        .from(ruleRetirementFacts)
        .where(and(eq(ruleRetirementFacts.tenantId, tenantId), eq(ruleRetirementFacts.stableRuleId, stableRuleId)))
        .limit(1),
    ],
    { concurrency: 1 },
  );
  if (rule === undefined) {
    return yield* unavailable('missing Rule');
  }
  const facts: StableRuleStaffFacts = { ...rule, retiredAt: retirement?.effectiveAt };
  return facts;
});

/** The stored facts of Rule Revision `ruleRevisionId` of the session's Tenant. */
const ruleRevisionFacts = Effect.fn('AssortmentStaffIndex.revisionFacts')(function* ruleRevisionFacts(
  transaction: AssortmentStaffSearchTransaction,
  ruleRevisionId: string,
) {
  const [revision] = yield* transaction
    .select({
      effect: ruleRevisions.effect,
      purpose: ruleRevisions.purpose,
      revisionNumber: ruleRevisions.revisionNumber,
      ruleRevisionId: ruleRevisions.ruleRevisionId,
      selectorKind: ruleRevisions.selectorKind,
      stableCode: stableRules.stableCode,
    })
    .from(ruleRevisions)
    .innerJoin(
      stableRules,
      and(eq(stableRules.tenantId, ruleRevisions.tenantId), eq(stableRules.stableRuleId, ruleRevisions.stableRuleId)),
    )
    .where(
      and(eq(ruleRevisions.tenantId, transaction.scope.tenantId), eq(ruleRevisions.ruleRevisionId, ruleRevisionId)),
    )
    .limit(1);
  if (revision === undefined) {
    return yield* unavailable('missing Rule Revision');
  }
  const facts: RuleRevisionStaffFacts = revision;
  return facts;
});

/** The stored facts of Applicability Binding `bindingId` of the session's Tenant and company. */
const applicabilityBindingFacts = Effect.fn('AssortmentStaffIndex.bindingFacts')(function* applicabilityBindingFacts(
  transaction: AssortmentStaffSearchTransaction,
  bindingId: string,
) {
  const { tenantId } = transaction.scope;
  const [[binding], [end]] = yield* Effect.all(
    [
      transaction
        .select({
          applicabilityBindingId: applicabilityBindings.applicabilityBindingId,
          bindingKind: applicabilityBindings.bindingKind,
          channelResourceId: applicabilityBindings.channelResourceId,
          customerGroupResourceId: applicabilityBindings.customerGroupResourceId,
          legalEntityId: applicabilityBindings.legalEntityId,
          marketResourceId: applicabilityBindings.marketResourceId,
          revisionNumber: ruleRevisions.revisionNumber,
          stableCode: stableRules.stableCode,
          storefrontResourceId: applicabilityBindings.storefrontResourceId,
          subjectKind: applicabilityBindings.subjectKind,
          subjectResourceId: applicabilityBindings.subjectResourceId,
        })
        .from(applicabilityBindings)
        .innerJoin(
          ruleRevisions,
          and(
            eq(ruleRevisions.tenantId, applicabilityBindings.tenantId),
            eq(ruleRevisions.ruleRevisionId, applicabilityBindings.ruleRevisionId),
          ),
        )
        .innerJoin(
          stableRules,
          and(
            eq(stableRules.tenantId, ruleRevisions.tenantId),
            eq(stableRules.stableRuleId, ruleRevisions.stableRuleId),
          ),
        )
        .where(
          and(
            eq(applicabilityBindings.tenantId, tenantId),
            eq(applicabilityBindings.applicabilityBindingId, bindingId),
          ),
        )
        .limit(1),
      transaction
        .select({ effectiveAt: applicabilityBindingEndFacts.effectiveAt })
        .from(applicabilityBindingEndFacts)
        .where(
          and(
            eq(applicabilityBindingEndFacts.tenantId, tenantId),
            eq(applicabilityBindingEndFacts.applicabilityBindingId, bindingId),
          ),
        )
        .limit(1),
    ],
    { concurrency: 1 },
  );
  if (binding === undefined) {
    return yield* unavailable('missing Applicability Binding');
  }
  const facts: ApplicabilityBindingStaffFacts = { ...binding, endsAt: end?.effectiveAt };
  return facts;
});

/** The stored facts of Closed Assortment Boundary `boundaryId` of the session's Tenant and company. */
const closedAssortmentBoundaryFacts = Effect.fn('AssortmentStaffIndex.boundaryFacts')(
  function* closedAssortmentBoundaryFacts(transaction: AssortmentStaffSearchTransaction, boundaryId: string) {
    const { tenantId } = transaction.scope;
    const [[boundary], [end]] = yield* Effect.all(
      [
        transaction
          .select({
            channelResourceId: closedBoundaries.channelResourceId,
            closedBoundaryId: closedBoundaries.closedBoundaryId,
            legalEntityId: closedBoundaries.legalEntityId,
            marketResourceId: closedBoundaries.marketResourceId,
            purpose: closedBoundaries.purpose,
            storefrontResourceId: closedBoundaries.storefrontResourceId,
            subjectKind: closedBoundaries.subjectKind,
            subjectResourceId: closedBoundaries.subjectResourceId,
          })
          .from(closedBoundaries)
          .where(and(eq(closedBoundaries.tenantId, tenantId), eq(closedBoundaries.closedBoundaryId, boundaryId)))
          .limit(1),
        transaction
          .select({ effectiveAt: closedBoundaryEndFacts.effectiveAt })
          .from(closedBoundaryEndFacts)
          .where(
            and(eq(closedBoundaryEndFacts.tenantId, tenantId), eq(closedBoundaryEndFacts.closedBoundaryId, boundaryId)),
          )
          .limit(1),
      ],
      { concurrency: 1 },
    );
    if (boundary === undefined) {
      return yield* unavailable('missing Closed Assortment Boundary');
    }
    const facts: ClosedAssortmentBoundaryStaffFacts = { ...boundary, endsAt: end?.effectiveAt };
    return facts;
  },
);

/** The records one Assortment write changed, whose entries it rewrites in its transaction. */
export interface AssortmentStaffChanges {
  readonly bindings?: readonly string[];
  readonly boundaries?: readonly string[];
  readonly revisions?: readonly string[];
  readonly rules?: readonly string[];
}

/** Rewrites the staff entries of the records `changes` names from what the transaction stored. */
const writeEntries = Effect.fn('AssortmentStaffIndex.writeEntries')(function* writeEntries(
  transaction: AssortmentStaffSearchTransaction,
  scope: OperationalScope,
  changes: AssortmentStaffChanges,
) {
  yield* Effect.forEach(
    changes.rules ?? [],
    (id) =>
      Effect.flatMap(stableRuleFacts(transaction, id), (facts) =>
        withStaffWriterOf(
          writerTransaction(transaction),
          upsertStableRuleStaffIndexEntry(stableRuleStaffIndexEntry(facts), scope),
        ),
      ),
    { concurrency: 1, discard: true },
  );
  yield* Effect.forEach(
    changes.revisions ?? [],
    (id) =>
      Effect.flatMap(ruleRevisionFacts(transaction, id), (facts) =>
        withStaffWriterOf(
          writerTransaction(transaction),
          upsertRuleRevisionStaffIndexEntry(ruleRevisionStaffIndexEntry(facts), scope),
        ),
      ),
    { concurrency: 1, discard: true },
  );
  yield* Effect.forEach(
    changes.bindings ?? [],
    (id) =>
      Effect.flatMap(applicabilityBindingFacts(transaction, id), (facts) =>
        withStaffWriterOf(
          writerTransaction(transaction),
          upsertApplicabilityBindingStaffIndexEntry(applicabilityBindingStaffIndexEntry(facts), scope),
        ),
      ),
    { concurrency: 1, discard: true },
  );
  yield* Effect.forEach(
    changes.boundaries ?? [],
    (id) =>
      Effect.flatMap(closedAssortmentBoundaryFacts(transaction, id), (facts) =>
        withStaffWriterOf(
          writerTransaction(transaction),
          upsertClosedAssortmentBoundaryStaffIndexEntry(closedAssortmentBoundaryStaffIndexEntry(facts), scope),
        ),
      ),
    { concurrency: 1, discard: true },
  );
});

/** The staff entry writer of one Assortment transaction: it rewrites the entries of the records a write changed. */
export type AssortmentStaffEntryWriter = (
  changes: AssortmentStaffChanges,
) => Effect.Effect<void, PersistenceUnavailable>;

/**
 * The staff entry writer of `transaction`, on the staff writers composition binds to it. A refused or failed staff
 * write fails the Assortment write that caused it, so a record and its entry commit or roll back together.
 */
export const assortmentStaffEntryWriter = Effect.fn('AssortmentStaffIndex.writer')(function* assortmentStaffEntryWriter(
  transaction: AssortmentStaffSearchTransaction,
  scope: OperationalScope,
): Effect.fn.Return<AssortmentStaffEntryWriter, never, CoreSearchStaffWriters> {
  const writers = Context.make(CoreSearchStaffWriters, yield* CoreSearchStaffWriters);
  return (changes) =>
    writeEntries(transaction, scope, changes).pipe(
      Effect.tapError((failure) =>
        Effect.logWarning('An Assortment staff search write failed').pipe(
          Effect.annotateLogs({ staffSearchFailure: failure._tag }),
        ),
      ),
      Effect.mapError(unavailable),
      Effect.provideContext(writers),
    );
});

/* The Tenant-wide rebuild ------------------------------------------------------------------------ */

const companyBindings = defineScopedRoutine({
  name: 'staff_search_applicability_bindings',
  ownerModuleKey: 'commerce.assortment',
  parameters: [{ source: 'tenantId', type: 'uuid' }],
  resultSchema: Schema.Struct({
    applicability_binding_id: Schema.String,
    binding_kind: Schema.String,
    channel_resource_id: Schema.String,
    customer_group_resource_id: Schema.OptionFromNullOr(Schema.String),
    ends_at: Schema.OptionFromNullOr(Schema.Date),
    legal_entity_id: Schema.String,
    market_resource_id: Schema.OptionFromNullOr(Schema.String),
    revision_number: Schema.Int,
    stable_code: Schema.String,
    storefront_resource_id: Schema.OptionFromNullOr(Schema.String),
    subject_kind: Schema.OptionFromNullOr(Schema.String),
    subject_resource_id: Schema.OptionFromNullOr(Schema.String),
  }),
  routineKey: 'staff-search.company-bindings',
  schema: 'assortment',
});

const companyBoundaries = defineScopedRoutine({
  name: 'staff_search_closed_boundaries',
  ownerModuleKey: 'commerce.assortment',
  parameters: [{ source: 'tenantId', type: 'uuid' }],
  resultSchema: Schema.Struct({
    channel_resource_id: Schema.String,
    closed_boundary_id: Schema.String,
    ends_at: Schema.OptionFromNullOr(Schema.Date),
    legal_entity_id: Schema.String,
    market_resource_id: Schema.OptionFromNullOr(Schema.String),
    purpose: Schema.String,
    storefront_resource_id: Schema.OptionFromNullOr(Schema.String),
    subject_kind: Schema.String,
    subject_resource_id: Schema.String,
  }),
  routineKey: 'staff-search.company-boundaries',
  schema: 'assortment',
});

/** Every Rule of the session's Tenant with its retirement. */
const tenantRules = (transaction: AssortmentStaffSearchTransaction) =>
  Effect.all(
    [
      transaction
        .select({ stableCode: stableRules.stableCode, stableRuleId: stableRules.stableRuleId })
        .from(stableRules)
        .where(eq(stableRules.tenantId, transaction.scope.tenantId)),
      transaction
        .select({ effectiveAt: ruleRetirementFacts.effectiveAt, stableRuleId: ruleRetirementFacts.stableRuleId })
        .from(ruleRetirementFacts)
        .where(eq(ruleRetirementFacts.tenantId, transaction.scope.tenantId)),
    ],
    { concurrency: 1 },
  ).pipe(
    Effect.map(([rules, retirements]) => {
      const retiredAt = new Map(retirements.map(({ effectiveAt, stableRuleId }) => [stableRuleId, effectiveAt]));
      return rules.map((rule): StableRuleStaffFacts => ({ ...rule, retiredAt: retiredAt.get(rule.stableRuleId) }));
    }),
  );

/** Every Rule Revision of the session's Tenant with its Rule's code. */
const tenantRevisions = (transaction: AssortmentStaffSearchTransaction) =>
  transaction
    .select({
      effect: ruleRevisions.effect,
      purpose: ruleRevisions.purpose,
      revisionNumber: ruleRevisions.revisionNumber,
      ruleRevisionId: ruleRevisions.ruleRevisionId,
      selectorKind: ruleRevisions.selectorKind,
      stableCode: stableRules.stableCode,
    })
    .from(ruleRevisions)
    .innerJoin(
      stableRules,
      and(eq(stableRules.tenantId, ruleRevisions.tenantId), eq(stableRules.stableRuleId, ruleRevisions.stableRuleId)),
    )
    .where(eq(ruleRevisions.tenantId, transaction.scope.tenantId));

/** Every Binding of every company of the session's Tenant. */
const tenantBindings = (transaction: AssortmentStaffSearchTransaction) =>
  transaction.invoke(companyBindings, []).pipe(
    Effect.map((rows) =>
      rows.map((row): ApplicabilityBindingStaffFacts => ({
        applicabilityBindingId: row.applicability_binding_id,
        bindingKind: row.binding_kind,
        channelResourceId: row.channel_resource_id,
        customerGroupResourceId: Option.getOrNull(row.customer_group_resource_id),
        endsAt: Option.getOrUndefined(row.ends_at),
        legalEntityId: row.legal_entity_id,
        marketResourceId: Option.getOrNull(row.market_resource_id),
        revisionNumber: row.revision_number,
        stableCode: row.stable_code,
        storefrontResourceId: Option.getOrNull(row.storefront_resource_id),
        subjectKind: Option.getOrNull(row.subject_kind),
        subjectResourceId: Option.getOrNull(row.subject_resource_id),
      })),
    ),
  );

/** Every Boundary of every company of the session's Tenant. */
const tenantBoundaries = (transaction: AssortmentStaffSearchTransaction) =>
  transaction.invoke(companyBoundaries, []).pipe(
    Effect.map((rows) =>
      rows.map((row): ClosedAssortmentBoundaryStaffFacts => ({
        channelResourceId: row.channel_resource_id,
        closedBoundaryId: row.closed_boundary_id,
        endsAt: Option.getOrUndefined(row.ends_at),
        legalEntityId: row.legal_entity_id,
        marketResourceId: Option.getOrNull(row.market_resource_id),
        purpose: row.purpose,
        storefrontResourceId: Option.getOrNull(row.storefront_resource_id),
        subjectKind: row.subject_kind,
        subjectResourceId: row.subject_resource_id,
      })),
    ),
  );

/** One unit rebuilt: a new epoch, every record backfilled into it, then served in place of the old one. */
const rebuildUnit = Effect.fn('AssortmentStaffIndex.rebuildUnit')(function* rebuildUnit<Facts, ReadFailure>(
  records: Effect.Effect<readonly Facts[], ReadFailure>,
  unit: {
    readonly backfill: (
      facts: Facts,
      rebuildEpoch: string,
    ) => Effect.Effect<unknown, { readonly _tag: string }, CoreSearchStaffWriter>;
    readonly begin: Effect.Effect<CoreSearchStaffEpochState, { readonly _tag: string }, CoreSearchStaffWriter>;
    readonly flip: (
      expectedEpoch: string,
      nextEpoch: string,
    ) => Effect.Effect<unknown, { readonly _tag: string }, CoreSearchStaffWriter>;
  },
) {
  const opened = yield* unit.begin;
  const building = opened.buildingEpoch;
  if (building === undefined) {
    return yield* unavailable('no building epoch');
  }
  const facts = yield* records;
  yield* Effect.forEach(facts, (fact) => unit.backfill(fact, building), { concurrency: 1, discard: true });
  yield* unit.flip(opened.servingEpoch, building);
  return facts.length;
});

/**
 * Rebuilds every Assortment unit of the session's Tenant from the stored records, in the transaction of the Tenant-wide
 * rebuild Action: each unit opens a new epoch, receives every record and serves it in place of the previous epoch, so
 * records written before the units were provisioned are found too. Answers how many records it indexed.
 */
export const rebuildAssortmentStaffSearch = Effect.fn('AssortmentStaffIndex.rebuild')(
  function* rebuildAssortmentStaffSearch(transaction: AssortmentStaffSearchTransaction, scope: OperationalScope) {
    const counts = yield* Effect.all(
      [
        rebuildUnit(tenantRules(transaction), {
          backfill: (facts, epoch) => backfillStableRuleStaffIndexEntry(stableRuleStaffIndexEntry(facts), epoch, scope),
          begin: beginStableRuleStaffIndexRebuild(scope),
          flip: (expected, next) => flipStableRuleStaffIndexRebuild(expected, next, scope),
        }),
        rebuildUnit(tenantRevisions(transaction), {
          backfill: (facts, epoch) =>
            backfillRuleRevisionStaffIndexEntry(ruleRevisionStaffIndexEntry(facts), epoch, scope),
          begin: beginRuleRevisionStaffIndexRebuild(scope),
          flip: (expected, next) => flipRuleRevisionStaffIndexRebuild(expected, next, scope),
        }),
        rebuildUnit(tenantBindings(transaction), {
          backfill: (facts, epoch) =>
            backfillApplicabilityBindingStaffIndexEntry(applicabilityBindingStaffIndexEntry(facts), epoch, scope),
          begin: beginApplicabilityBindingStaffIndexRebuild(scope),
          flip: (expected, next) => flipApplicabilityBindingStaffIndexRebuild(expected, next, scope),
        }),
        rebuildUnit(tenantBoundaries(transaction), {
          backfill: (facts, epoch) =>
            backfillClosedAssortmentBoundaryStaffIndexEntry(
              closedAssortmentBoundaryStaffIndexEntry(facts),
              epoch,
              scope,
            ),
          begin: beginClosedAssortmentBoundaryStaffIndexRebuild(scope),
          flip: (expected, next) => flipClosedAssortmentBoundaryStaffIndexRebuild(expected, next, scope),
        }),
      ],
      { concurrency: 1 },
    ).pipe(
      (rebuild) => withStaffWriterOf(writerTransaction(transaction), rebuild),
      Effect.tapError((failure) =>
        Effect.logWarning('The Assortment staff search rebuild failed').pipe(
          Effect.annotateLogs({ staffSearchFailure: failure._tag }),
        ),
      ),
      Effect.mapError(unavailable),
    );
    return counts.reduce((sum, count) => sum + count, 0);
  },
);
