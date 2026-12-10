import { Effect, Schema } from 'effect';

import type { LexiconChange, LexiconLayer, LexiconRule } from '../../../shared/configuration/lexicon.ts';
import { LexiconRuleIdSchema, LexiconRuleSchema, LexiconSectionSchema } from '../../../shared/configuration/lexicon.ts';
import { ConfigurationScopeSchema } from '../policy/schema.ts';

export type { LexiconChange, LexiconLayer, LexiconRule } from '../../../shared/configuration/lexicon.ts';
export {
  LexiconChangeSchema,
  LexiconLayerSchema,
  LexiconRuleIdSchema,
  LexiconRuleSchema,
  LexiconSectionSchema,
} from '../../../shared/configuration/lexicon.ts';

const ADD = 'ADD';
const RETIRE = 'RETIRE';
const changeId = (change: LexiconChange): LexiconRule['ruleId'] =>
  'rule' in change ? change.rule.ruleId : change.ruleId;
const sameRule = Schema.toEquivalence(LexiconRuleSchema);
export const LEXICON_PARSE_OPTIONS = { onExcessProperty: 'error' } as const;
export class LexiconInvalid extends Schema.TaggedError<LexiconInvalid>()('LexiconInvalid', {
  code: Schema.Literals([
    'INVALID_DATA',
    'ADD_EXISTS',
    'MISSING_INHERITED_RULE',
    'REVISION_CONFLICT',
    'LOCALE_MISMATCH',
    'INVALID_TERM',
    'AMBIGUOUS_ALIAS',
    'CHAIN',
    'PROTECTED_IDENTITY',
    'EXPANSION_BOUND',
  ]),
}) {}
const resolveInput = Schema.Struct({
  layers: LexiconSectionSchema.fields.layers,
  retiredRuleIds: Schema.Array(LexiconRuleIdSchema),
  scope: ConfigurationScopeSchema,
});
const precedence = { STOREFRONT: 2, STOREFRONT_LOCALE: 3, TENANT: 0, TENANT_LOCALE: 1 } as const;

const applyChange = Effect.fn('CommerceSearch.applyLexiconChange')(function* applyChange(
  rules: Map<string, LexiconRule>,
  change: LexiconChange,
) {
  const id = changeId(change);
  if (change.kind === ADD) {
    if (rules.has(id)) {
      return yield* new LexiconInvalid({ code: 'ADD_EXISTS' });
    }
    rules.set(id, change.rule);
  } else {
    if (!rules.has(id)) {
      return yield* new LexiconInvalid({ code: 'MISSING_INHERITED_RULE' });
    }
    if (change.kind === 'OVERRIDE') {
      rules.set(id, change.rule);
    } else {
      rules.delete(id);
    }
  }
  return true;
});

const indexDefinitions = Effect.fn('CommerceSearch.indexLexiconDefinitions')(function* indexDefinitions(
  layers: readonly LexiconLayer[],
) {
  const definitions = new Map<string, { readonly layer: LexiconLayer; readonly rule: LexiconRule }>();
  const revisions = new Map<string, Map<string, LexiconRule>>();
  yield* Effect.forEach(
    layers,
    (layer) =>
      Effect.forEach(
        layer.changes,
        (change) => {
          if (!('rule' in change)) {
            return Effect.void;
          }
          const { rule } = change;
          if (change.kind === ADD) {
            if (definitions.has(rule.ruleId)) {
              return Effect.fail(new LexiconInvalid({ code: 'ADD_EXISTS' }));
            }
            definitions.set(rule.ruleId, { layer, rule });
          }
          const authored = revisions.get(rule.ruleId) ?? new Map<string, LexiconRule>();
          const previous = authored.get(rule.revision);
          if (previous !== undefined && !sameRule(previous, rule)) {
            return Effect.fail(new LexiconInvalid({ code: 'REVISION_CONFLICT' }));
          }
          authored.set(rule.revision, rule);
          revisions.set(rule.ruleId, authored);
          return Effect.void;
        },
        { concurrency: 1, discard: true },
      ),
    { concurrency: 1, discard: true },
  );
  return definitions;
});

/** The caller loads one authorized tenant section and that tenant's immutable retirement ledger. */
export const resolveEffectiveLexicon = Effect.fn('CommerceSearch.resolveEffectiveLexicon')(
  function* resolveEffectiveLexicon(input: typeof resolveInput.Encoded) {
    const { layers, retiredRuleIds, scope } = yield* Schema.decodeUnknownEffect(
      resolveInput,
      LEXICON_PARSE_OPTIONS,
    )(input).pipe(Effect.catchTag('SchemaError', () => Effect.fail(new LexiconInvalid({ code: 'INVALID_DATA' }))));
    const definitions = yield* indexDefinitions(layers);
    const recorded = new Set<string>(retiredRuleIds);
    const retired = new Set(recorded);
    yield* Effect.forEach(
      layers,
      (layer) =>
        Effect.forEach(
          layer.changes,
          (change) => {
            if (change.kind !== RETIRE || recorded.has(change.ruleId)) {
              return Effect.void;
            }
            const definition = definitions.get(change.ruleId);
            if (definition === undefined) {
              return Effect.fail(new LexiconInvalid({ code: 'MISSING_INHERITED_RULE' }));
            }
            if ('languageTag' in layer && layer.languageTag !== definition.rule.languageTag) {
              return Effect.fail(new LexiconInvalid({ code: 'LOCALE_MISMATCH' }));
            }
            if (definition.layer !== layer) {
              return Effect.fail(new LexiconInvalid({ code: 'MISSING_INHERITED_RULE' }));
            }
            retired.add(change.ruleId);
            return Effect.void;
          },
          { concurrency: 1, discard: true },
        ),
      { concurrency: 1, discard: true },
    );
    const applicable = layers
      .filter(
        (layer) =>
          (!('storefrontAppId' in layer) || layer.storefrontAppId === scope.storefrontAppId) &&
          (!('languageTag' in layer) || layer.languageTag === scope.languageTag),
      )
      .toSorted((left, right) => precedence[left.kind] - precedence[right.kind]);
    const rules = new Map<string, LexiconRule>();
    yield* Effect.forEach(
      applicable,
      (layer) =>
        Effect.forEach(
          layer.changes,
          (change) => {
            const id = changeId(change);
            if (retired.has(id)) {
              return Effect.void;
            }
            const definedLanguage = definitions.get(id)?.rule.languageTag;
            const language = 'rule' in change ? change.rule.languageTag : definedLanguage;
            if (
              language !== undefined &&
              (('languageTag' in layer && language !== layer.languageTag) ||
                (definedLanguage !== undefined && language !== definedLanguage))
            ) {
              return Effect.fail(new LexiconInvalid({ code: 'LOCALE_MISMATCH' }));
            }
            return language !== undefined && language !== scope.languageTag ? Effect.void : applyChange(rules, change);
          },
          { concurrency: 1 },
        ),
      { concurrency: 1 },
    );
    return [...rules.values()].toSorted((left, right) =>
      left.ruleId < right.ruleId ? -1 : Number(left.ruleId > right.ruleId),
    );
  },
);
