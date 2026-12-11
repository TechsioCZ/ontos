import { Schema } from 'effect';

import { OptionsLayerSchema, SearchLanguageTagSchema, optionsLayerKey } from './policy.ts';

const ADD = 'ADD';
const RETIRE = 'RETIRE';
const safeText = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isTrimmed(),
  Schema.makeFilter((value) => value.isWellFormed() && !value.includes('\u0000')),
);
export const LexiconRuleIdSchema = safeText.check(Schema.isMaxLength(200)).pipe(Schema.brand('SearchLexiconRuleId'));
const term = safeText.check(Schema.isMaxLength(300));
const ruleFields = {
  languageTag: SearchLanguageTagSchema.check(Schema.makeFilter((tag) => /^(?:cs|en)(?:-|$)/u.test(tag))),
  revision: safeText.check(Schema.isMaxLength(200)),
  ruleId: LexiconRuleIdSchema,
};

/** Owner-authored text is preserved; normalization and expansion checks happen at validation. */
export const LexiconRuleSchema = Schema.Union([
  Schema.Struct({
    ...ruleFields,
    from: term,
    kind: Schema.Literal('ONE_WAY'),
    to: Schema.NonEmptyArray(term).check(Schema.isMaxLength(8)),
  }),
  Schema.Struct({
    ...ruleFields,
    kind: Schema.Literal('EQUIVALENT'),
    terms: Schema.NonEmptyArray(term).check(Schema.isMinLength(2), Schema.isMaxLength(8)),
  }),
  Schema.Struct({ ...ruleFields, kind: Schema.Literal('TYPO_EXCEPTION'), term }),
]);
export type LexiconRule = typeof LexiconRuleSchema.Type;

/** Removal is absence from the saved layer, never a copy of an earlier inherited rule. */
export const LexiconChangeSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literals([ADD, 'OVERRIDE']), rule: LexiconRuleSchema }),
  Schema.Struct({ kind: Schema.Literals(['SUPPRESS', RETIRE]), ruleId: LexiconRuleIdSchema }),
]);
export type LexiconChange = typeof LexiconChangeSchema.Type;
const hasCompatibleChanges = (values: readonly LexiconChange[]): boolean => {
  const seen = new Map<string, Set<LexiconChange['kind']>>();
  return values.every((change) => {
    const id = 'rule' in change ? change.rule.ruleId : change.ruleId;
    const kinds = seen.get(id);
    if (kinds === undefined) {
      seen.set(id, new Set([change.kind]));
      return true;
    }
    if (
      kinds.size !== 1 ||
      !((change.kind === ADD && kinds.has(RETIRE)) || (change.kind === RETIRE && kinds.has(ADD)))
    ) {
      return false;
    }
    kinds.add(change.kind);
    return true;
  });
};
export const LexiconChangesSchema = Schema.Array(LexiconChangeSchema).check(
  Schema.isMaxLength(200),
  Schema.makeFilter(hasCompatibleChanges),
);
const [tenant, tenantLocale, storefront, storefrontLocale] = OptionsLayerSchema.members;
export const LexiconLayerSchema = Schema.Union([
  Schema.Struct({ changes: LexiconChangesSchema, kind: tenant.fields.kind }),
  Schema.Struct({
    changes: LexiconChangesSchema,
    kind: tenantLocale.fields.kind,
    languageTag: tenantLocale.fields.languageTag,
  }),
  Schema.Struct({
    changes: LexiconChangesSchema,
    kind: storefront.fields.kind,
    storefrontAppId: storefront.fields.storefrontAppId,
  }),
  Schema.Struct({
    changes: LexiconChangesSchema,
    kind: storefrontLocale.fields.kind,
    languageTag: storefrontLocale.fields.languageTag,
    storefrontAppId: storefrontLocale.fields.storefrontAppId,
  }),
]);
export type LexiconLayer = typeof LexiconLayerSchema.Type;
export const LexiconSectionSchema = Schema.Struct({
  layers: Schema.Array(LexiconLayerSchema).check(
    Schema.makeFilter((layers) => new Set(layers.map(optionsLayerKey)).size === layers.length),
  ),
  schemaVersion: Schema.Literal(1),
});
