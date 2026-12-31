import { readScopedAdmittedWorkload } from '@app/core-runtime/access/enforcement';
import { computeCanonicalValueHash } from '@app/core-runtime/actions/canonical-value-hash';
import type { OperationalScope, ScopedTransactionExecutor, TrustedPrincipalContext } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import { SourceProcessingEligibilityResponseSchema } from '@app/privacy-contracts/source-processing-eligibility';
import { readVerifiedGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import {
  checkPartyClientSourcePrivacy,
  checkPartyClientSourcePrivacySet,
} from './party-client-source-privacy.service.ts';
import type { PartyBulkSourceCommand } from './party-client-source-privacy.service.ts';
import { and, eq, isNotNull, ne, or, sql } from 'drizzle-orm';
import { Config, Context, DateTime, Effect, Option, Predicate, Schema } from 'effect';

import {
  PartyClientSourceIdentitySchema,
  PartySubjectEvidenceListSchema,
  PartyEvidenceInsufficient,
  PartyPersistenceUnavailable,
} from '../../shared/domain/identity-contracts.ts';
import type {
  PartyClientSourceAssertion,
  PartyPersistenceUnavailableError,
  PartySubjectEvidence,
} from '../../shared/domain/identity-contracts.ts';
import { decisionSourceRecordId, partyMatchDecisions } from '../db/schema.ts';
import type { PartyTransaction } from '../db/types.ts';

const binding = Schema.Struct({
  ...PartyClientSourceIdentitySchema.fields,
  authMethod: Schema.Literals(['api_key', 'system']),
  principalId: Schema.String.check(Schema.isUUID()),
  tenantId: Schema.String.check(Schema.isUUID()),
});
const configuredSources = Config.schema(
  Schema.fromJsonString(Schema.Array(binding).check(Schema.isMaxLength(1024))),
  'ONTOS_PARTY_CLIENT_SOURCE_BINDINGS',
).pipe(Config.withDefault([]));

export interface PartyClientSourceScope {
  readonly authMethod: TrustedPrincipalContext['authMethod'];
  readonly principalId: string;
  readonly tenantId: string;
  readonly legalEntityId?: string;
}

export type PartyClientSourceReference = Pick<PartyClientSourceAssertion, 'source' | 'recordId' | 'occurrenceId'>;
const [, allowedSourceProcessingSchema] = SourceProcessingEligibilityResponseSchema.members;
const [, sourceSyncProcessingEvidenceSchema] = allowedSourceProcessingSchema.fields.evidence.members;
type SourceSyncProcessingEvidence = typeof sourceSyncProcessingEvidenceSchema.Type;
const sourceSyncProcessingAllowedSchema = Schema.TaggedStruct('SOURCE_SYNC_PROCESSING_ALLOWED', {
  evidence: sourceSyncProcessingEvidenceSchema,
});
export type PartyClientSourcePrivacyDecision =
  | 'ALLOWED'
  | 'DENIED'
  | 'ORGANIZATION_BUSINESS_ALLOWED'
  | typeof sourceSyncProcessingAllowedSchema.Type;
export type PartySourceProjectionAuthority =
  | { readonly kind: 'ordinary' }
  | { readonly kind: 'organization_business' }
  | { readonly kind: 'source_sync'; readonly evidence: SourceSyncProcessingEvidence };

export const permitsQualifiedOrganizationSource = (authority: PartySourceProjectionAuthority | undefined): boolean =>
  authority?.kind === 'organization_business' || authority?.kind === 'source_sync';

export type PartySourceCreateTarget =
  | { readonly kind: 'PARTY'; readonly partyId: string }
  | { readonly kind: 'DUPLICATE_CANDIDATE'; readonly caseId: string };

export type SourceIntent =
  | { readonly operation: 'CREATE' | 'MATCH'; readonly target?: PartySourceCreateTarget }
  | { readonly operation: 'RECOVER_CREATE'; readonly target: PartySourceCreateTarget }
  | {
      readonly operation:
        | 'UPDATE'
        | 'CORRECTION'
        | 'ONBOARD_COUNTERPARTY_CUSTOMER'
        | 'ADD_CONTACT_POINT'
        | 'UPDATE_CONTACT_POINT'
        | 'END_CONTACT_POINT';
      readonly partyId: string;
    }
  | {
      readonly operation:
        | 'REVIEW'
        | 'EVIDENCE_READ'
        | 'MATCH_PREVIEW'
        | 'PROFILE_EXPORT'
        | 'ORGANIZATION_BUSINESS_NAME_EXPORT';
      readonly target?: PartySourceCreateTarget;
    };

/** Test/host seam for the governed current Privacy check; production uses the public Privacy capability. */
export class PartyClientSourcePrivacy extends Context.Service<
  PartyClientSourcePrivacy,
  {
    readonly checkImport: (input: {
      readonly assertion: PartyClientSourceReference;
      readonly scope: PartyClientSourceScope;
      readonly intent: SourceIntent;
    }) => Effect.Effect<PartyClientSourcePrivacyDecision, PartyPersistenceUnavailableError>;
  }
>()('@app/party-registry/services/party-client-source-evidence.service/PartyClientSourcePrivacy') {}

export const clientSourceAssertion = (evidence: readonly PartySubjectEvidence[] | undefined) =>
  evidence?.find((item): item is PartyClientSourceAssertion => item.kind === 'CLIENT_SOURCE_ASSERTION');

const evidenceDenied = (reason: string) =>
  new PartyEvidenceInsufficient({ code: 'party_evidence_insufficient', reason });
const unavailable = (cause?: unknown) =>
  Object.assign(
    new PartyPersistenceUnavailable({
      code: 'party_persistence_unavailable',
      reason: 'Party client-source authority or correlation is unavailable',
    }),
    { cause },
  );

/** Source enrollment is a native fact check, not a Privacy allowance or a business permission. */
export const requirePartyClientSourceEnrollment = Effect.fn('PartyClientSourceEvidence.requireEnrollment')(
  function* requireEnrollment(
    assertion: Pick<PartyClientSourceReference, 'source'>,
    scope: PartyClientSourceScope,
    reviewing = false,
  ) {
    const { issuer, namespace, recordType, routeRef } = assertion.source;
    const bindings = yield* configuredSources.pipe(Effect.mapError(unavailable));
    const match = bindings.some(
      (grant) =>
        ((reviewing && (scope.authMethod === 'session' || scope.authMethod === 'support_impersonation')) ||
          (grant.authMethod === scope.authMethod && grant.principalId === scope.principalId)) &&
        grant.tenantId === scope.tenantId &&
        grant.issuer === issuer &&
        grant.namespace === namespace &&
        grant.recordType === recordType &&
        grant.routeRef === routeRef,
    );
    if (!match) {
      return yield* evidenceDenied('client_source_not_authorized');
    }
  },
);

/** The intents a reviewing session may ask about a source reference it did not enroll itself. */
const reviewingIntent = (intent: SourceIntent): boolean =>
  intent.operation === 'REVIEW' ||
  intent.operation === 'EVIDENCE_READ' ||
  intent.operation === 'PROFILE_EXPORT' ||
  intent.operation === 'ORGANIZATION_BUSINESS_NAME_EXPORT';

interface PartySourceQuestion {
  readonly assertion: PartyClientSourceReference;
  readonly intent: SourceIntent;
}
const sourceQuestionKey = ({ assertion, intent }: PartySourceQuestion): string =>
  computeCanonicalValueHash({
    intent,
    occurrenceId: assertion.occurrenceId,
    recordId: assertion.recordId,
    source: assertion.source,
  });
/** The decisions Privacy gave one bulk item before the transaction opened, by the exact question they answer. */
export type PreparedPartySourceDecisions = ReadonlyMap<string, PartyClientSourcePrivacyDecision>;
const PreparedSourceDecisions = Context.Reference<PreparedPartySourceDecisions>(
  '@app/party-registry/PreparedSourceDecisions',
  { defaultValue: () => new Map() },
);
export const withPreparedPartySourceDecisions =
  (decisions: PreparedPartySourceDecisions) =>
  <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
    effect.pipe(Effect.updateService(PreparedSourceDecisions, () => decisions));

export const authorizePartyClientSourceReferenceWithProjection = Effect.fn(
  'PartyClientSourceEvidence.authorizeReferenceWithProjection',
)(function* authorizeReference(
  assertion: PartyClientSourceReference,
  scope: PartyClientSourceScope,
  intent: SourceIntent,
) {
  yield* requirePartyClientSourceEnrollment(assertion, scope, reviewingIntent(intent));
  const prepared = (yield* PreparedSourceDecisions).get(sourceQuestionKey({ assertion, intent }));
  const privacy = yield* Effect.serviceOption(PartyClientSourcePrivacy);
  const outcome =
    prepared ??
    (yield* Option.isSome(privacy)
      ? privacy.value.checkImport({ assertion, scope, intent })
      : checkPartyClientSourcePrivacy({ assertion, scope, intent }));
  if (Predicate.isTagged(outcome, 'SOURCE_SYNC_PROCESSING_ALLOWED')) {
    return { kind: 'source_sync', evidence: outcome.evidence } satisfies PartySourceProjectionAuthority;
  }
  if (outcome === 'ORGANIZATION_BUSINESS_ALLOWED') {
    return { kind: 'organization_business' } satisfies PartySourceProjectionAuthority;
  }
  if (outcome === 'ALLOWED') {
    return { kind: 'ordinary' } satisfies PartySourceProjectionAuthority;
  }
  return yield* evidenceDenied('client_source_privacy_denied');
});
export const authorizePartyClientSourceReference = (
  assertion: PartyClientSourceReference,
  scope: PartyClientSourceScope,
  intent: SourceIntent,
) => authorizePartyClientSourceReferenceWithProjection(assertion, scope, intent).pipe(Effect.asVoid);

/**
 * The same source enrollment and current Privacy authorization for several references of one scope, with one Privacy
 * set decision instead of one call each. Any refused reference refuses them all, as its single check would.
 */
export const authorizePartyClientSourceReferences = Effect.fn('PartyClientSourceEvidence.authorizeReferences')(
  function* authorizeReferences(
    items: readonly { readonly assertion: PartyClientSourceReference; readonly intent: SourceIntent }[],
    scope: PartyClientSourceScope,
  ) {
    yield* Effect.forEach(
      items,
      ({ assertion, intent }) => requirePartyClientSourceEnrollment(assertion, scope, reviewingIntent(intent)),
      { concurrency: 1, discard: true },
    );
    const privacy = yield* Effect.serviceOption(PartyClientSourcePrivacy);
    const outcomes = Option.isSome(privacy)
      ? yield* Effect.forEach(
          items,
          ({ assertion, intent }) => privacy.value.checkImport({ assertion, scope, intent }),
          {
            concurrency: 1,
          },
        )
      : yield* checkPartyClientSourcePrivacySet(scope, items);
    if (outcomes.length !== items.length || outcomes.some((outcome) => outcome === 'DENIED')) {
      return yield* evidenceDenied('client_source_privacy_denied');
    }
  },
);

/** What one bulk item will ask Privacy for certain: its command and the questions the single Action asks up front. */
export interface PartyBulkSourceQuestions {
  readonly command: PartyBulkSourceCommand;
  readonly questions: readonly PartySourceQuestion[];
}
/**
 * Asks Privacy every foreseeable question of a bulk call at once, before its transaction and its tenant lock, and keeps
 * the answers per item. A source that is not enrolled is not asked about: its item is refused by the enrollment check
 * every question still passes in the transaction. A question that only the owner's rows raise, such as the Party a
 * record already has, is asked by the item itself, as the single Action asks it.
 */
export const preparePartySourceDecisions = Effect.fn('PartyClientSourceEvidence.prepareDecisions')(
  function* prepareDecisions(scope: PartyClientSourceScope, items: readonly PartyBulkSourceQuestions[]) {
    const enrolled = yield* Effect.forEach(
      items.flatMap(({ command, questions }) => questions.map((question) => ({ ...question, command }))),
      (question) =>
        requirePartyClientSourceEnrollment(question.assertion, scope, reviewingIntent(question.intent)).pipe(
          Effect.as([question]),
          Effect.catchTag('PartyEvidenceInsufficient', () => Effect.succeed([])),
        ),
      { concurrency: 1 },
    );
    const asked = enrolled.flat();
    const privacy = yield* Effect.serviceOption(PartyClientSourcePrivacy);
    const outcomes = Option.isSome(privacy)
      ? yield* Effect.forEach(
          asked,
          ({ assertion, intent }) => privacy.value.checkImport({ assertion, scope, intent }),
          { concurrency: 1 },
        )
      : yield* checkPartyClientSourcePrivacySet(scope, asked);
    const prepared = new Map<string, Map<string, PartyClientSourcePrivacyDecision>>();
    for (const [index, { assertion, command, intent }] of asked.entries()) {
      const outcome = outcomes[index];
      if (outcome === undefined) {
        return yield* unavailable();
      }
      const decisions = prepared.get(command.itemKey) ?? new Map<string, PartyClientSourcePrivacyDecision>();
      decisions.set(sourceQuestionKey({ assertion, intent }), outcome);
      prepared.set(command.itemKey, decisions);
    }
    const answered: ReadonlyMap<string, PreparedPartySourceDecisions> = prepared;
    return answered;
  },
);

/** Core binds the actual chosen machine branch to this exact transaction and scope. */
export const requireAdmittedPartySourceReference = Effect.fn('PartyClientSourceEvidence.requireAdmittedReference')(
  function* requireAdmittedReference(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
    reference: PartyClientSourceReference | undefined,
  ) {
    if (reference !== undefined) {
      return;
    }
    const admitted = yield* readScopedAdmittedWorkload(transaction, scope, 'party.registry.source-write').pipe(
      Effect.mapError(unavailable),
    );
    if (admitted) {
      return yield* evidenceDenied('client_source_assertion_required');
    }
  },
);

/** The source workload never reaches the ordinary actor/manual write branch. */
export const requirePartySourceReferenceForWorkload = (
  reference: PartyClientSourceReference | undefined,
  scope: PartyClientSourceScope,
) =>
  readVerifiedGatewayWorkload(scope)?.workloadKey === 'party.registry.source-write' && reference === undefined
    ? Effect.fail(evidenceDenied('client_source_assertion_required'))
    : Effect.void;

export const authorizePartyEvidenceWithProjection = Effect.fn('PartyClientSourceEvidence.authorizeWithProjection')(
  function* authorize(
    evidence: readonly PartySubjectEvidence[] | undefined,
    scope: PartyClientSourceScope,
    intent: SourceIntent,
  ) {
    if (
      evidence?.some((item) => item.kind === 'MANUAL_DECLARATION') === true &&
      scope.authMethod !== 'session' &&
      scope.authMethod !== 'support_impersonation'
    ) {
      return yield* evidenceDenied('manual_declaration_requires_authenticated_actor');
    }
    const assertion = clientSourceAssertion(evidence);
    yield* requirePartySourceReferenceForWorkload(assertion, scope);
    if (assertion === undefined) {
      return;
    }
    if (evidence?.length !== 1) {
      return yield* evidenceDenied('one_client_source_assertion_required');
    }
    const now = yield* trustedNow.pipe(Effect.mapError(unavailable));
    if (DateTime.Order(assertion.sourceObservedAt, now) > 0) {
      return yield* evidenceDenied('client_source_observation_is_future');
    }
    return yield* authorizePartyClientSourceReferenceWithProjection(assertion, scope, intent);
  },
);
export const authorizePartyEvidence = (
  evidence: readonly PartySubjectEvidence[] | undefined,
  scope: PartyClientSourceScope,
  intent: SourceIntent,
) => authorizePartyEvidenceWithProjection(evidence, scope, intent).pipe(Effect.asVoid);

/** A historical source snapshot is decoded and reauthorized for the current protected operation. */
export const requireSupportedPartyEvidenceOperation = (
  evidence: readonly { readonly kind: string }[] | undefined,
  operation: 'UPDATE' | 'CORRECTION' | 'REVIEW' | 'MATCH_PREVIEW' | 'EVIDENCE_READ',
  scope?: PartyClientSourceScope,
  target?: PartySourceCreateTarget,
) => {
  if (evidence?.some((item) => item.kind === 'CLIENT_SOURCE_ASSERTION') !== true) {
    return Effect.void;
  }
  if (scope === undefined || operation === 'UPDATE' || operation === 'CORRECTION') {
    return Effect.fail(unavailable());
  }
  const decoded = Schema.is(Schema.toType(PartySubjectEvidenceListSchema))(evidence)
    ? Effect.succeed(evidence)
    : Schema.decodeUnknownEffect(PartySubjectEvidenceListSchema)(evidence).pipe(Effect.mapError(unavailable));
  return decoded.pipe(
    Effect.flatMap((currentEvidence) =>
      authorizePartyEvidence(currentEvidence, scope, target === undefined ? { operation } : { operation, target }),
    ),
    Effect.mapError(unavailable),
  );
};

/** The stored record id finds the few decisions of one source record; the evidence document proves the rest. */
export const sourceDecisionEvidence = (assertion: PartyClientSourceReference, exactOccurrence: boolean) => {
  const { issuer, namespace, recordType, routeRef } = assertion.source;
  const source = sql`jsonb_build_object('issuer', ${issuer}::text, 'namespace', ${namespace}::text, 'recordType', ${recordType}::text, 'routeRef', ${routeRef}::text)`;
  const occurrence = exactOccurrence
    ? sql` || jsonb_build_object('occurrenceId', ${assertion.occurrenceId}::text)`
    : sql``;
  return sql`(${decisionSourceRecordId(partyMatchDecisions)} = ${assertion.recordId}::text and ${partyMatchDecisions.evidenceEvaluation}->'evidence' @> jsonb_build_array(jsonb_build_object('kind', 'CLIENT_SOURCE_ASSERTION', 'source', ${source}, 'recordId', ${assertion.recordId}::text)${occurrence}))`;
};

/** Bounded target metadata for governed organization processing; stored source evidence is only a SQL predicate. */
export const findPartySourceTargetMetadata = Effect.fn('PartyClientSourceEvidence.findTargetMetadata')(
  function* findTargetMetadata(
    transaction: Pick<PartyTransaction, 'select'>,
    tenantId: string,
    assertion: PartyClientSourceAssertion,
    exactOccurrence: boolean,
    operation: 'CREATE' | 'MATCH' = 'CREATE',
  ) {
    const identity = and(
      eq(partyMatchDecisions.tenantId, tenantId),
      exactOccurrence
        ? eq(partyMatchDecisions.operation, operation)
        : or(isNotNull(partyMatchDecisions.committedCreateOutcome), eq(partyMatchDecisions.operation, 'REVIEW_MATCH')),
      sourceDecisionEvidence(assertion, exactOccurrence),
    );
    const [decision, additional] = yield* transaction
      .select({
        partyId: partyMatchDecisions.partyId,
        matchDecisionId: partyMatchDecisions.matchDecisionId,
        actionInvocationId: partyMatchDecisions.actionInvocationId,
        matchRuleVersion: partyMatchDecisions.matchRuleVersion,
        operation: partyMatchDecisions.operation,
        outcome: partyMatchDecisions.outcome,
        committedCreateOutcome: partyMatchDecisions.committedCreateOutcome,
        candidateCaseId: partyMatchDecisions.candidateCaseId,
        candidateFingerprint: partyMatchDecisions.candidateFingerprint,
        suppliedFactsDiffer: sql<string | null>`${partyMatchDecisions.evidenceEvaluation}->>'suppliedFactsDiffer'`,
        sourceInputFingerprint: sql<
          string | null
        >`${partyMatchDecisions.evidenceEvaluation}->>'sourceInputFingerprint'`,
      })
      .from(partyMatchDecisions)
      .where(
        and(
          identity,
          exactOccurrence ? eq(partyMatchDecisions.operation, operation) : isNotNull(partyMatchDecisions.partyId),
        ),
      )
      .orderBy(partyMatchDecisions.decidedAt, partyMatchDecisions.matchDecisionId)
      .limit(exactOccurrence ? 2 : 1)
      .pipe(Effect.mapError(unavailable));
    if (additional !== undefined) {
      return yield* evidenceDenied('client_source_receipt_ambiguous');
    }
    if (!exactOccurrence && decision !== undefined && decision.partyId !== null) {
      const [conflicting] = yield* transaction
        .select({ matchDecisionId: partyMatchDecisions.matchDecisionId })
        .from(partyMatchDecisions)
        .where(and(identity, ne(partyMatchDecisions.partyId, decision.partyId)))
        .limit(1)
        .pipe(Effect.mapError(unavailable));
      if (conflicting !== undefined) {
        return yield* evidenceDenied('client_source_party_target_ambiguous');
      }
    }
    return decision;
  },
);

/** These are the existing Party decisions, so no secondary Party identity registry is needed.
 * The caller holds the tenant identity-write lock when establishing a new correlation. */
export const findPartySourceDecision = Effect.fn('PartyClientSourceEvidence.findDecision')(function* findDecision(
  transaction: Pick<PartyTransaction, 'select'>,
  tenantId: string,
  assertion: PartyClientSourceReference,
  exactOccurrence: boolean,
) {
  const identity = and(
    eq(partyMatchDecisions.tenantId, tenantId),
    or(isNotNull(partyMatchDecisions.committedCreateOutcome), eq(partyMatchDecisions.operation, 'REVIEW_MATCH')),
    sourceDecisionEvidence(assertion, exactOccurrence),
  );
  const [decision, additional] = yield* transaction
    .select()
    .from(partyMatchDecisions)
    .where(
      and(
        identity,
        exactOccurrence ? eq(partyMatchDecisions.operation, 'CREATE') : isNotNull(partyMatchDecisions.partyId),
      ),
    )
    .orderBy(partyMatchDecisions.decidedAt, partyMatchDecisions.matchDecisionId)
    .limit(exactOccurrence ? 2 : 1)
    .pipe(Effect.mapError(unavailable));
  if (additional !== undefined) {
    return yield* evidenceDenied('client_source_receipt_ambiguous');
  }
  if (!exactOccurrence && decision?.partyId !== undefined && decision.partyId !== null) {
    const [conflicting] = yield* transaction
      .select({ matchDecisionId: partyMatchDecisions.matchDecisionId })
      .from(partyMatchDecisions)
      .where(and(identity, ne(partyMatchDecisions.partyId, decision.partyId)))
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    if (conflicting !== undefined) {
      return yield* evidenceDenied('client_source_party_target_ambiguous');
    }
  }
  return decision;
});

/** Source Match decisions remain owner decisions, never a second Party correlation registry. */
export const findPartySourceMatchDecision = Effect.fn('PartyClientSourceEvidence.findMatchDecision')(
  function* findSourceMatch(
    transaction: Pick<PartyTransaction, 'select'>,
    tenantId: string,
    assertion: PartyClientSourceAssertion,
  ) {
    const rows = yield* transaction
      .select()
      .from(partyMatchDecisions)
      .where(
        and(
          eq(partyMatchDecisions.tenantId, tenantId),
          eq(partyMatchDecisions.operation, 'MATCH'),
          sourceDecisionEvidence(assertion, true),
        ),
      )
      .orderBy(partyMatchDecisions.decidedAt, partyMatchDecisions.matchDecisionId)
      .limit(2)
      .pipe(Effect.mapError(unavailable));
    const [row, additional] = rows;
    if (additional !== undefined) {
      return yield* evidenceDenied('client_source_receipt_ambiguous');
    }
    return row;
  },
);
