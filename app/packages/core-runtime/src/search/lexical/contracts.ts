import { Context, Schema } from 'effect';
import type { Effect } from 'effect';

import { LegalEntityIdSchema } from '../../access/ids.ts';
import type { LexicalAnalyzerUnavailable } from './analyzer-unavailable.ts';
import type { LexicalInvalid } from './invalid.ts';
import type { LexicalTooComplex } from './too-complex.ts';
import type { LexicalUnsupported } from './unsupported.ts';

const key = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(300));
const text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000));
const position = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const analyzerId = key.pipe(Schema.brand('LexicalAnalyzerId'));
const coherenceKey = key.pipe(Schema.brand('LexicalCoherenceKey'));
const consumerScope = key.pipe(Schema.brand('LexicalConsumerScope'));
const dictionaryId = key.pipe(Schema.brand('LexicalDictionaryId'));
const fieldId = key.pipe(Schema.brand('LexicalFieldId'));
const lexemeId = key.pipe(Schema.brand('LexicalLexemeId'));
const ruleRef = key.pipe(Schema.brand('LexicalRuleRef'));
const slotId = key.pipe(Schema.brand('LexicalSlotId'));
const storefrontId = key.pipe(Schema.brand('LexicalStorefrontId'));
const tenantId = key.pipe(Schema.brand('LexicalTenantId'));

const scopeFields = {
  actualLanguage: Schema.Literals(['cs', 'en']),
  tenantId,
};
/** Exact owner-admitted material scope, not a permission or a substitute for the Current Core gate. */
export const LexicalScopeSchema = Schema.Union([
  Schema.Struct({
    ...scopeFields,
    consumer: Schema.Literal('commerce-search'),
    storefrontId,
  }),
  Schema.Struct({
    ...scopeFields,
    consumer: Schema.Literal('ontos-search'),
    consumerScope,
    legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
  }),
]);
export type LexicalScope = typeof LexicalScopeSchema.Type;

export const MorphologyIdentitySchema = Schema.Struct({
  analyzerId,
  analyzerVersion: key,
  dictionaryId,
  dictionaryVersion: key,
});
export type MorphologyIdentity = typeof MorphologyIdentitySchema.Type;

export const MorphologyAnalysisSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('attested'),
    lexemeIds: Schema.NonEmptyArray(lexemeId).check(Schema.isMaxLength(32)),
  }),
  Schema.Struct({ kind: Schema.Literal('unknown') }),
]);
export type MorphologyAnalysis = typeof MorphologyAnalysisSchema.Type;

export const MorphologyReadinessSchema = Schema.Union([
  Schema.Struct({ identity: MorphologyIdentitySchema, kind: Schema.Literal('ready') }),
  Schema.Struct({ kind: Schema.Literal('unavailable'), reason: key }),
]);
export type MorphologyReadiness = typeof MorphologyReadinessSchema.Type;

/**
 * An adapter must return only dictionary-attested lexeme identities, retaining homonym/POS
 * distinctions. Folded lookup must include attested accentless spellings, not guessed accents,
 * derivations or suffix rules. No production dictionary is supplied by this module.
 */
export interface MorphologyDictionaryPort {
  readonly analyze: (input: {
    readonly actualLanguage: 'cs';
    readonly normalizedSurface: string;
    readonly surface: string;
  }) => Effect.Effect<typeof MorphologyAnalysisSchema.Encoded, LexicalAnalyzerUnavailable>;
  readonly readiness: typeof MorphologyReadinessSchema.Encoded;
}

export class MorphologyDictionary extends Context.Service<MorphologyDictionary, MorphologyDictionaryPort>()(
  '@app/core-runtime/search/lexical/contracts/MorphologyDictionary',
) {}

export const LexicalAlternativeSchema = Schema.Struct({
  kind: Schema.Literals(['token', 'phrase']),
  text,
});
export type LexicalAlternative = typeof LexicalAlternativeSchema.Type;

/** Every slot is mandatory; its explicitly admitted alternatives are OR. */
export const LexicalSlotSchema = Schema.Struct({
  alternatives: Schema.NonEmptyArray(LexicalAlternativeSchema).check(Schema.isMaxLength(8)),
  id: slotId,
});
export type LexicalSlot = typeof LexicalSlotSchema.Type;

const term = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300));
const ruleFields = {
  active: Schema.Boolean,
  ref: ruleRef,
  revision: key,
  scope: LexicalScopeSchema,
};
export const LexiconRuleSchema = Schema.Union([
  Schema.Struct({
    ...ruleFields,
    from: term,
    kind: Schema.Literal('directed'),
    to: Schema.NonEmptyArray(term).check(Schema.isMaxLength(8)),
  }),
  Schema.Struct({
    ...ruleFields,
    kind: Schema.Literal('equivalent'),
    terms: Schema.NonEmptyArray(term).check(Schema.isMinLength(2), Schema.isMaxLength(8)),
  }),
]);
export type LexiconRule = typeof LexiconRuleSchema.Type;

export const LexicalPolicySchema = Schema.Struct({
  morphology: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('disabled') }),
    Schema.Struct({ identity: MorphologyIdentitySchema, kind: Schema.Literal('enabled') }),
  ]),
  prefix: Schema.Boolean,
  synonyms: Schema.Boolean,
  typo: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('disabled') }),
    Schema.Struct({
      exceptions: Schema.Array(term).check(Schema.isMaxLength(128)),
      kind: Schema.Literal('enabled'),
      long: Schema.Literals([0, 1, 2]),
      medium: Schema.Literals([0, 1]),
    }),
  ]),
});
export type LexicalPolicy = typeof LexicalPolicySchema.Type;

export const LexicalRequestSchema = Schema.Struct({
  policy: LexicalPolicySchema,
  rules: Schema.Array(LexiconRuleSchema).check(Schema.isMaxLength(128)),
  scope: LexicalScopeSchema,
  slots: Schema.NonEmptyArray(LexicalSlotSchema).check(Schema.isMaxLength(32)),
});
export type LexicalRequest = typeof LexicalRequestSchema.Type;
export type LexicalRequestInput = typeof LexicalRequestSchema.Encoded;

const fieldFields = {
  id: fieldId,
  revision: key,
  scope: LexicalScopeSchema,
  /** One owner-confirmed path. Product-level fields may be repeated for each admitted path. */
  coherenceKey,
};
export const LexicalFieldSchema = Schema.Union([
  Schema.Struct({
    ...fieldFields,
    kind: Schema.Literal('text'),
    /** Owner-provided admission, never a permission granted by customer/model input. */
    eligible: Schema.Boolean,
    text: Schema.String.check(Schema.isMaxLength(16_000)),
    /**
     * Whether the field admits typo matching, as a structured profile role's `typo` does; absent admits it. A field
     * that does not still matches directly, by word prefix, morphology and synonym.
     */
    typo: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    ...fieldFields,
    identityKind: Schema.Literals(['code', 'identifier', 'url', 'facet', 'unit', 'quantity']),
    kind: Schema.Literal('identity'),
    value: Schema.String,
  }),
]);
export type LexicalField = typeof LexicalFieldSchema.Type;
export const LexicalFieldsSchema = Schema.Array(LexicalFieldSchema).check(Schema.isMaxLength(128));
export type LexicalFieldsInput = typeof LexicalFieldsSchema.Encoded;

const directTokenEvidence = Schema.Struct({ kind: Schema.Literal('direct'), matched: term, query: term });
const morphologyTokenEvidence = Schema.Struct({
  dictionary: MorphologyIdentitySchema,
  kind: Schema.Literal('morphology'),
  lexemeId,
  matched: term,
  query: term,
});
export const LexicalTokenEvidenceSchema = Schema.Union([
  directTokenEvidence,
  Schema.Struct({ kind: Schema.Literal('prefix'), matched: term, query: term }),
  morphologyTokenEvidence,
  Schema.Struct({
    edits: Schema.Literals([1, 2]),
    kind: Schema.Literal('typo'),
    matched: term,
    query: term,
  }),
]);
export type LexicalTokenEvidence = typeof LexicalTokenEvidenceSchema.Type;

const evidenceFields = {
  coherenceKey,
  fieldId,
  slotIds: Schema.NonEmptyArray(slotId),
  sourceRevision: key,
  /** Source spans count UTF-16 code units, as String.slice does. */
  end: position,
  start: position,
};
export const LexicalSlotEvidenceSchema = Schema.Union([
  Schema.Struct({
    ...evidenceFields,
    kind: Schema.Literals(['direct', 'prefix', 'morphology', 'typo']),
    tokens: Schema.NonEmptyArray(LexicalTokenEvidenceSchema),
  }),
  Schema.Struct({
    ...evidenceFields,
    kind: Schema.Literal('synonym'),
    ruleRef,
    ruleRevision: key,
    tokens: Schema.NonEmptyArray(Schema.Union([directTokenEvidence, morphologyTokenEvidence])),
  }),
]);
export type LexicalSlotEvidence = typeof LexicalSlotEvidenceSchema.Type;

export const LexicalMatchOutcomeSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('no_match') }),
  Schema.Struct({
    kind: Schema.Literal('matched'),
    paths: Schema.NonEmptyArray(
      Schema.Struct({ coherenceKey, evidence: Schema.NonEmptyArray(LexicalSlotEvidenceSchema) }),
    ),
  }),
]);
export type LexicalMatchOutcome = typeof LexicalMatchOutcomeSchema.Type;

export type LexicalFailure = LexicalInvalid | LexicalUnsupported | LexicalTooComplex | LexicalAnalyzerUnavailable;
