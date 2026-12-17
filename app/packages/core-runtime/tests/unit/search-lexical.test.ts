import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  LexicalMatchOutcomeSchema,
  LexicalScopeSchema,
  MorphologyDictionary,
} from '../../src/search/lexical/contracts.ts';
import { LexicalAnalyzerUnavailable } from '../../src/search/lexical/analyzer-unavailable.ts';
import { LexicalInvalid } from '../../src/search/lexical/invalid.ts';
import { LexicalTooComplex } from '../../src/search/lexical/too-complex.ts';
import { LexicalUnsupported } from '../../src/search/lexical/unsupported.ts';
import type {
  LexicalFieldSchema,
  LexicalMatchOutcome,
  LexicalPolicySchema,
  LexicalRequestSchema,
  LexicalSlotSchema,
  LexiconRuleSchema,
  MorphologyAnalysisSchema,
  MorphologyDictionaryPort,
  MorphologyIdentitySchema,
} from '../../src/search/lexical/contracts.ts';
import { matchLexicalQuery } from '../../src/search/lexical/match.ts';
import { prepareLexicalQuery } from '../../src/search/lexical/prepare.ts';
import {
  boundedLexicalEditDistance,
  normalizeLexicalText,
  tokenizeLexicalText,
} from '../../src/search/lexical/text.ts';

type LexicalField = typeof LexicalFieldSchema.Encoded;
type LexicalPolicy = typeof LexicalPolicySchema.Encoded;
type LexicalRequest = typeof LexicalRequestSchema.Encoded;
type LexicalScope = typeof LexicalScopeSchema.Encoded;
type LexicalSlot = typeof LexicalSlotSchema.Encoded;
type LexiconRule = typeof LexiconRuleSchema.Encoded;
type MorphologyAnalysis = typeof MorphologyAnalysisSchema.Encoded;
type MorphologyIdentity = typeof MorphologyIdentitySchema.Encoded;

const scope: Extract<LexicalScope, { consumer: 'commerce-search' }> = {
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId: 'storefront-a',
  tenantId: 'tenant-a',
};
const policy: LexicalPolicy = {
  morphology: { kind: 'disabled' },
  prefix: true,
  synonyms: true,
  typo: { exceptions: [], kind: 'enabled', long: 2, medium: 1 },
};
const dictionaryIdentity: MorphologyIdentity = {
  analyzerId: 'test-adapter',
  analyzerVersion: '1',
  dictionaryId: 'synthetic-test-only',
  dictionaryVersion: '1',
};
const morphPolicy: LexicalPolicy = {
  ...policy,
  morphology: { identity: dictionaryIdentity, kind: 'enabled' },
  prefix: false,
  typo: { kind: 'disabled' },
};

const slots = (...terms: readonly string[]): readonly [LexicalSlot, ...LexicalSlot[]] => {
  const [first = '', ...rest] = terms;
  return [
    { alternatives: [{ kind: 'token', text: first }], id: 'slot-0' },
    ...rest.map((text, index): LexicalSlot => ({
      alternatives: [{ kind: 'token', text }],
      id: `slot-${index + 1}`,
    })),
  ];
};
const request = (
  terms: readonly [LexicalSlot, ...LexicalSlot[]],
  overrides: Partial<LexicalRequest> = {},
): LexicalRequest => ({ policy, rules: [], scope, slots: terms, ...overrides });
const field = (text: string, overrides: Partial<Extract<LexicalField, { kind: 'text' }>> = {}): LexicalField => ({
  coherenceKey: 'variant-a',
  eligible: true,
  id: 'title',
  kind: 'text',
  revision: 'owner-revision-1',
  scope,
  text,
  ...overrides,
});
const directed = (
  from: string,
  to: string,
  overrides: Partial<Extract<LexiconRule, { kind: 'directed' }>> = {},
): LexiconRule => ({
  active: true,
  from,
  kind: 'directed',
  ref: `rule-${from}-${to}`,
  revision: 'rule-revision-1',
  scope,
  to: [to],
  ...overrides,
});
const search = Effect.fn('LexicalTest.search')(function* search(
  input: LexicalRequest,
  fields: readonly LexicalField[],
  dictionary?: MorphologyDictionaryPort,
) {
  const prepared = yield* prepareLexicalQuery(input);
  const matching = matchLexicalQuery(prepared, fields);
  const result = yield* dictionary === undefined
    ? matching
    : matching.pipe(Effect.provideService(MorphologyDictionary, dictionary));
  expect(Schema.is(LexicalMatchOutcomeSchema)(result)).toBe(true);
  return result;
});

// These arbitrary forms exercise the analysis port, not Czech vocabulary coverage or readiness.
const testDictionary = (): MorphologyDictionaryPort => ({
  analyze: ({ normalizedSurface }) => {
    const forms = new Map([
      ['formaa', 'test-lexeme-a:noun'],
      ['formab', 'test-lexeme-a:noun'],
      ['formac', 'test-lexeme-c:noun'],
    ]);
    const lexemeId = forms.get(normalizedSurface);
    const result: MorphologyAnalysis =
      lexemeId === undefined ? { kind: 'unknown' } : { kind: 'attested', lexemeIds: [lexemeId] };
    return Effect.succeed(result);
  },
  readiness: { identity: dictionaryIdentity, kind: 'ready' },
});

it('folds only search representations and retains original token surfaces and UTF-16 spans', () => {
  expect(normalizeLexicalText('DĚTSKÝ ŽIDLE')).toBe('detsky zidle');
  expect(tokenizeLexicalText('  Židle\tSTŮL  ')).toEqual([
    { end: 7, expandable: true, normalized: 'zidle', start: 2, surface: 'Židle' },
    { end: 12, expandable: true, normalized: 'stul', start: 8, surface: 'STŮL' },
  ]);
  expect(tokenizeLexicalText('AB-12 0012 https://example.test/x').map(({ expandable }) => expandable)).toEqual([
    false,
    false,
    false,
  ]);
});

/** The evidence kinds of the first path, or `no_match`. */
const kinds = (outcome: LexicalMatchOutcome) =>
  outcome.kind === 'matched' ? outcome.paths[0].evidence.map(({ kind }) => kind) : outcome.kind;

it.effect('requires every slot, permits arbitrary token order and reports direct versus word-prefix truthfully', () =>
  Effect.gen(function* requireEverySlot() {
    const result = yield* search(request(slots('STEN', 'drzak')), [field('Držák   na\nstěnu')]);
    expect(result.kind).toBe('matched');
    if (result.kind === 'matched') {
      expect(result.paths[0].evidence.map(({ kind }) => kind)).toEqual(['prefix', 'direct']);
      expect(result.paths[0].evidence.map(({ slotIds }) => slotIds)).toEqual([['slot-0'], ['slot-1']]);
      expect(result.paths[0].evidence[0].tokens[0].matched).toBe('stěnu');
      expect(result.paths[0].evidence[0].sourceRevision).toBe('owner-revision-1');
    }
    expect(yield* search(request(slots('sten', 'chybi')), [field('Držák na stěnu')])).toEqual({ kind: 'no_match' });
    expect(yield* search(request(slots('zak')), [field('držák')])).toEqual({ kind: 'no_match' });
    // A code is found while it is typed: a mixed, a letter and a number prefix start it, in any case. A connector is
    // part of the code, as in exact code lookup; a code-like prefix never starts a word.
    const order = [field('Objednávka KVX2025-0001')];
    expect(kinds(yield* search(request(slots('Kvx20')), order))).toEqual(['prefix']);
    expect(kinds(yield* search(request(slots('kvx')), order))).toEqual(['prefix']);
    expect(kinds(yield* search(request(slots('2025')), [field('Faktura 2025-0001')]))).toEqual(['prefix']);
    expect(kinds(yield* search(request(slots('KVX-20')), [field('KVX-2025')]))).toEqual(['prefix']);
    expect(kinds(yield* search(request(slots('KVX-20')), order))).toBe('no_match');
    expect(kinds(yield* search(request(slots('kvx20')), [field('KVX-2025')]))).toBe('no_match');
    expect(kinds(yield* search(request(slots('obj20')), order))).toBe('no_match');
    expect(yield* search(request(slots('chair', 'and', 'table')), [field('chair table')])).toEqual({
      kind: 'no_match',
    });
  }),
);

it.effect('honors explicit slot alternatives without making different mandatory slots optional', () =>
  Effect.gen(function* honorExplicitAlternatives() {
    const alternatives: readonly [LexicalSlot, ...LexicalSlot[]] = [
      {
        alternatives: [
          { kind: 'token', text: 'chair' },
          { kind: 'token', text: 'stool' },
        ],
        id: 'seat',
      },
      { alternatives: [{ kind: 'token', text: 'wood' }], id: 'material' },
    ];
    expect((yield* search(request(alternatives), [field('wood stool')])).kind).toBe('matched');
    expect(yield* search(request(alternatives), [field('stool')])).toEqual({ kind: 'no_match' });
    expect(yield* search(request(slots('drz'), { policy: { ...policy, prefix: false } }), [field('držák')])).toEqual({
      kind: 'no_match',
    });
  }),
);

it.effect('keeps phrase order and adjacency within one safe field', () =>
  Effect.gen(function* preservePhraseAdjacency() {
    const input = request([{ alternatives: [{ kind: 'phrase', text: 'mobilní telefon' }], id: 'phrase' }]);
    expect((yield* search(input, [field('nový mobilni telefon')])).kind).toBe('matched');
    expect(yield* search(input, [field('telefon mobilní')])).toEqual({ kind: 'no_match' });
    expect(yield* search(input, [field('mobilní nový telefon')])).toEqual({ kind: 'no_match' });
    expect(yield* search(input, [field('mobilní'), field('telefon', { id: 'description' })])).toEqual({
      kind: 'no_match',
    });
  }),
);

it.effect('never combines mutually exclusive Variant paths, but can match fields of one coherent path', () =>
  Effect.gen(function* preserveVariantCoherence() {
    const input = request(slots('black', 'large'));
    expect(
      yield* search(input, [
        field('black small'),
        field('white large', { coherenceKey: 'variant-b', id: 'variant-b' }),
      ]),
    ).toEqual({ kind: 'no_match' });
    const result = yield* search(input, [field('black'), field('large', { id: 'size' })]);
    expect(result.kind).toBe('matched');
    if (result.kind === 'matched') {
      expect(result.paths[0].evidence.map(({ fieldId }) => fieldId)).toEqual(['title', 'size']);
      expect(result.paths[0].coherenceKey).toBe('variant-a');
    }
  }),
);

it.effect('preserves independent safe matching paths instead of creating one fictitious Variant', () =>
  Effect.gen(function* preserveIndependentPaths() {
    const result = yield* search(request(slots('chair')), [
      field('chair', { coherenceKey: 'variant-b' }),
      field('chair'),
    ]);
    expect(result.kind).toBe('matched');
    if (result.kind === 'matched') {
      expect(result.paths.map(({ coherenceKey }) => coherenceKey)).toEqual(['variant-a', 'variant-b']);
    }
  }),
);

it.effect('rejects identity fields from lexical matching, including exact-looking text', () =>
  Effect.gen(function* excludeTypedIdentityFields() {
    const identityKinds: Extract<LexicalField, { kind: 'identity' }>['identityKind'][] = [
      'code',
      'identifier',
      'url',
      'facet',
      'unit',
      'quantity',
    ];
    for (const identityKind of identityKinds) {
      const identity: LexicalField = {
        coherenceKey: 'variant-a',
        id: 'typed-owner-fact',
        identityKind,
        kind: 'identity',
        revision: '1',
        scope,
        value: 'držák',
      };
      expect(yield* search(request(slots('drzak')), [identity])).toEqual({ kind: 'no_match' });
    }
    expect(yield* search(request(slots('AB12')), [field('AB-12')])).toEqual({ kind: 'no_match' });
    expect(yield* search(request(slots('0012')), [field('12')])).toEqual({ kind: 'no_match' });
    const ordinary = yield* search(request(slots('ab-12')), [field('AB-12')]);
    expect(ordinary.kind).toBe('matched');
    if (ordinary.kind === 'matched') {
      expect(ordinary.paths[0].evidence[0].kind).toBe('direct');
    }
  }),
);

it.effect('gates tenant, Storefront, actual language and field eligibility before dictionary use or token bounds', () =>
  Effect.gen(function* gateFieldsBeforeAnalysis() {
    const unavailable: MorphologyDictionaryPort = {
      analyze: () => Effect.fail(new LexicalAnalyzerUnavailable({ code: 'analysis' })),
      readiness: { identity: dictionaryIdentity, kind: 'ready' },
    };
    const input = request(slots('formaa'), { policy: morphPolicy });
    const hidden = [
      field('formab', { eligible: false }),
      field('formab', { scope: { ...scope, tenantId: 'tenant-b' } }),
      field('formab', { scope: { ...scope, storefrontId: 'storefront-b' } }),
      field('formab', { scope: { ...scope, actualLanguage: 'en' } }),
      field('x'.repeat(200), { eligible: false }),
    ];
    expect(yield* search(input, hidden, unavailable)).toEqual({ kind: 'no_match' });
    const failure = yield* Effect.flip(search(input, [field('formab')], unavailable));
    expect(Schema.is(LexicalAnalyzerUnavailable)(failure)).toBe(true);
  }),
);

it.effect('admits internal search without a fictitious Storefront or mandatory morphology for proper names', () =>
  Effect.gen(function* admitInternalSearch() {
    const internalScope: Extract<LexicalScope, { consumer: 'ontos-search' }> = {
      actualLanguage: 'cs',
      consumer: 'ontos-search',
      consumerScope: 'party.registry.search.parties',
      tenantId: 'tenant-a',
    };
    const result = yield* search(request(slots('Jan', 'Novak'), { scope: internalScope }), [
      field('Novák Jan', { scope: internalScope }),
    ]);
    expect(result.kind).toBe('matched');
    if (result.kind === 'matched') {
      expect(result.paths[0].evidence.map(({ kind }) => kind)).toEqual(['direct', 'direct']);
    }
    expect(
      Schema.is(LexicalScopeSchema)({
        actualLanguage: 'cs',
        storefrontId: 'storefront-a',
        tenantId: 'tenant-a',
      }),
    ).toBe(false);
  }),
);

it.effect(
  'rejects other consumers, legal entities and internal purposes before tokenization or dictionary analysis',
  () =>
    Effect.gen(function* isolateInternalMaterialScope() {
      const internalScope: Extract<LexicalScope, { consumer: 'ontos-search' }> = {
        actualLanguage: 'cs',
        consumer: 'ontos-search',
        consumerScope: 'party.registry.search.parties',
        legalEntityId: '10000000-0000-4000-8000-000000000001',
        tenantId: 'tenant-a',
      };
      const unavailable: MorphologyDictionaryPort = {
        analyze: () => Effect.fail(new LexicalAnalyzerUnavailable({ code: 'analysis' })),
        readiness: { identity: dictionaryIdentity, kind: 'ready' },
      };
      const query = request(slots('formaa'), { policy: morphPolicy, scope: internalScope });
      const otherScope: LexicalScope[] = [
        scope,
        { ...internalScope, consumerScope: 'party.registry.search.counterparties' },
        { ...internalScope, legalEntityId: '10000000-0000-4000-8000-000000000002' },
        {
          actualLanguage: 'cs',
          consumer: 'ontos-search',
          consumerScope: internalScope.consumerScope,
          tenantId: internalScope.tenantId,
        },
      ];
      expect(
        yield* search(
          query,
          otherScope.map((candidateScope) => field('formab', { scope: candidateScope })),
          unavailable,
        ),
      ).toEqual({
        kind: 'no_match',
      });
      expect(
        yield* search(
          query,
          [field('x'.repeat(200), { scope: { ...internalScope, consumerScope: 'other.registered.purpose' } })],
          unavailable,
        ),
      ).toEqual({ kind: 'no_match' });
      const failure = yield* Effect.flip(search(query, [field('formab', { scope: internalScope })], unavailable));
      expect(Schema.is(LexicalAnalyzerUnavailable)(failure)).toBe(true);
      const tenantWide: Extract<LexicalScope, { consumer: 'ontos-search' }> = {
        actualLanguage: 'cs',
        consumer: 'ontos-search',
        consumerScope: internalScope.consumerScope,
        tenantId: internalScope.tenantId,
      };
      expect(
        yield* search(
          request(slots('formaa'), { policy: morphPolicy, scope: tenantWide }),
          [field('formab', { scope: internalScope })],
          unavailable,
        ),
      ).toEqual({ kind: 'no_match' });
      expect(
        yield* search(
          request(slots('formaa'), { policy: morphPolicy }),
          [field('formab', { scope: internalScope })],
          unavailable,
        ),
      ).toEqual({ kind: 'no_match' });
    }),
);

it.effect('isolates internal Lexicon rules by the same exact consumer and material scope as fields', () =>
  Effect.gen(function* isolateInternalLexiconScope() {
    const internalScope: Extract<LexicalScope, { consumer: 'ontos-search' }> = {
      actualLanguage: 'cs',
      consumer: 'ontos-search',
      consumerScope: 'registered.internal.search',
      legalEntityId: '10000000-0000-4000-8000-000000000001',
      tenantId: 'tenant-a',
    };
    const ownerField = field('bravo', { scope: internalScope });
    const foreignRules = [
      directed('alpha', 'bravo'),
      directed('alpha', 'bravo', { scope: { ...internalScope, consumerScope: 'other.registered.search' } }),
      directed('alpha', 'bravo', {
        scope: { ...internalScope, legalEntityId: '10000000-0000-4000-8000-000000000002' },
      }),
    ];
    expect(yield* search(request(slots('alpha'), { rules: foreignRules, scope: internalScope }), [ownerField])).toEqual(
      { kind: 'no_match' },
    );
    const matching = yield* search(
      request(slots('alpha'), { rules: [directed('alpha', 'bravo', { scope: internalScope })], scope: internalScope }),
      [ownerField],
    );
    expect(matching.kind).toBe('matched');
    if (matching.kind === 'matched') {
      expect(matching.paths[0].evidence[0].kind).toBe('synonym');
    }
  }),
);

it.effect('supports conservative query-length typo budgets, including adjacent transposition', () =>
  Effect.gen(function* honorTypoBudgets() {
    const noPrefix = { ...policy, prefix: false };
    for (const [query, candidate, matched] of [
      ['blur', 'blue', false],
      ['phnoe', 'phone', true],
      ['drzaj', 'držák', true],
      ['table', 'tabl', true],
      ['abcdefgh', 'abxdxfgh', false],
      ['abcdefghi', 'abxdxfghi', true],
    ] satisfies readonly (readonly [string, string, boolean])[]) {
      const result = yield* search(request(slots(query), { policy: noPrefix }), [field(candidate)]);
      expect(result.kind === 'matched').toBe(matched);
      if (result.kind === 'matched') {
        expect(result.paths[0].evidence[0].kind).toBe('typo');
      }
    }
    expect(boundedLexicalEditDistance('phnoe', 'phone', 1)).toBe(1);
    expect(boundedLexicalEditDistance('abcdefghi', 'abxdxfghi', 2)).toBe(2);
    expect(boundedLexicalEditDistance('abcdefgh', 'abxdxfgh', 1)).toBeUndefined();
  }),
);

it.effect('honors typo disable, stricter budgets and folded per-term exceptions', () =>
  Effect.gen(function* honorTypoExceptions() {
    for (const typo of [
      { kind: 'disabled' },
      { exceptions: [], kind: 'enabled', long: 0, medium: 0 },
      { exceptions: ['PHNOE'], kind: 'enabled', long: 2, medium: 1 },
      { exceptions: ['phone'], kind: 'enabled', long: 2, medium: 1 },
    ] satisfies LexicalPolicy['typo'][]) {
      expect(yield* search(request(slots('phnoe'), { policy: { ...policy, typo } }), [field('phone')])).toEqual({
        kind: 'no_match',
      });
    }
  }),
);

it.effect('withholds typo matching on a field that does not admit it, keeping its direct and prefix matches', () =>
  Effect.gen(function* honorFieldTypoEligibility() {
    const closed = { typo: false } as const;
    expect(yield* search(request(slots('phnoe')), [field('phone', closed)])).toEqual({ kind: 'no_match' });
    const typo = yield* search(request(slots('phnoe')), [field('phone', closed), field('phone', { id: 'open' })]);
    expect(typo.kind === 'matched' ? typo.paths[0].evidence.map(({ fieldId, kind }) => [fieldId, kind]) : []).toEqual([
      ['open', 'typo'],
    ]);
    for (const query of ['phone', 'pho']) {
      const direct = yield* search(request(slots(query)), [field('phone', closed)]);
      expect(direct.kind).toBe('matched');
    }
  }),
);

it.effect('applies directed synonyms once, preserves direction, and reports the active Rule revision', () =>
  Effect.gen(function* honorDirectedRules() {
    const rules = [directed('sofa', 'couch')];
    const result = yield* search(request(slots('sofa'), { rules }), [field('couch')]);
    expect(result.kind).toBe('matched');
    if (result.kind === 'matched') {
      expect(result.paths[0].evidence[0]).toMatchObject({
        kind: 'synonym',
        ruleRef: 'rule-sofa-couch',
        ruleRevision: 'rule-revision-1',
        slotIds: ['slot-0'],
      });
    }
    expect(yield* search(request(slots('couch'), { rules }), [field('sofa')])).toEqual({ kind: 'no_match' });
    expect(yield* search(request(slots('sofa')), [field('couch')])).toEqual({ kind: 'no_match' });
  }),
);

it.effect('uses equivalent rules in both directions and isolates inactive, disabled and other-scope rules', () =>
  Effect.gen(function* isolateEquivalentRules() {
    const equivalent: LexiconRule = {
      active: true,
      kind: 'equivalent',
      ref: 'seat-rule',
      revision: '1',
      scope,
      terms: ['sofa', 'couch'],
    };
    expect((yield* search(request(slots('couch'), { rules: [equivalent] }), [field('sofa')])).kind).toBe('matched');
    for (const rules of [
      [directed('sofa', 'couch', { active: false })],
      [directed('sofa', 'couch', { scope: { ...scope, tenantId: 'tenant-b' } })],
      [directed('sofa', 'couch', { scope: { ...scope, storefrontId: 'storefront-b' } })],
      [directed('sofa', 'couch', { scope: { ...scope, actualLanguage: 'en' } })],
    ]) {
      expect(yield* search(request(slots('sofa'), { rules }), [field('couch')])).toEqual({ kind: 'no_match' });
    }
    expect(
      yield* search(request(slots('sofa'), { policy: { ...policy, synonyms: false }, rules: [equivalent] }), [
        field('couch'),
      ]),
    ).toEqual({ kind: 'no_match' });
  }),
);

it.effect('replaces a complete multiword source while retaining every other AND slot', () =>
  Effect.gen(function* retainMultiwordAndSlots() {
    const rules = [directed('mobilní telefon', 'smartphone')];
    const input = request(slots('mobilni', 'telefon', 'kryt'), { rules });
    const result = yield* search(input, [field('kryt pro smartphone')]);
    expect(result.kind).toBe('matched');
    if (result.kind === 'matched') {
      expect(result.paths[0].evidence.map(({ slotIds }) => slotIds)).toEqual([['slot-0', 'slot-1'], ['slot-2']]);
      expect(result.paths[0].evidence[0].kind).toBe('synonym');
    }
    expect(yield* search(input, [field('smartphone')])).toEqual({ kind: 'no_match' });
    expect(yield* search(request(slots('telefon', 'mobilni'), { rules }), [field('smartphone')])).toEqual({
      kind: 'no_match',
    });
    const phrase = request([{ alternatives: [{ kind: 'phrase', text: 'mobilní telefon' }], id: 'phone' }], { rules });
    expect((yield* search(phrase, [field('smartphone')])).kind).toBe('matched');
  }),
);

it.effect('keeps multiword synonym targets contiguous and within one coherent field', () =>
  Effect.gen(function* preserveSynonymPhraseAdjacency() {
    const input = request(slots('smartphone'), { rules: [directed('smartphone', 'mobilní telefon')] });
    expect((yield* search(input, [field('mobilní telefon')])).kind).toBe('matched');
    expect(yield* search(input, [field('mobilní nový telefon')])).toEqual({ kind: 'no_match' });
    expect(yield* search(input, [field('mobilní'), field('telefon', { id: 'other' })])).toEqual({ kind: 'no_match' });
  }),
);

it.effect('never chains synonyms or expands a typo into a synonym or morphological alternative', () =>
  Effect.gen(function* rejectExpansionChains() {
    const rules = [directed('alpha', 'bravo'), directed('bravo', 'charlie')];
    expect(yield* search(request(slots('alpha'), { rules }), [field('charlie')])).toEqual({ kind: 'no_match' });
    expect(yield* search(request(slots('alphx'), { rules }), [field('bravo')])).toEqual({ kind: 'no_match' });
    expect(yield* search(request(slots('tv'), { rules: [directed('tv', 'televizor')] }), [field('televizox')])).toEqual(
      { kind: 'no_match' },
    );
    const input = request(slots('formax'), {
      policy: { ...morphPolicy, typo: policy.typo },
      rules: [directed('formaa', 'bravo')],
    });
    expect(yield* search(input, [field('bravo')], testDictionary())).toEqual({ kind: 'no_match' });
  }),
);

it.effect('requires attested shared lexeme identity, preserves morphology provenance and spends no typo budget', () =>
  Effect.gen(function* requireAttestedLexemes() {
    const result = yield* search(
      request(slots('formaa'), { policy: morphPolicy }),
      [field('formab')],
      testDictionary(),
    );
    expect(result.kind).toBe('matched');
    if (result.kind === 'matched') {
      expect(result.paths[0].evidence[0]).toMatchObject({
        kind: 'morphology',
        tokens: [
          {
            dictionary: dictionaryIdentity,
            kind: 'morphology',
            lexemeId: 'test-lexeme-a:noun',
            matched: 'formab',
            query: 'formaa',
          },
        ],
      });
    }
    expect(
      yield* search(request(slots('formaa'), { policy: morphPolicy }), [field('formac')], testDictionary()),
    ).toEqual({ kind: 'no_match' });
    expect(
      yield* search(request(slots('dreveny'), { policy: morphPolicy }), [field('dřevo')], testDictionary()),
    ).toEqual({ kind: 'no_match' });
  }),
);

it.effect(
  'permits one approved synonym target to match a dictionary-attested form without relabeling it morphology',
  () =>
    Effect.gen(function* preserveSynonymMorphologyReason() {
      const input = request(slots('tv'), { policy: morphPolicy, rules: [directed('tv', 'formaa')] });
      const result = yield* search(input, [field('formab')], testDictionary());
      expect(result.kind).toBe('matched');
      if (result.kind === 'matched') {
        expect(result.paths[0].evidence[0].kind).toBe('synonym');
        expect(result.paths[0].evidence[0].tokens[0].kind).toBe('morphology');
      }
      expect(yield* search(request(slots('tv'), { policy: morphPolicy }), [field('formab')], testDictionary())).toEqual(
        { kind: 'no_match' },
      );
    }),
);

it.effect(
  'selects direct evidence over an available approximate reason and never labels a mixed phrase pure morphology',
  () =>
    Effect.gen(function* preferTruthfulDirectEvidence() {
      const input = request(slots('formaa'), { policy: morphPolicy, rules: [directed('formaa', 'formac')] });
      const result = yield* search(input, [field('formab'), field('formaa', { id: 'exact' })], testDictionary());
      expect(result.kind).toBe('matched');
      if (result.kind === 'matched') {
        expect(result.paths[0].evidence[0].kind).toBe('direct');
        expect(result.paths[0].evidence[0].fieldId).toBe('exact');
      }
      const phrase = request([{ alternatives: [{ kind: 'phrase', text: 'formaa phnoe' }], id: 'mixed' }], {
        policy: { ...morphPolicy, typo: policy.typo },
      });
      const mixed = yield* search(phrase, [field('formab phone')], testDictionary());
      expect(mixed.kind).toBe('matched');
      if (mixed.kind === 'matched') {
        expect(mixed.paths[0].evidence[0].kind).toBe('typo');
        expect(mixed.paths[0].evidence[0].tokens.map(({ kind }) => kind)).toEqual(['morphology', 'typo']);
      }
    }),
);

it.effect('does not claim CS analyzer readiness without a ready and exactly compatible real adapter', () =>
  Effect.gen(function* requireCompatibleDictionary() {
    const input = request(slots('formaa'), { policy: morphPolicy });
    const prepared = yield* prepareLexicalQuery(input);
    expect((yield* Effect.flip(matchLexicalQuery(prepared, [field('formab')]))).code).toBe('missing-dictionary');
    const unavailable: MorphologyDictionaryPort = {
      analyze: () => Effect.succeed({ kind: 'unknown' }),
      readiness: { kind: 'unavailable', reason: 'No production dictionary installed' },
    };
    expect(
      (yield* Effect.flip(
        matchLexicalQuery(prepared, [field('formab')]).pipe(Effect.provideService(MorphologyDictionary, unavailable)),
      )).code,
    ).toBe('missing-dictionary');
    const incompatible: MorphologyDictionaryPort = {
      ...testDictionary(),
      readiness: { identity: { ...dictionaryIdentity, dictionaryVersion: 'other' }, kind: 'ready' },
    };
    expect(
      (yield* Effect.flip(
        matchLexicalQuery(prepared, [field('formab')]).pipe(Effect.provideService(MorphologyDictionary, incompatible)),
      )).code,
    ).toBe('identity');
    expect(
      Schema.is(LexicalUnsupported)(
        yield* Effect.flip(prepareLexicalQuery({ ...input, scope: { ...scope, actualLanguage: 'en' } })),
      ),
    ).toBe(true);
    const malformed: MorphologyDictionaryPort = {
      analyze: () => {
        const analysis: MorphologyAnalysis = { kind: 'attested', lexemeIds: [''] };
        return Effect.succeed(analysis);
      },
      readiness: { identity: dictionaryIdentity, kind: 'ready' },
    };
    expect((yield* Effect.flip(search(input, [field('formab')], malformed))).code).toBe('analysis');
  }),
);

it.effect('keeps EN direct and typo behavior without calling or implicitly enabling CS morphology', () =>
  Effect.gen(function* keepEnglishBaseline() {
    const enScope: LexicalScope = { ...scope, actualLanguage: 'en' };
    const result = yield* search(request(slots('phnoe'), { scope: enScope }), [field('phone', { scope: enScope })]);
    expect(result.kind).toBe('matched');
    if (result.kind === 'matched') {
      expect(result.paths[0].evidence[0].kind).toBe('typo');
    }
  }),
);

it.effect(
  'rejects invalid slots, fuzzy identifier aliases and excessive lexical work instead of returning false zero',
  () =>
    Effect.gen(function* rejectInvalidAndComplexQueries() {
      for (const input of [
        request(slots('')),
        request(slots('\u0301')),
        request([{ alternatives: [{ kind: 'token', text: 'two words' }], id: 'bad-token' }]),
        request([
          { alternatives: [{ kind: 'token', text: 'one' }], id: 'same' },
          { alternatives: [{ kind: 'token', text: 'two' }], id: 'same' },
        ]),
        request(slots('alpha'), { rules: [directed('alpha', 'AB-12')] }),
      ]) {
        expect(Schema.is(LexicalInvalid)(yield* Effect.flip(prepareLexicalQuery(input)))).toBe(true);
      }
      expect(
        Schema.is(LexicalTooComplex)(yield* Effect.flip(prepareLexicalQuery(request(slots('x'.repeat(129)))))),
      ).toBe(true);
      const prepared = yield* prepareLexicalQuery(request(slots('word')));
      const failure = yield* Effect.flip(matchLexicalQuery(prepared, [field('word '.repeat(4097))]));
      // This field exceeds the boundary's size bound as well as its token work bound.
      expect(Schema.is(LexicalInvalid)(failure)).toBe(true);
      const tokenFailure = yield* Effect.flip(matchLexicalQuery(prepared, [field('a '.repeat(4097))]));
      expect(Schema.is(LexicalTooComplex)(tokenFailure)).toBe(true);
      const rules = Array.from({ length: 128 }, (_, index) =>
        directed('alpha', 'bravo', { ref: `rule-${index}`, to: ['bravo', 'charlie', 'delta', 'echo', 'foxtrot'] }),
      );
      expect(
        Schema.is(LexicalTooComplex)(yield* Effect.flip(prepareLexicalQuery(request(slots('alpha'), { rules })))),
      ).toBe(true);
    }),
);

it.effect('resolves dictionary readiness in the matching Context rather than retaining preparation services', () =>
  Effect.gen(function* resolveExecutionDictionary() {
    const input = request(slots('formaa'), { policy: morphPolicy });
    const prepared = yield* prepareLexicalQuery(input).pipe(
      Effect.provideService(MorphologyDictionary, testDictionary()),
    );
    expect((yield* Effect.flip(matchLexicalQuery(prepared, [field('formab')]))).code).toBe('missing-dictionary');
    const incompatible: MorphologyDictionaryPort = {
      ...testDictionary(),
      readiness: { identity: { ...dictionaryIdentity, dictionaryVersion: 'new-version' }, kind: 'ready' },
    };
    expect(
      (yield* Effect.flip(
        matchLexicalQuery(prepared, [field('formab')]).pipe(Effect.provideService(MorphologyDictionary, incompatible)),
      )).code,
    ).toBe('identity');
    expect(
      (yield* matchLexicalQuery(prepared, [field('formab')]).pipe(
        Effect.provideService(MorphologyDictionary, testDictionary()),
      )).kind,
    ).toBe('matched');
  }),
);

it.effect('preserves typed dictionary adapter failures and their original causes', () =>
  Effect.gen(function* preserveAdapterErrors() {
    for (const code of ['missing-dictionary', 'identity', 'analysis'] as const) {
      const failure = new LexicalAnalyzerUnavailable({ cause: { adapter: 'original' }, code });
      const dictionary: MorphologyDictionaryPort = {
        ...testDictionary(),
        analyze: () => Effect.fail(failure),
      };
      expect(
        yield* Effect.flip(search(request(slots('formaa'), { policy: morphPolicy }), [field('formab')], dictionary)),
      ).toBe(failure);
    }
  }),
);
