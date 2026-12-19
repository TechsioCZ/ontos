import { NodeServices } from '@effect/platform-node';
import { MorphologyDictionary, MorphologyIdentitySchema } from '@app/core-runtime/search/lexical/contracts';
import type { LexicalMatchOutcome } from '@app/core-runtime/search/lexical/contracts';
import { matchLexicalQuery } from '@app/core-runtime/search/lexical/match';
import { csMorphologyDictionary, loadCsMorphologyLexicons } from '@app/core-runtime/search/lexical/morphology/live';
import { prepareLexicalQuery } from '@app/core-runtime/search/lexical/prepare';
import { describe, expect, it } from 'effect-rstest';
import { Effect, Schema } from 'effect';

import { csLexiconFixtureData } from '../../../../packages/core-runtime/tests/support/cs-lexicon-fixture.ts';
import { commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { LEXICON_PARSE_OPTIONS, LexiconRuleSchema } from '../../src/configuration/lexicon/rules.ts';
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

const fixture = Effect.gen(function* loadFixture() {
  const data = yield* csLexiconFixtureData;
  const port = csMorphologyDictionary(yield* loadCsMorphologyLexicons([data]));
  expect(port.readiness.kind).toBe('ready');
  if (port.readiness.kind !== 'ready') {
    return yield* Effect.die('Expected a ready Czech morphology dictionary');
  }
  return {
    identity: Schema.decodeUnknownSync(MorphologyIdentitySchema)(port.readiness.identity),
    port,
  };
}).pipe(Effect.provide(NodeServices.layer));

const search = (query: string, config: LexicalConfiguration, title: string) =>
  Effect.gen(function* searchTitle() {
    const { identity, port } = yield* fixture;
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

describe('Czech dictionary matching', () => {
  it.effect('matches an inflected query through a dictionary form in the title', () =>
    Effect.gen(function* matchesInflection() {
      const { identity, outcome } = yield* search('lampami', cfg, 'Stolní lampa');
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

  it.effect('does not match the inflected query when morphology is disabled', () =>
    Effect.gen(function* disablesMorphology() {
      const { outcome } = yield* search(
        'lampami',
        { ...cfg, options: { ...cfg.options, morphologyEnabled: false } },
        'Stolní lampa',
      );
      expect(outcome).toEqual({ kind: 'no_match' });
    }),
  );

  it.effect('matches a lemma that only the Wiktionary supplement supplies', () =>
    Effect.gen(function* matchesSupplementLemma() {
      const { identity, outcome } = yield* search('pohovky', cfg, 'Rozkládací pohovka');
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
});
