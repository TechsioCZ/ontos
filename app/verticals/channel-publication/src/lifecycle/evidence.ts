import { Match, Predicate, Schema } from 'effect';

import type { RetentionRulesAnswer } from '../ports/retention-rules.ts';

/*
 * The evidence decision of #1734 (DEV-06) as code: which stored facts exist, what each one is for, and what is known
 * about their retention. E1/Q1=B keeps metadata and digests of a revision and the bytes of the published revision and
 * one in-flight candidate only. No retention period, purge or archive is decided here: the rule of a category belongs to
 * the Controller and Retention Rule Authority (issues 586, 587 and 595), and Privacy states which one is approved.
 * Without an approved rule the evaluation is an unresolved obligation, never a date or a delete; with one it names the
 * rule, from when that rule version applies, and still deletes nothing. While a category that may refer to a person is
 * unresolved, the production composition builds no output (`RETENTION_GATE_CODE`). Every table of the schema belongs to a category; a unit test fails when one does not.
 */

const RecordCategorySchema = Schema.Literals([
  'ACKNOWLEDGEMENT',
  'ARTIFACT_BYTES',
  'ARTIFACT_DIGEST',
  'ATTEMPT',
  'CHANGE_INTAKE',
  'CONTEXT_EVIDENCE',
  'GATEWAY_REPLAY_LEDGER',
  'INTENT_AND_CONFIGURATION',
  'INVALIDATION',
  'ISSUANCE',
  'PUBLICATION_ITEM',
  'RECIPIENT_REGISTRATION',
  'REFRESH_SCHEDULE',
  'REVISION',
  'SOURCE_EVIDENCE',
  'TARGET',
  'WITHDRAWAL',
]);
export type RecordCategory = typeof RecordCategorySchema.Type;
export const isRecordCategory = Schema.is(RecordCategorySchema);

const PersonalDataSchema = Schema.Literals(['NONE_BY_DESIGN', 'POSSIBLE_REFERENCE']);

interface CategoryClassification {
  /** Whether the stored fact is meant to carry personal data. Public documents carry none by the disclosure rule. */
  readonly personalData: typeof PersonalDataSchema.Type;
  readonly purpose: string;
  /** The table or tables that hold the category. */
  readonly stored: readonly string[];
}

/** The minimum evidence and its purpose. Every table of the schema is listed under exactly one category. */
export const RECORD_CLASSIFICATION = {
  ACKNOWLEDGEMENT: {
    personalData: 'POSSIBLE_REFERENCE',
    purpose: 'A recipient observation tied to one revision and time; an HTTP fetch is never one',
    stored: ['recipient_acknowledgement'],
  },
  ARTIFACT_BYTES: {
    personalData: 'NONE_BY_DESIGN',
    purpose:
      'Serve the published revision and stage one candidate; removed when the pointer moves or the target is withdrawn',
    stored: ['artifact_chunk'],
  },
  ARTIFACT_DIGEST: {
    personalData: 'NONE_BY_DESIGN',
    purpose: 'Check bytes that are presented or still served against the revision; the identity representation only',
    stored: ['revision_artifact'],
  },
  ATTEMPT: {
    personalData: 'NONE_BY_DESIGN',
    purpose:
      'Distinguish a failed or unknown attempt from an issued revision, with a safe failure reason and the operator diagnostics of the build (`failure_detail` of a failed attempt, `build_report` of a completed one: builder text and item keys, which have no purge; `attempt_item`: one row per item, kept only for the last comparable pass, the last attempt and the published revision)',
    stored: ['attempt_item', 'generation_attempt', 'refresh_intent'],
  },
  CHANGE_INTAKE: {
    personalData: 'NONE_BY_DESIGN',
    purpose: 'Which owner change was seen and how far the intake of each owner has handled them; never an item payload',
    stored: ['change_signal', 'owner_position'],
  },
  CONTEXT_EVIDENCE: {
    personalData: 'NONE_BY_DESIGN',
    purpose: 'What each owner confirmed about the target context when it was created',
    stored: ['context_evidence'],
  },
  GATEWAY_REPLAY_LEDGER: {
    personalData: 'NONE_BY_DESIGN',
    purpose: 'Refuse the replay of a one-use gateway assertion: issuer, audience, identifier and expiry only',
    stored: ['gateway_assertion_redemptions'],
  },
  INTENT_AND_CONFIGURATION: {
    personalData: 'POSSIBLE_REFERENCE',
    purpose: 'The authorized intent and the configuration version a revision was built on',
    stored: ['intent_event', 'configuration_version', 'configuration_entry'],
  },
  INVALIDATION: {
    personalData: 'NONE_BY_DESIGN',
    purpose: 'Why a published revision stopped being answerable, as owner and reason, never an item payload',
    stored: ['invalidation'],
  },
  ISSUANCE: {
    personalData: 'NONE_BY_DESIGN',
    purpose: 'Which revision was actually issued, when, and which one it replaced',
    stored: ['issuance', 'published_revision'],
  },
  PUBLICATION_ITEM: {
    personalData: 'POSSIBLE_REFERENCE',
    purpose:
      'The stable identity of one listed item (an offer or a route) of a target, so a repeat names the same item',
    stored: ['publication_item'],
  },
  RECIPIENT_REGISTRATION: {
    personalData: 'POSSIBLE_REFERENCE',
    purpose:
      'The recipient account, source and offer identifiers a target holds exclusively, and the operator who released one',
    stored: ['recipient_offer_key', 'recipient_registration_claim'],
  },
  REFRESH_SCHEDULE: {
    personalData: 'NONE_BY_DESIGN',
    purpose: 'When the next scheduled refresh of a target is due and the interval it repeats at',
    stored: ['refresh_schedule'],
  },
  REVISION: {
    personalData: 'NONE_BY_DESIGN',
    purpose: 'The immutable completed result of one attempt and its bounds',
    stored: ['publication_revision', 'revision_evidence'],
  },
  SOURCE_EVIDENCE: {
    personalData: 'NONE_BY_DESIGN',
    purpose: 'The owner reference, contract version, observation time and bound; never a copy of an owner response',
    stored: ['source_evidence'],
  },
  TARGET: {
    personalData: 'POSSIBLE_REFERENCE',
    purpose:
      'The identity and exact context of one public document, its digest-only address, its intent state and counters, and the principal who created it',
    stored: ['publication_target'],
  },
  WITHDRAWAL: {
    personalData: 'POSSIBLE_REFERENCE',
    purpose: 'The authorized end of issuance, its epoch and how far it is proven on each controlled path',
    stored: ['withdrawal', 'withdrawal_path_effect'],
  },
} as const satisfies Readonly<Record<RecordCategory, CategoryClassification>>;

/** The Record Content Scope a category is asked and approved under. */
export const contentScopeOfCategory = (category: RecordCategory): string =>
  `commerce.channel-publication.record:${category}`;

export const RECORD_CATEGORIES: readonly RecordCategory[] = RecordCategorySchema.literals;

/** The authority a missing rule is handed to. They are existing owners and issues, not new ones. */
const RETENTION_HANDOFF = ['issue-586', 'issue-587', 'issue-595'] as const;

/**
 * Why no rule applies: none or more than one is approved, the publication names no Legal Entity that is the Controller,
 * or Privacy could not be asked. Each is owed work, not a permission.
 */
const RetentionObligationSchema = Schema.Literals([
  'APPLICABLE_RULES_CONFLICT',
  'APPLICABLE_RULE_NOT_APPROVED',
  'CONTROLLER_NOT_DETERMINED',
  'RULE_SOURCE_UNAVAILABLE',
]);
export type RetentionObligation = typeof RetentionObligationSchema.Type;

const coveredFields = {
  category: RecordCategorySchema,
  dispositionOutcome: Schema.Literals(['RETAIN', 'RESTRICT', 'ANONYMIZE', 'DELETE']),
  /** The stated rule version says nothing about records older than this; an earlier version may. */
  effectiveFrom: Schema.DateTimeUtcFromString,
  ruleRef: Schema.String,
  ruleVersion: Schema.Int,
};
const unresolvedFields = { category: RecordCategorySchema, obligation: RetentionObligationSchema };

/**
 * What one build states about the retention of every category: the approved rule of each, or what is owed for it. It
 * carries no period, end date or action.
 */
export const RetentionAssessmentSchema = Schema.Struct({
  covered: Schema.Array(Schema.Struct(coveredFields)),
  unresolved: Schema.Array(Schema.Struct(unresolvedFields)),
});
export type RetentionAssessment = typeof RetentionAssessmentSchema.Type;

/** Privacy's answer, or that nobody could be asked because no Legal Entity is the Controller. */
export const ControllerNotDeterminedSchema = Schema.TaggedStruct('ControllerNotDetermined', {});
export type RetentionRuleSource = RetentionRulesAnswer | typeof ControllerNotDeterminedSchema.Type;

const RetentionEvaluationSchema = Schema.Union([
  Schema.TaggedStruct('RetentionCovered', coveredFields),
  Schema.TaggedStruct('RetentionUnresolved', { ...unresolvedFields, handoff: Schema.Array(Schema.String) }),
]);
type RetentionEvaluation = typeof RetentionEvaluationSchema.Type;

const unresolved = (category: RecordCategory, obligation: RetentionObligation): RetentionEvaluation => ({
  _tag: 'RetentionUnresolved',
  category,
  handoff: [...RETENTION_HANDOFF],
  obligation,
});

/**
 * Whether an approved retention rule applies to a category. Anything but exactly that is an unresolved obligation: a
 * missing rule is a duty to repair, not a licence to delete or to keep for ever. A covered category gets the rule's
 * identity and disposition only; executing it is not decided here.
 */
export const evaluateRetention = (category: RecordCategory, source: RetentionRuleSource): RetentionEvaluation =>
  Match.value(source).pipe(
    Match.tag('ControllerNotDetermined', () => unresolved(category, 'CONTROLLER_NOT_DETERMINED')),
    Match.tag('Unverifiable', () => unresolved(category, 'RULE_SOURCE_UNAVAILABLE')),
    Match.tag('Answered', ({ scopes }) => {
      const scope = scopes.find(({ contentScopeRef }) => contentScopeRef === contentScopeOfCategory(category));
      if (scope === undefined) {
        return unresolved(category, 'RULE_SOURCE_UNAVAILABLE');
      }
      if (scope.status === 'RULE_APPROVED') {
        return { _tag: 'RetentionCovered' as const, category, ...scope.rule };
      }
      return unresolved(
        category,
        scope.status === 'CONFLICTING_RULES' ? 'APPLICABLE_RULES_CONFLICT' : 'APPLICABLE_RULE_NOT_APPROVED',
      );
    }),
    Match.exhaustive,
  );

/** The evaluation of every record category against one answer. */
export const assessRetention = (source: RetentionRuleSource): RetentionAssessment => {
  const evaluations = RECORD_CATEGORIES.map((category) => evaluateRetention(category, source));
  return {
    covered: evaluations.flatMap((evaluation) =>
      Predicate.isTagged(evaluation, 'RetentionCovered')
        ? [
            {
              category: evaluation.category,
              dispositionOutcome: evaluation.dispositionOutcome,
              effectiveFrom: evaluation.effectiveFrom,
              ruleRef: evaluation.ruleRef,
              ruleVersion: evaluation.ruleVersion,
            },
          ]
        : [],
    ),
    unresolved: evaluations.flatMap((evaluation) =>
      Predicate.isTagged(evaluation, 'RetentionUnresolved')
        ? [{ category: evaluation.category, obligation: evaluation.obligation }]
        : [],
    ),
  };
};

/** The stop of a build whose records include a category that may refer to a person and has no approved rule. */
export const RETENTION_GATE_CODE = 'retention_rule_not_approved';

/** The unresolved categories that may refer to a person: an output that leaves such records may not be built. */
export const unruledPersonalCategories = ({ unresolved: open }: RetentionAssessment): readonly RecordCategory[] =>
  open.flatMap(({ category }) =>
    RECORD_CLASSIFICATION[category].personalData === 'POSSIBLE_REFERENCE' ? [category] : [],
  );

/**
 * Whether a recipient confirmed one revision. A fetch, an access log or the lack of an acknowledgement mechanism is
 * never a confirmation, so without an observation tied to exactly that revision the receipt is unknown.
 */
export const receiptOf = (acknowledgedRevisionIds: readonly string[], revisionId: string) =>
  Match.value(acknowledgedRevisionIds.includes(revisionId)).pipe(
    Match.when(true, () => 'RECEIPT_CONFIRMED' as const),
    Match.orElse(() => 'RECEIPT_UNKNOWN' as const),
  );
