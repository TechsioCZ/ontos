import { describe, expect, it } from 'effect-rstest';
import { Effect, Result, Schema } from 'effect';

import type { LexiconLayerSchema } from '../../shared/configuration/lexicon.ts';
import { LexiconChangeSchema, LexiconChangesSchema, LexiconRuleSchema } from '../../shared/configuration/lexicon.ts';
import {
  LEXICON_PARSE_OPTIONS,
  LexiconInvalid,
  resolveEffectiveLexicon,
} from '../../src/configuration/lexicon/rules.ts';
import { validateLexiconRules } from '../../src/configuration/lexicon/validate.ts';

const scope = { languageTag: 'cs', storefrontAppId: 'kitchen-shop', tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
const bounds = { maxAlternatives: 8, maxDirections: 512, maxPhraseTokens: 8, maxRules: 128 };
const television = {
  from: 'TV',
  kind: 'ONE_WAY',
  languageTag: 'cs',
  revision: '1',
  ruleId: 'television',
  to: ['televizor'],
} as const;
const sofa = {
  kind: 'EQUIVALENT',
  languageTag: 'cs',
  revision: '1',
  ruleId: 'sofa',
  terms: ['pohovka', 'gauč'],
} as const;
const exception = {
  kind: 'TYPO_EXCEPTION',
  languageTag: 'cs',
  revision: '1',
  ruleId: 'precision',
  term: 'metrologie',
} as const;
const english = { ...television, languageTag: 'en', ruleId: 'english', to: ['television'] } as const;
const decodeRule = Schema.decodeUnknownResult(LexiconRuleSchema, LEXICON_PARSE_OPTIONS);
const decodeChange = Schema.decodeUnknownResult(LexiconChangeSchema, LEXICON_PARSE_OPTIONS);
const validate = (
  rules: readonly (typeof LexiconRuleSchema.Encoded)[],
  extra: Partial<typeof bounds> = {},
  protectedIdentityTerms: readonly string[] = [],
) => validateLexiconRules({ bounds: { ...bounds, ...extra }, protectedIdentityTerms, rules });
const tenantLayer = (rule: typeof LexiconRuleSchema.Encoded) =>
  ({ changes: [{ kind: 'ADD', rule }], kind: 'TENANT' }) as const;
const tenant = tenantLayer(television);
const storefront = {
  changes: [{ kind: 'OVERRIDE', rule: { ...television, revision: '2', to: ['obrazovka'] } }],
  kind: 'STOREFRONT',
  storefrontAppId: scope.storefrontAppId,
} as const;
const resolve = (
  layers: readonly (typeof LexiconLayerSchema.Encoded)[],
  retiredRuleIds: readonly string[] = [],
  selectedScope = scope,
) => resolveEffectiveLexicon({ layers, retiredRuleIds, scope: selectedScope });

const rejects = Effect.fn('LexiconTest.rejects')(function* rejects(
  rules: readonly (typeof LexiconRuleSchema.Encoded)[],
  code: (typeof LexiconInvalid.Type)['code'],
  extra: Partial<typeof bounds> = {},
  protectedTerms: readonly string[] = [],
) {
  const error = yield* validate(rules, extra, protectedTerms).pipe(Effect.flip);
  expect(Schema.is(LexiconInvalid)(error)).toBe(true);
  expect(error.code).toBe(code);
});

describe('layered Search Lexicon', () => {
  it('admits up to 200 distinct changes and only permits ADD with RETIRE for a repeated ID', () => {
    const decodeChanges = Schema.decodeUnknownResult(LexiconChangesSchema, LEXICON_PARSE_OPTIONS);
    const [add] = tenant.changes;
    const retire = { kind: 'RETIRE', ruleId: television.ruleId };
    const suppress = { kind: 'SUPPRESS', ruleId: television.ruleId };
    const distinct = Array.from({ length: 200 }, (_, index) => ({
      ...add,
      rule: { ...television, ruleId: `rule-${index}` },
    }));
    expect(Result.isSuccess(decodeChanges([]))).toBe(true);
    expect(Result.isSuccess(decodeChanges(distinct))).toBe(true);
    expect(Result.isFailure(decodeChanges([...distinct, add]))).toBe(true);
    expect(Result.isFailure(decodeChanges([add, add]))).toBe(true);
    expect(Result.isFailure(decodeChanges([add, suppress]))).toBe(true);
    expect(Result.isSuccess(decodeChanges([add, retire]))).toBe(true);
    expect(Result.isSuccess(decodeChanges([retire, add]))).toBe(true);
    expect(Result.isFailure(decodeChanges([add, retire, suppress]))).toBe(true);
  });

  it.effect('removing an override or suppression reveals the current inherited revision', () =>
    Effect.gen(function* lexiconFixture() {
      const overridden = yield* resolve([storefront, tenant]);
      expect(overridden).toMatchObject([{ revision: '2', to: ['obrazovka'] }]);
      const currentTenant = tenantLayer({ ...television, revision: '3', to: ['televizní přijímač'] });
      const inherited = yield* resolve([currentTenant]);
      expect(inherited).toMatchObject([{ revision: '3', to: ['televizní přijímač'] }]);
      const suppressed = yield* resolve([
        currentTenant,
        {
          changes: [{ kind: 'SUPPRESS', ruleId: television.ruleId }],
          kind: 'STOREFRONT',
          storefrontAppId: scope.storefrontAppId,
        },
      ]);
      expect(suppressed).toStrictEqual([]);
      expect(yield* resolve([currentTenant])).toStrictEqual(inherited);
      expect(yield* resolve([tenant, storefront], [], { ...scope, storefrontAppId: 'garden-shop' })).toMatchObject([
        { revision: '1' },
      ]);
    }),
  );

  it.effect('only the defining layer can retire a rule, and the ledger masks rollback', () =>
    Effect.gen(function* lexiconFixture() {
      const siblingScope = { ...scope, storefrontAppId: 'garden-shop' };
      const retire = { kind: 'RETIRE', ruleId: television.ruleId } as const;
      const retiredTenant = { ...tenant, changes: [retire, ...tenant.changes] } as const;
      const sibling = {
        changes: [{ kind: 'ADD', rule: exception }],
        kind: 'STOREFRONT',
        storefrontAppId: siblingScope.storefrontAppId,
      } as const;
      const local = { ...storefront, changes: [{ kind: 'ADD', rule: sofa }] } as const;
      const retiredLocal = { ...local, changes: [...local.changes, { ...retire, ruleId: sofa.ruleId }] } as const;
      expect(yield* resolve([retiredTenant, storefront])).toStrictEqual([]);
      expect(yield* resolve([retiredTenant, storefront], [], siblingScope)).toStrictEqual([]);
      expect(yield* resolve([local, sibling])).toStrictEqual([sofa]);
      expect(yield* resolve([retiredLocal, sibling])).toStrictEqual([]);
      expect(yield* resolve([retiredLocal, sibling], [], siblingScope)).toStrictEqual([exception]);

      for (const ruleId of [television.ruleId, exception.ruleId, 'unknown']) {
        const unauthorized = { ...storefront, changes: [{ ...retire, ruleId }] } as const;
        expect((yield* resolve([tenant, sibling, unauthorized]).pipe(Effect.flip)).code).toBe('MISSING_INHERITED_RULE');
      }
      const wrongLocale = { changes: [retire], kind: 'TENANT_LOCALE', languageTag: 'en' } as const;
      expect((yield* resolve([tenant, wrongLocale]).pipe(Effect.flip)).code).toBe('LOCALE_MISMATCH');
      const competing = { ...tenant, changes: [...tenant.changes, retire, { ...retire, kind: 'SUPPRESS' }] } as const;
      expect((yield* resolve([competing]).pipe(Effect.flip)).code).toBe('INVALID_DATA');
      const suppression = { ...storefront, changes: [{ ...retire, kind: 'SUPPRESS' }] } as const;
      expect(yield* resolve([tenant, suppression])).toStrictEqual([]);
      expect(yield* resolve([tenant, suppression], [], siblingScope)).toStrictEqual([television]);
      expect(yield* resolve([{ ...tenant, changes: [retire] }], [television.ruleId])).toStrictEqual([]);
      expect(yield* resolve([tenant, storefront], [television.ruleId])).toStrictEqual([]);
    }),
  );

  it.effect('rejects reused ADD identities across sibling storefronts and after suppression', () =>
    Effect.gen(function* lexiconFixture() {
      const siblingScope = { ...scope, storefrontAppId: 'garden-shop' };
      const local = { ...storefront, changes: tenant.changes } as const;
      const sibling = {
        ...local,
        changes: [{ kind: 'ADD', rule: { ...television, to: ['monitor'] } }],
        storefrontAppId: siblingScope.storefrontAppId,
      } as const;
      expect((yield* resolve([local, sibling]).pipe(Effect.flip)).code).toBe('ADD_EXISTS');
      expect((yield* resolve([local, sibling], [], siblingScope).pipe(Effect.flip)).code).toBe('ADD_EXISTS');
      const suppressed = {
        changes: [{ kind: 'SUPPRESS', ruleId: television.ruleId }],
        kind: 'TENANT_LOCALE',
        languageTag: 'cs',
      } as const;
      expect((yield* resolve([tenant, suppressed, local]).pipe(Effect.flip)).code).toBe('ADD_EXISTS');
    }),
  );

  it.effect('rejects conflicting payloads for a revision even when it is not immediately inherited', () =>
    Effect.gen(function* lexiconFixture() {
      const monitor = { ...television, to: ['monitor'] } as const;
      const conflict = {
        ...storefront,
        changes: [{ kind: 'OVERRIDE', rule: monitor }],
      } as const;
      const revisedMonitor = { ...monitor, revision: '2' } as const;
      const revisedOverride = {
        ...storefront,
        changes: [{ kind: 'OVERRIDE', rule: revisedMonitor }],
      } as const;
      const intermediate = { changes: storefront.changes, kind: 'TENANT_LOCALE', languageTag: 'cs' } as const;
      const identical = {
        ...storefront,
        changes: [{ kind: 'OVERRIDE', rule: { ...television, to: ['televizor'] } }],
      } as const;
      expect((yield* resolve([tenant, conflict]).pipe(Effect.flip)).code).toBe('REVISION_CONFLICT');
      expect((yield* resolve([tenant, intermediate, conflict]).pipe(Effect.flip)).code).toBe('REVISION_CONFLICT');
      expect(yield* resolve([tenant, identical])).toStrictEqual([television]);
      expect(yield* resolve([tenant, revisedOverride])).toStrictEqual([revisedMonitor]);
      expect(yield* resolve([tenant])).toStrictEqual([television]);
    }),
  );

  it.effect('applies all four layer priorities without input order deciding the answer', () =>
    Effect.gen(function* lexiconFixture() {
      const layers = [
        {
          changes: [{ kind: 'OVERRIDE', rule: { ...television, revision: '4' } }],
          kind: 'STOREFRONT_LOCALE',
          languageTag: 'cs',
          storefrontAppId: scope.storefrontAppId,
        },
        storefront,
        tenant,
        {
          changes: [{ kind: 'OVERRIDE', rule: { ...television, revision: 'locale' } }],
          kind: 'TENANT_LOCALE',
          languageTag: 'cs',
        },
      ] as const;
      expect(yield* resolve(layers)).toMatchObject([{ revision: '4' }]);
      expect(yield* resolve(layers.filter((layer) => layer.kind !== 'STOREFRONT_LOCALE'))).toMatchObject([
        { revision: '2' },
      ]);
      expect(
        yield* resolve(layers.filter((layer) => layer.kind === 'TENANT' || layer.kind === 'TENANT_LOCALE')),
      ).toMatchObject([{ revision: 'locale' }]);
    }),
  );

  it.effect('adds storefront-only rules without changing its tenant or sibling', () =>
    Effect.gen(function* lexiconFixture() {
      const local = {
        changes: [{ kind: 'ADD', rule: sofa }],
        kind: 'STOREFRONT',
        storefrontAppId: scope.storefrontAppId,
      } as const;
      expect(yield* resolve([tenant, local])).toHaveLength(2);
      expect(yield* resolve([tenant, local], [], { ...scope, storefrontAppId: 'garden-shop' })).toHaveLength(1);
    }),
  );

  it.effect('rejects duplicate layers, duplicate operations, ADD collisions and missing inherited identities', () =>
    Effect.gen(function* lexiconFixture() {
      expect((yield* resolve([tenant, tenant]).pipe(Effect.flip)).code).toBe('INVALID_DATA');
      const duplicate = { ...tenant, changes: [...tenant.changes, ...tenant.changes] };
      expect((yield* resolve([duplicate]).pipe(Effect.flip)).code).toBe('INVALID_DATA');
      const collision = { ...storefront, changes: tenant.changes };
      expect((yield* resolve([tenant, collision]).pipe(Effect.flip)).code).toBe('ADD_EXISTS');
      expect((yield* resolve([storefront]).pipe(Effect.flip)).code).toBe('MISSING_INHERITED_RULE');
      expect(
        (yield* resolve([{ ...storefront, changes: [{ kind: 'SUPPRESS', ruleId: 'missing' }] }]).pipe(Effect.flip))
          .code,
      ).toBe('MISSING_INHERITED_RULE');
    }),
  );

  it.effect('suppresses an inherited identity only in its language and rejects a cross-language override', () =>
    Effect.gen(function* lexiconFixture() {
      const both = {
        ...tenant,
        changes: [...tenant.changes, { kind: 'ADD', rule: english }],
      } as const;
      const suppression = {
        ...storefront,
        changes: [{ kind: 'SUPPRESS', ruleId: english.ruleId }],
      } as const;
      expect(yield* resolve([both, suppression])).toMatchObject([{ ruleId: television.ruleId }]);
      expect(yield* resolve([both, suppression], [], { ...scope, languageTag: 'en' })).toStrictEqual([]);
      const override = {
        ...storefront,
        changes: [{ kind: 'OVERRIDE', rule: { ...english, revision: '2', ruleId: television.ruleId } }],
      } as const;
      expect((yield* resolve([both, override]).pipe(Effect.flip)).code).toBe('LOCALE_MISMATCH');
    }),
  );

  it.effect('keeps exact actual locale and has no CS to EN fallback or translation rule', () =>
    Effect.gen(function* lexiconFixture() {
      const layers = [
        {
          changes: [
            { kind: 'ADD', rule: television },
            { kind: 'ADD', rule: english },
          ],
          kind: 'TENANT',
        },
      ] as const;
      expect(yield* resolve(layers)).toMatchObject([{ languageTag: 'cs', to: ['televizor'] }]);
      expect(yield* resolve(layers, [], { ...scope, languageTag: 'en' })).toMatchObject([
        { languageTag: 'en', to: ['television'] },
      ]);
      expect(yield* resolve(layers, [], { ...scope, languageTag: 'cs-CZ' })).toStrictEqual([]);
      expect(Result.isFailure(decodeRule({ ...television, targetLanguageTag: 'en' }))).toBe(true);
      expect(Result.isFailure(decodeRule({ ...television, languageTag: 'de' }))).toBe(true);
      const mismatched = {
        changes: [{ kind: 'ADD', rule: english }],
        kind: 'TENANT_LOCALE',
        languageTag: 'cs',
      } as const;
      expect((yield* resolve([mismatched]).pipe(Effect.flip)).code).toBe('LOCALE_MISMATCH');
    }),
  );
});

describe('lexicon admission', () => {
  it.effect('preserves original phrases, revisions, equivalent rules and typo exceptions', () =>
    Effect.gen(function* lexiconFixture() {
      const phrase = { ...television, from: 'mobilní telefon', to: ['smartphone'] } as const;
      expect(yield* validate([phrase, sofa, exception])).toStrictEqual([phrase, sofa, exception]);
      expect(yield* validate([english, television])).toHaveLength(2);
    }),
  );

  it.effect('rejects chains, cycles and phrase-embedded chains, while permitting one equivalent edge', () =>
    Effect.gen(function* lexiconFixture() {
      yield* rejects([television, { ...television, from: 'televizor', ruleId: 'second', to: ['obrazovka'] }], 'CHAIN');
      yield* rejects([television, { ...television, from: 'televizor', ruleId: 'second', to: ['TV'] }], 'CHAIN');
      yield* rejects(
        [
          { ...television, to: ['velký televizor'] },
          { ...television, from: 'televizor', ruleId: 'second', to: ['obrazovka'] },
        ],
        'CHAIN',
      );
      expect(yield* validate([sofa])).toStrictEqual([sofa]);
    }),
  );

  it.effect('rejects normalized ambiguous aliases, duplicate alternatives and duplicate exceptions', () =>
    Effect.gen(function* lexiconFixture() {
      yield* rejects(
        [television, { ...television, from: 'tv', ruleId: 'second', to: ['obrazovka'] }],
        'AMBIGUOUS_ALIAS',
      );
      yield* rejects([{ ...sofa, terms: ['gauč', 'GAUC'] }], 'AMBIGUOUS_ALIAS');
      yield* rejects([{ ...television, to: ['Televizor', 'televizor'] }], 'AMBIGUOUS_ALIAS');
      yield* rejects([exception, { ...exception, ruleId: 'other' }], 'AMBIGUOUS_ALIAS');
    }),
  );

  it.effect('rejects aliases and targets equal to a current protected code or identifier', () =>
    Effect.gen(function* lexiconFixture() {
      yield* rejects([television], 'PROTECTED_IDENTITY', {}, ['tv']);
      yield* rejects([television], 'PROTECTED_IDENTITY', {}, ['TELEVIZOR']);
      yield* rejects([{ ...television, from: 'AB-12' }], 'INVALID_TERM');
      yield* rejects([{ ...television, to: ['https://shop.example'] }], 'INVALID_TERM');
      yield* rejects([{ ...television, to: ['123'] }], 'INVALID_TERM');
    }),
  );

  it.effect('rejects fan-out, total directions, rule count and multiword phrases above capability bounds', () =>
    Effect.gen(function* lexiconFixture() {
      yield* rejects([{ ...television, to: ['televizor', 'obrazovka'] }], 'EXPANSION_BOUND', { maxAlternatives: 1 });
      yield* rejects([sofa], 'EXPANSION_BOUND', { maxDirections: 1 });
      yield* rejects([television, sofa], 'EXPANSION_BOUND', { maxRules: 1 });
      yield* rejects([{ ...television, to: ['televizní přijímač'] }], 'EXPANSION_BOUND', { maxPhraseTokens: 1 });
      yield* rejects([{ ...exception, term: 'dva termíny' }], 'EXPANSION_BOUND');
      expect(yield* validate([{ ...television, to: ['televizní přijímač'] }], { maxPhraseTokens: 2 })).toHaveLength(1);
    }),
  );

  it('strictly rejects cross-language options, unknown operations, NUL and ill-formed Unicode', () => {
    expect(Result.isFailure(decodeChange({ kind: 'TRANSLATE', rule: television }))).toBe(true);
    expect(Result.isFailure(decodeChange({ kind: 'ADD', rule: television, ruleId: 'another' }))).toBe(true);
    expect(Result.isFailure(decodeRule({ ...television, from: 'a\u0000b' }))).toBe(true);
    expect(Result.isFailure(decodeRule({ ...television, from: 'a\uD800b' }))).toBe(true);
    expect(Result.isFailure(decodeRule({ ...television, ruleId: ' padded ' }))).toBe(true);
    expect(Result.isSuccess(decodeRule({ ...television, from: '�' }))).toBe(true);
    expect(Result.isSuccess(decodeRule({ ...television, from: '\u{10400}' }))).toBe(true);
  });
});
