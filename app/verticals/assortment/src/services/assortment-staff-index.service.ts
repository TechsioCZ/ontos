import { defineScopedRoutine } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriterTransaction } from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuild, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { CoreSearchStaffWritersLive } from '@app/core-runtime/search/structured/persistence-write';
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
  applicabilityBindingStaffIndexUnit,
  upsertApplicabilityBindingStaffIndexEntry,
} from '../search/applicability-binding.staff-index.ts';
import type { ApplicabilityBindingStaffIndexEntry } from '../search/applicability-binding.staff-index.ts';
import {
  backfillClosedAssortmentBoundaryStaffIndexEntry,
  closedAssortmentBoundaryStaffIndexUnit,
  upsertClosedAssortmentBoundaryStaffIndexEntry,
} from '../search/closed-assortment-boundary.staff-index.ts';
import type { ClosedAssortmentBoundaryStaffIndexEntry } from '../search/closed-assortment-boundary.staff-index.ts';
import {
  backfillRuleRevisionStaffIndexEntry,
  ruleRevisionStaffIndexUnit,
  upsertRuleRevisionStaffIndexEntry,
} from '../search/rule-revision.staff-index.ts';
import type { RuleRevisionStaffIndexEntry } from '../search/rule-revision.staff-index.ts';
import {
  backfillStableRuleStaffIndexEntry,
  stableRuleStaffIndexUnit,
  upsertStableRuleStaffIndexEntry,
} from '../search/stable-rule.staff-index.ts';
import type { StableRuleStaffIndexEntry } from '../search/stable-rule.staff-index.ts';
import { assortmentStaffSearchDeployment } from '../staff-search.registrations.ts';

/** The narrow part of an owner transaction a staff write needs: its routine invoker and its scope. */
const writerTransaction = ({ invoke, scope }: CoreSearchStaffWriterTransaction): CoreSearchStaffWriterTransaction => ({
  invoke,
  scope,
});

/*
 * The Assortment units of the OntOS Search staff corpus, each decided under its staff detail read
 * (`commerce.assortment.<record>.read`). A Rule is titled by its stable code and a Rule Revision by its Rule's code and
 * number with its purpose, effect and selector; both are Tenant records found in every company
 * (`unrecorded-legal-entity`); a retired Rule stays findable with its retirement as its status. A Binding is titled
 * by the Rule Revision it binds with its audience and commercial scope, a Boundary by its subject with its purpose and
 * commercial scope; each belongs to its company and is found through the owner's visibility function, scheduled,
 * current or ended alike: a record's dates are shown by its detail read, never a visibility rule. Every Action that
 * writes a record writes its entry in the same transaction; the entry is rebuilt from the stored record.
 */

const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });
const words = (...values: readonly (string | null | undefined)[]): string =>
  values.filter((value): value is string => value !== null && value !== undefined && value !== '').join(' ');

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

/** The staff entry of one Rule; a retired Rule stays findable, its retirement shown as its status. */
export const stableRuleStaffIndexEntry = (facts: StableRuleStaffFacts): StableRuleStaffIndexEntry => ({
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

/** The staff entry of one Applicability Binding, scheduled, current or ended alike. */
export const applicabilityBindingStaffIndexEntry = (
  facts: ApplicabilityBindingStaffFacts,
): ApplicabilityBindingStaffIndexEntry => {
  const title = `${facts.stableCode} #${String(facts.revisionNumber)}`;
  return {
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

/** The staff entry of one Closed Assortment Boundary, scheduled, current or ended alike. */
export const closedAssortmentBoundaryStaffIndexEntry = (
  facts: ClosedAssortmentBoundaryStaffFacts,
): ClosedAssortmentBoundaryStaffIndexEntry => {
  const title = `${facts.subjectKind} ${facts.subjectResourceId}`;
  return {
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

/* The first build ------------------------------------------------------------------------------- */

/** Records backfilled per short Tenant transaction of a first build; the build routines answer at most 1000. */
const ASSORTMENT_STAFF_BUILD_PAGE_SIZE = 200;

/**
 * What every paged build read shares: its owner, and its parameters — the session Tenant, the last record id of the
 * previous page and the page size.
 */
const BUILD_ROUTINE = {
  ownerModuleKey: 'commerce.assortment',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
    { source: 'input', type: 'integer' },
  ],
  schema: 'assortment',
} as const;

const buildRules = defineScopedRoutine({
  name: 'staff_search_stable_rules',
  ...BUILD_ROUTINE,
  resultSchema: Schema.Struct({
    retired_at: Schema.OptionFromNullOr(Schema.Date),
    stable_code: Schema.String,
    stable_rule_id: Schema.String,
  }),
  routineKey: 'staff-search.build-rules',
});

const buildRevisions = defineScopedRoutine({
  name: 'staff_search_rule_revisions',
  ...BUILD_ROUTINE,
  resultSchema: Schema.Struct({
    effect: Schema.String,
    purpose: Schema.String,
    revision_number: Schema.Int,
    rule_revision_id: Schema.String,
    selector_kind: Schema.String,
    stable_code: Schema.String,
  }),
  routineKey: 'staff-search.build-revisions',
});

const buildBindings = defineScopedRoutine({
  name: 'staff_search_applicability_bindings',
  ...BUILD_ROUTINE,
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
  routineKey: 'staff-search.build-bindings',
});

const buildBoundaries = defineScopedRoutine({
  name: 'staff_search_closed_boundaries',
  ...BUILD_ROUTINE,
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
  routineKey: 'staff-search.build-boundaries',
});

const paging = { pageSize: ASSORTMENT_STAFF_BUILD_PAGE_SIZE } as const;

/**
 * The first build of each Assortment unit (`staffOwnerFirstBuild`): every record of the Tenant, retired, scheduled,
 * current or ended alike, read page by page through the build routines in short Tenant-wide transactions and written
 * into the unit's first epoch, which then serves. Only the Assortment worker identity executes the routines; the
 * migrator's release step runs these with it for every Tenant whose Assortment units were left unbuilt.
 */
const firstBuildRules = (tenantId: string) =>
  staffOwnerFirstBuild(
    {
      ...paging,
      backfill: (row: (typeof buildRules.resultSchema)['Type'], rebuildEpoch, scope) =>
        backfillStableRuleStaffIndexEntry(
          stableRuleStaffIndexEntry({
            retiredAt: Option.getOrUndefined(row.retired_at),
            stableCode: row.stable_code,
            stableRuleId: row.stable_rule_id,
          }),
          rebuildEpoch,
          scope,
        ),
      principalId: '7c000000-0000-4000-8000-00000000c00b',
      readPage: (transaction, after, limit) => transaction.invoke(buildRules, [after ?? null, limit]),
      resourceId: (row) => row.stable_rule_id,
      unit: stableRuleStaffIndexUnit,
    },
    tenantId,
  );

const firstBuildRevisions = (tenantId: string) =>
  staffOwnerFirstBuild(
    {
      ...paging,
      backfill: (row: (typeof buildRevisions.resultSchema)['Type'], rebuildEpoch, scope) =>
        backfillRuleRevisionStaffIndexEntry(
          ruleRevisionStaffIndexEntry({
            effect: row.effect,
            purpose: row.purpose,
            revisionNumber: row.revision_number,
            ruleRevisionId: row.rule_revision_id,
            selectorKind: row.selector_kind,
            stableCode: row.stable_code,
          }),
          rebuildEpoch,
          scope,
        ),
      principalId: '7c000000-0000-4000-8000-00000000c00c',
      readPage: (transaction, after, limit) => transaction.invoke(buildRevisions, [after ?? null, limit]),
      resourceId: (row) => row.rule_revision_id,
      unit: ruleRevisionStaffIndexUnit,
    },
    tenantId,
  );

const firstBuildBindings = (tenantId: string) =>
  staffOwnerFirstBuild(
    {
      ...paging,
      backfill: (row: (typeof buildBindings.resultSchema)['Type'], rebuildEpoch, scope) =>
        backfillApplicabilityBindingStaffIndexEntry(
          applicabilityBindingStaffIndexEntry({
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
          }),
          rebuildEpoch,
          scope,
        ),
      principalId: '7c000000-0000-4000-8000-00000000c00d',
      readPage: (transaction, after, limit) => transaction.invoke(buildBindings, [after ?? null, limit]),
      resourceId: (row) => row.applicability_binding_id,
      unit: applicabilityBindingStaffIndexUnit,
    },
    tenantId,
  );

const firstBuildBoundaries = (tenantId: string) =>
  staffOwnerFirstBuild(
    {
      ...paging,
      backfill: (row: (typeof buildBoundaries.resultSchema)['Type'], rebuildEpoch, scope) =>
        backfillClosedAssortmentBoundaryStaffIndexEntry(
          closedAssortmentBoundaryStaffIndexEntry({
            channelResourceId: row.channel_resource_id,
            closedBoundaryId: row.closed_boundary_id,
            endsAt: Option.getOrUndefined(row.ends_at),
            legalEntityId: row.legal_entity_id,
            marketResourceId: Option.getOrNull(row.market_resource_id),
            purpose: row.purpose,
            storefrontResourceId: Option.getOrNull(row.storefront_resource_id),
            subjectKind: row.subject_kind,
            subjectResourceId: row.subject_resource_id,
          }),
          rebuildEpoch,
          scope,
        ),
      principalId: '7c000000-0000-4000-8000-00000000c00e',
      readPage: (transaction, after, limit) => transaction.invoke(buildBoundaries, [after ?? null, limit]),
      resourceId: (row) => row.closed_boundary_id,
      unit: closedAssortmentBoundaryStaffIndexUnit,
    },
    tenantId,
  );

/**
 * The first build of every Assortment unit of Tenant `tenantId` that never served, one unit after the other; a unit
 * that already serves is left alone, so running it again changes nothing. It runs on the Core database of the
 * Assortment worker identity with the staff writers bound to Assortment (`assortmentStaffFirstBuildWritersLive`).
 */
export const firstBuildAssortmentStaffSearch = Effect.fn('AssortmentStaffIndex.firstBuild')(
  function* firstBuildAssortmentStaffSearch(tenantId: string) {
    yield* firstBuildRules(tenantId);
    yield* firstBuildRevisions(tenantId);
    yield* firstBuildBindings(tenantId);
    return yield* firstBuildBoundaries(tenantId);
  },
);

/** The OntOS Search staff writers bound to Assortment, for the process that runs its first build. */
export const assortmentStaffFirstBuildWritersLive = CoreSearchStaffWritersLive({
  registrations: assortmentStaffSearchDeployment,
  writerModuleKey: stableRuleStaffIndexUnit.writerModuleKey,
});
