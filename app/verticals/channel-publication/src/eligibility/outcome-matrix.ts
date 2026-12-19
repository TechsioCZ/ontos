import { Match, Schema } from 'effect';

import { OwnerKeySchema } from '../domain/context.ts';

/*
 * What each documented situation does to a field, an item and the whole output (#1724). One row per situation, never one
 * general error: a confirmed missing value, a value nobody can establish, a known loss of public disclosure and a
 * withdrawn target are different facts with different consequences, and each keeps its own row. The table is the
 * judgement only. It builds no file and invents no recipient behaviour: how a recipient reads an omission is #1732/#1733,
 * and issuing, switching and withdrawing are the lifecycle's. Words here are not wire enums.
 */

/** The owner that could not say. It decides whether that owner's own rule forbids a held copy (D23 Content). */
const failingOwner = { owner: OwnerKeySchema };

export const SituationSchema = Schema.Union([
  Schema.TaggedStruct('OptionalMissing', {}),
  /** `omission` says whether leaving this one item out is safe and truthful for the recipient. */
  Schema.TaggedStruct('MandatoryConfirmedMissing', { omission: Schema.Literals(['SAFE', 'UNSAFE']) }),
  /** Any other confirmed reason an item is not in this output: exclusion, no disclosure, format refusal. */
  Schema.TaggedStruct('ConfirmedIneligible', {}),
  Schema.TaggedStruct('AvailabilityConfirmedUnavailable', {}),
  Schema.TaggedStruct('Indeterminate', failingOwner),
  Schema.TaggedStruct('OwnerOutage', failingOwner),
  Schema.TaggedStruct('OwnerConflict', failingOwner),
  /** The owner refused the whole context. Like a known loss, it ends use of what was established before. */
  Schema.TaggedStruct('OwnerRefusedContext', {}),
  Schema.TaggedStruct('IncompleteInventory', failingOwner),
  Schema.TaggedStruct('ProvenEmpty', {}),
  Schema.TaggedStruct('EmptyUnverified', failingOwner),
  /** The owner confirmed that a disclosure or publication ended. */
  Schema.TaggedStruct('OwnerWithdrawal', {}),
  Schema.TaggedStruct('TargetWithdrawn', {}),
]);
export type Situation = typeof SituationSchema.Type;

const FieldImpactSchema = Schema.Literals([
  'NONE',
  'OMIT_FIELD',
  'TRUTHFUL_OUTCOME_KEPT',
  'NOT_PUBLISHED_AS_FACT',
  'END_DISCLOSED_FIELDS',
]);
const ItemImpactSchema = Schema.Literals([
  'KEEP',
  'OMIT_ITEM',
  'NOT_JUDGED',
  'ITEMS_NOT_CONFIRMED_REMOVED',
  'END_PUBLISHING_ITEM',
  'NO_ITEMS',
]);
const OutputImpactSchema = Schema.Literals([
  'UNAFFECTED',
  'ISSUE_REMAINING_ITEMS',
  'RESOLVE_CONTINUITY',
  'ASSESS_EMPTY_REPLACEMENT',
  'STOP_ISSUING_AFFECTED',
  'WITHDRAWN_NO_ISSUANCE',
]);

const OperatorNextStepSchema = Schema.Literals([
  'NONE',
  'OWNER_CORRECTS_MISSING_DATA',
  'WAIT_OR_OWNER_RESTORES',
  'OWNER_RESOLVES_CONTRADICTION',
  'AUTHORIZED_RESTORE',
  'REVIEW_RECIPIENT_MEANING',
]);

/** What an authorized operator is told. Only an operator sees it; a public surface goes through the public projection. */
const OperatorNoteSchema = Schema.Struct({
  cause: Schema.Literals([
    'CONFIRMED_MISSING_VALUE',
    'CONFIRMED_NOT_ELIGIBLE',
    'CONFIRMED_UNAVAILABLE',
    'UNVERIFIABLE_STATE',
    'OWNER_UNAVAILABLE',
    'OWNER_CONTRADICTION',
    'OWNER_REFUSED_CONTEXT',
    'COVERAGE_GAP',
    'PROVEN_EMPTY',
    'DISCLOSURE_LOST',
    'TARGET_WITHDRAWN',
    'OPTIONAL_VALUE_MISSING',
  ]),
  nextStep: OperatorNextStepSchema,
});

const ImpactSchema = Schema.Struct({
  field: FieldImpactSchema,
  item: ItemImpactSchema,
  /** A new output that omits what could not be verified would read as removal at a recipient that replaces its source. */
  newFullExport: Schema.Literals(['ALLOWED', 'FORBIDDEN']),
  operator: OperatorNoteSchema,
  output: OutputImpactSchema,
  /** Whether the previous revision may still be issued: only while its evidence stays usable, never after a known loss. */
  previousRevision: Schema.Literals(['NOT_NEEDED', 'IF_EVIDENCE_USABLE', 'NEVER']),
  /** None of these situations confirms a Publication Withdrawal except the withdrawal itself. */
  confirmsWithdrawal: Schema.Boolean,
});
export type Impact = typeof ImpactSchema.Type;

const impact = (value: Impact): Impact => value;

export const impactOf = (situation: Situation): Impact =>
  Match.value(situation).pipe(
    Match.withReturnType<Impact>(),
    Match.tagsExhaustive({
      AvailabilityConfirmedUnavailable: () =>
        impact({
          confirmsWithdrawal: false,
          field: 'TRUTHFUL_OUTCOME_KEPT',
          item: 'KEEP',
          newFullExport: 'ALLOWED',
          operator: { cause: 'CONFIRMED_UNAVAILABLE', nextStep: 'NONE' },
          output: 'UNAFFECTED',
          previousRevision: 'NOT_NEEDED',
        }),
      ConfirmedIneligible: () =>
        impact({
          confirmsWithdrawal: false,
          field: 'NONE',
          item: 'OMIT_ITEM',
          newFullExport: 'ALLOWED',
          operator: { cause: 'CONFIRMED_NOT_ELIGIBLE', nextStep: 'NONE' },
          output: 'ISSUE_REMAINING_ITEMS',
          previousRevision: 'NOT_NEEDED',
        }),
      EmptyUnverified: () =>
        impact({
          confirmsWithdrawal: false,
          field: 'NONE',
          item: 'ITEMS_NOT_CONFIRMED_REMOVED',
          newFullExport: 'FORBIDDEN',
          operator: { cause: 'COVERAGE_GAP', nextStep: 'WAIT_OR_OWNER_RESTORES' },
          output: 'RESOLVE_CONTINUITY',
          previousRevision: 'IF_EVIDENCE_USABLE',
        }),
      IncompleteInventory: () =>
        impact({
          confirmsWithdrawal: false,
          field: 'NONE',
          item: 'ITEMS_NOT_CONFIRMED_REMOVED',
          newFullExport: 'FORBIDDEN',
          operator: { cause: 'COVERAGE_GAP', nextStep: 'WAIT_OR_OWNER_RESTORES' },
          output: 'RESOLVE_CONTINUITY',
          previousRevision: 'IF_EVIDENCE_USABLE',
        }),
      Indeterminate: () =>
        impact({
          confirmsWithdrawal: false,
          field: 'NOT_PUBLISHED_AS_FACT',
          item: 'NOT_JUDGED',
          newFullExport: 'FORBIDDEN',
          operator: { cause: 'UNVERIFIABLE_STATE', nextStep: 'WAIT_OR_OWNER_RESTORES' },
          output: 'RESOLVE_CONTINUITY',
          previousRevision: 'IF_EVIDENCE_USABLE',
        }),
      MandatoryConfirmedMissing: ({ omission }) =>
        impact({
          confirmsWithdrawal: false,
          field: 'NONE',
          item: 'OMIT_ITEM',
          newFullExport: omission === 'SAFE' ? 'ALLOWED' : 'FORBIDDEN',
          operator: { cause: 'CONFIRMED_MISSING_VALUE', nextStep: 'OWNER_CORRECTS_MISSING_DATA' },
          output: omission === 'SAFE' ? 'ISSUE_REMAINING_ITEMS' : 'RESOLVE_CONTINUITY',
          previousRevision: omission === 'SAFE' ? 'NOT_NEEDED' : 'IF_EVIDENCE_USABLE',
        }),
      OptionalMissing: () =>
        impact({
          confirmsWithdrawal: false,
          field: 'OMIT_FIELD',
          item: 'KEEP',
          newFullExport: 'ALLOWED',
          operator: { cause: 'OPTIONAL_VALUE_MISSING', nextStep: 'NONE' },
          output: 'UNAFFECTED',
          previousRevision: 'NOT_NEEDED',
        }),
      OwnerConflict: () =>
        impact({
          confirmsWithdrawal: false,
          field: 'NOT_PUBLISHED_AS_FACT',
          item: 'NOT_JUDGED',
          newFullExport: 'FORBIDDEN',
          operator: { cause: 'OWNER_CONTRADICTION', nextStep: 'OWNER_RESOLVES_CONTRADICTION' },
          output: 'RESOLVE_CONTINUITY',
          previousRevision: 'IF_EVIDENCE_USABLE',
        }),
      OwnerOutage: () =>
        impact({
          confirmsWithdrawal: false,
          field: 'NOT_PUBLISHED_AS_FACT',
          item: 'NOT_JUDGED',
          newFullExport: 'FORBIDDEN',
          operator: { cause: 'OWNER_UNAVAILABLE', nextStep: 'WAIT_OR_OWNER_RESTORES' },
          output: 'RESOLVE_CONTINUITY',
          previousRevision: 'IF_EVIDENCE_USABLE',
        }),
      OwnerRefusedContext: () =>
        impact({
          confirmsWithdrawal: false,
          field: 'END_DISCLOSED_FIELDS',
          item: 'END_PUBLISHING_ITEM',
          newFullExport: 'FORBIDDEN',
          operator: { cause: 'OWNER_REFUSED_CONTEXT', nextStep: 'AUTHORIZED_RESTORE' },
          output: 'STOP_ISSUING_AFFECTED',
          previousRevision: 'NEVER',
        }),
      OwnerWithdrawal: () =>
        impact({
          confirmsWithdrawal: false,
          field: 'END_DISCLOSED_FIELDS',
          item: 'END_PUBLISHING_ITEM',
          newFullExport: 'FORBIDDEN',
          operator: { cause: 'DISCLOSURE_LOST', nextStep: 'AUTHORIZED_RESTORE' },
          output: 'STOP_ISSUING_AFFECTED',
          previousRevision: 'NEVER',
        }),
      ProvenEmpty: () =>
        impact({
          confirmsWithdrawal: false,
          field: 'NONE',
          item: 'NO_ITEMS',
          newFullExport: 'ALLOWED',
          operator: { cause: 'PROVEN_EMPTY', nextStep: 'REVIEW_RECIPIENT_MEANING' },
          output: 'ASSESS_EMPTY_REPLACEMENT',
          previousRevision: 'NOT_NEEDED',
        }),
      TargetWithdrawn: () =>
        impact({
          confirmsWithdrawal: true,
          field: 'END_DISCLOSED_FIELDS',
          item: 'END_PUBLISHING_ITEM',
          newFullExport: 'FORBIDDEN',
          operator: { cause: 'TARGET_WITHDRAWN', nextStep: 'AUTHORIZED_RESTORE' },
          output: 'WITHDRAWN_NO_ISSUANCE',
          previousRevision: 'NEVER',
        }),
    }),
  );
