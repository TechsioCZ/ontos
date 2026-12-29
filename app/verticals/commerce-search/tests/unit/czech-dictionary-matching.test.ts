import { NodeServices } from '@effect/platform-node';
import { MorphologyDictionary, MorphologyIdentitySchema } from '@app/core-runtime/search/lexical/contracts';
import type {
  LexicalMatchOutcome,
  MorphologyDictionaryPort,
  MorphologyIdentity,
} from '@app/core-runtime/search/lexical/contracts';
import { matchLexicalQuery } from '@app/core-runtime/search/lexical/match';
import {
  CzechMorphologyDictionaryLive,
  csMorphologyDictionary,
  loadCsMorphologyLexicons,
} from '@app/core-runtime/search/lexical/morphology/live';
import { prepareLexicalQuery } from '@app/core-runtime/search/lexical/prepare';
import { describe, expect, it } from 'effect-rstest';
import { Effect, Schema } from 'effect';

import { csLexiconFixtureData } from '../../../../packages/core-runtime/tests/support/cs-lexicon-fixture.ts';
import { commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import {
  LEXICON_PARSE_OPTIONS,
  LexiconRuleSchema,
  resolveEffectiveLexicon,
} from '../../src/configuration/lexicon/rules.ts';
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { ConfigurationScopeSchema } from '../../src/configuration/policy/schema.ts';
import { planLexical } from '../../src/query/lexical-plan.ts';
import type { LexicalConfiguration } from '../../src/query/lexical-plan.ts';

const scopeFor = (languageTag: string, storefrontAppId = 'kitchen-shop') =>
  Schema.decodeUnknownSync(
    ConfigurationScopeSchema,
    LEXICON_PARSE_OPTIONS,
  )({
    languageTag,
    storefrontAppId,
    tenantId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  });
const rule = Schema.decodeUnknownSync(LexiconRuleSchema, LEXICON_PARSE_OPTIONS);
const rules: readonly ReturnType<typeof rule>[] = [];
const protectedIdentityTerms: readonly string[] = [];
const cfg: LexicalConfiguration = {
  lexicon: rules,
  options: { ...discoveryDefaultsV1.options, typoEnabled: false, wordPrefixEnabled: false },
  protectedIdentityTerms,
  scope: scopeFor('cs'),
};

interface DictionarySource {
  readonly identity: MorphologyIdentity;
  readonly port: MorphologyDictionaryPort;
}

const effectiveStaffRules = (storefrontAppId: string) =>
  Effect.gen(function* resolveStaffRules() {
    const television = {
      from: 'TV',
      kind: 'ONE_WAY',
      languageTag: 'cs',
      revision: '1',
      ruleId: 'television',
      to: ['televizor'],
    } as const;
    const tenant = {
      changes: [{ kind: 'ADD', rule: television }],
      kind: 'TENANT',
    } as const;
    const storefront = {
      changes: [{ kind: 'OVERRIDE', rule: { ...television, revision: '2', to: ['obrazovka'] } }],
      kind: 'STOREFRONT',
      storefrontAppId: 'kitchen-shop',
    } as const;
    const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const scope = { languageTag: 'cs', storefrontAppId, tenantId };
    return yield* resolveEffectiveLexicon({ layers: [tenant, storefront], retiredRuleIds: [], scope });
  });

const fixture = Effect.gen(function* loadFixture() {
  const data = yield* csLexiconFixtureData;
  const port = csMorphologyDictionary(yield* loadCsMorphologyLexicons([data]));
  expect(port.readiness.kind).toBe('ready');
  if (port.readiness.kind !== 'ready') {
    return yield* Effect.die('Expected a ready Czech morphology dictionary');
  }
  return {
    identity: yield* Schema.decodeUnknownEffect(MorphologyIdentitySchema)(port.readiness.identity),
    port,
  };
});

const search = <SourceRequirements, SourceError>(
  query: string,
  config: LexicalConfiguration,
  title: string,
  source: Effect.Effect<DictionarySource, SourceError, SourceRequirements>,
) =>
  Effect.gen(function* searchTitle() {
    const { identity, port } = yield* source;
    const analyzer = { capability: commerceSearchCapabilityStates['morphology.cs'], identity };
    const plan = yield* planLexical(query, config, analyzer);
    expect(plan.kind).toBe('lexical');
    if (plan.kind !== 'lexical') {
      return yield* Effect.die('Expected a lexical plan');
    }
    const prepared = yield* prepareLexicalQuery(plan.request);
    const outcome = yield* matchLexicalQuery(prepared, [
      {
        coherenceKey: 'variant-a',
        eligible: true,
        id: 'title',
        kind: 'text',
        revision: 'r1',
        scope: plan.request.scope,
        text: title,
      },
    ]).pipe(Effect.provideService(MorphologyDictionary, port));
    return { identity, outcome };
  });

const matched = (outcome: LexicalMatchOutcome) =>
  Effect.gen(function* matchedOutcome() {
    expect(outcome.kind).toBe('matched');
    if (outcome.kind !== 'matched') {
      return yield* Effect.die('Expected a matched outcome');
    }
    return outcome;
  });

it.layer(NodeServices.layer)('Czech dictionary matching', (suite) => {
  suite.effect('matches an inflected query through a dictionary form in the title', () =>
    Effect.gen(function* matchesInflection() {
      const { identity, outcome } = yield* search('lampami', cfg, 'Stolní lampa', fixture);
      const { paths } = yield* matched(outcome);
      expect(paths[0]?.evidence[0]).toMatchObject({
        kind: 'morphology',
        tokens: [
          {
            dictionary: identity,
            kind: 'morphology',
            lexemeId: 'lampa:noun:1',
            matched: 'lampa',
            query: 'lampami',
          },
        ],
      });
    }),
  );

  suite.effect('does not match the inflected query when morphology is disabled', () =>
    Effect.gen(function* disablesMorphology() {
      const { outcome } = yield* search(
        'lampami',
        { ...cfg, options: { ...cfg.options, morphologyEnabled: false } },
        'Stolní lampa',
        fixture,
      );
      expect(outcome).toEqual({ kind: 'no_match' });
    }),
  );

  suite.effect('matches a lemma that only the Wiktionary supplement supplies', () =>
    Effect.gen(function* matchesSupplementLemma() {
      const { identity, outcome } = yield* search('pohovky', cfg, 'Rozkládací pohovka', fixture);
      const { paths } = yield* matched(outcome);
      expect(paths[0]?.evidence[0]).toMatchObject({
        kind: 'morphology',
        tokens: [
          {
            dictionary: identity,
            kind: 'morphology',
            lexemeId: 'pohovka:noun:1',
            matched: 'pohovka',
            query: 'pohovky',
          },
        ],
      });
    }),
  );

  suite.effect('keeps the hand-written seed lexeme when the converted Majka rows hold the same lemma', () =>
    Effect.gen(function* matchesSeedForm() {
      const { identity, outcome } = yield* search('zidlemi', cfg, 'Jídelní židle', fixture);
      const { paths } = yield* matched(outcome);
      expect(paths[0]?.evidence[0]).toMatchObject({
        kind: 'morphology',
        tokens: [
          {
            dictionary: identity,
            kind: 'morphology',
            lexemeId: 'židle:noun:1',
            matched: 'židle',
            query: 'zidlemi',
          },
        ],
      });
    }),
  );

  suite.effect('matches an unknown word through an EQUIVALENT lexicon rule', () =>
    Effect.gen(function* matchesEquivalentRule() {
      const sofa = rule({
        kind: 'EQUIVALENT',
        languageTag: 'cs',
        revision: '1',
        ruleId: 'sofa',
        terms: ['pohovka', 'gauč'],
      });
      const { outcome } = yield* search('gauč', { ...cfg, lexicon: [sofa] }, 'Rozkládací pohovky', fixture);
      const { paths } = yield* matched(outcome);
      expect(paths[0]?.evidence).toContainEqual(expect.objectContaining({ kind: 'synonym', ruleRef: 'sofa' }));
    }),
  );

  suite.effect('does not match an unknown word through an EQUIVALENT rule when no rules are configured', () =>
    Effect.gen(function* ignoresEquivalentRuleWithoutRules() {
      const { outcome } = yield* search('gauč', { ...cfg, lexicon: [] }, 'Rozkládací pohovky', fixture);
      expect(outcome).toEqual({ kind: 'no_match' });
    }),
  );

  suite.effect('lets a staff Lexicon rule override the Czech dictionary', () =>
    Effect.gen(function* staffRulesOverrideDictionary() {
      const television = {
        from: 'TV',
        kind: 'ONE_WAY',
        languageTag: 'cs',
        revision: '1',
        ruleId: 'television',
        to: ['televizor'],
      } as const;
      const tenant = {
        changes: [{ kind: 'ADD', rule: television }],
        kind: 'TENANT',
      } as const;
      const storefront = {
        changes: [{ kind: 'OVERRIDE', rule: { ...television, revision: '2', to: ['obrazovka'] } }],
        kind: 'STOREFRONT',
        storefrontAppId: 'kitchen-shop',
      } as const;
      const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
      const effectiveRules = (storefrontAppId: string) =>
        Effect.gen(function* resolveRules() {
          const scope = { languageTag: 'cs', storefrontAppId, tenantId };
          return yield* resolveEffectiveLexicon({ layers: [tenant, storefront], retiredRuleIds: [], scope });
        });

      const kitchenRules = yield* effectiveRules('kitchen-shop');
      const kitchenCfg: LexicalConfiguration = {
        ...cfg,
        lexicon: kitchenRules,
        scope: scopeFor('cs', 'kitchen-shop'),
      };
      const hidden = yield* search('TV', kitchenCfg, 'Držák na televizory', fixture);
      expect(hidden.outcome).toEqual({ kind: 'no_match' });
      const overridden = yield* search('TV', kitchenCfg, 'Ochranná obrazovka', fixture);
      const { paths } = yield* matched(overridden.outcome);
      expect(paths[0]?.evidence).toContainEqual(expect.objectContaining({ kind: 'synonym', ruleRef: 'television' }));

      const gardenRules = yield* effectiveRules('garden-shop');
      const gardenCfg: LexicalConfiguration = {
        ...cfg,
        lexicon: gardenRules,
        scope: scopeFor('cs', 'garden-shop'),
      };
      const inherited = yield* search('TV', gardenCfg, 'Držák na televizory', fixture);
      const inheritedPaths = yield* matched(inherited.outcome);
      const synonymEvidence = inheritedPaths.paths[0]?.evidence.find((entry) => entry.kind === 'synonym');
      expect(synonymEvidence).toMatchObject({
        kind: 'synonym',
        tokens: expect.arrayContaining([
          expect.objectContaining({
            kind: 'morphology',
            lexemeId: 'televizor:noun:1',
          }),
        ]),
      });
    }),
  );
});

describe('Czech dictionary matching on the shipped dictionary', () => {
  it.layer(CzechMorphologyDictionaryLive)('shipped dictionary', (suite) => {
    const shipped = Effect.gen(function* loadShippedDictionary() {
      const port = yield* MorphologyDictionary;
      expect(port.readiness.kind).toBe('ready');
      if (port.readiness.kind !== 'ready') {
        return yield* Effect.die('Expected a ready Czech morphology dictionary');
      }
      return {
        identity: yield* Schema.decodeUnknownEffect(MorphologyIdentitySchema)(port.readiness.identity),
        port,
      };
    });

    suite.effect('matches the masculine plural form šrouby through the noun šroub', () =>
      Effect.gen(function* matchesSrouby() {
        const { identity, outcome } = yield* search('šrouby', cfg, 'Šroub M6 nerezový', shipped);
        const { paths } = yield* matched(outcome);
        expect(paths[0]?.evidence[0]).toMatchObject({
          kind: 'morphology',
          tokens: [
            {
              dictionary: identity,
              kind: 'morphology',
              lexemeId: 'šroub:noun:1',
              matched: 'Šroub',
              query: 'šrouby',
            },
          ],
        });
      }),
    );

    suite.effect('matches the masculine plural form kabely through the noun kabel', () =>
      Effect.gen(function* matchesKabely() {
        const { identity, outcome } = yield* search('kabely', cfg, 'Kabel HDMI 2 m', shipped);
        const { paths } = yield* matched(outcome);
        expect(paths[0]?.evidence[0]).toMatchObject({
          kind: 'morphology',
          tokens: [
            {
              dictionary: identity,
              kind: 'morphology',
              lexemeId: 'kabel:noun:1',
              matched: 'Kabel',
              query: 'kabely',
            },
          ],
        });
      }),
    );

    suite.effect('matches the instrumental plural form lampami through the noun lampa', () =>
      Effect.gen(function* matchesLampami() {
        const { identity, outcome } = yield* search('lampami', cfg, 'Stolní lampa', shipped);
        const { paths } = yield* matched(outcome);
        expect(paths[0]?.evidence[0]).toMatchObject({
          kind: 'morphology',
          tokens: [
            {
              dictionary: identity,
              kind: 'morphology',
              lexemeId: 'lampa:noun:1',
              matched: 'lampa',
              query: 'lampami',
            },
          ],
        });
      }),
    );

    suite.effect('matches an unknown word through an EQUIVALENT lexicon rule and not without one', () =>
      Effect.gen(function* matchesUnknownRule() {
        const furniture = rule({
          kind: 'EQUIVALENT',
          languageTag: 'cs',
          revision: '1',
          ruleId: 'furniture',
          terms: ['lumarex', 'pohovka'],
        });
        const { outcome } = yield* search('lumarex', { ...cfg, lexicon: [furniture] }, 'Rozkládací pohovky', shipped);
        const { paths } = yield* matched(outcome);
        expect(paths[0]?.evidence).toContainEqual(
          expect.objectContaining({ kind: 'synonym', ruleRef: furniture.ruleId }),
        );
        const { outcome: withoutRules } = yield* search(
          'lumarex',
          { ...cfg, lexicon: [] },
          'Rozkládací pohovky',
          shipped,
        );
        expect(withoutRules).toEqual({ kind: 'no_match' });
      }),
    );

    suite.effect('lets a staff Lexicon rule override the shipped Czech dictionary', () =>
      Effect.gen(function* staffRulesOverrideShippedDictionary() {
        const kitchenRules = yield* effectiveStaffRules('kitchen-shop');
        const kitchenCfg: LexicalConfiguration = {
          ...cfg,
          lexicon: kitchenRules,
          scope: scopeFor('cs', 'kitchen-shop'),
        };
        const hidden = yield* search('TV', kitchenCfg, 'Držák na televizory', shipped);
        expect(hidden.outcome).toEqual({ kind: 'no_match' });

        const gardenRules = yield* effectiveStaffRules('garden-shop');
        const gardenCfg: LexicalConfiguration = {
          ...cfg,
          lexicon: gardenRules,
          scope: scopeFor('cs', 'garden-shop'),
        };
        const inherited = yield* search('TV', gardenCfg, 'Držák na televizory', shipped);
        const inheritedPaths = yield* matched(inherited.outcome);
        const synonymEvidence = inheritedPaths.paths[0]?.evidence.find((entry) => entry.kind === 'synonym');
        expect(synonymEvidence).toMatchObject({
          kind: 'synonym',
          tokens: expect.arrayContaining([
            expect.objectContaining({
              kind: 'morphology',
              lexemeId: 'televizor:noun:1',
            }),
          ]),
        });
      }),
    );
  });
});
