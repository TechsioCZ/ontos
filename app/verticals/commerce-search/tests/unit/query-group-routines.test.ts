import { MorphologyDictionary, MorphologyIdentitySchema } from '@app/core-runtime/search/lexical/contracts';
import {
  CS_LEXICON_DATA_VERSIONS,
  csMorphologyDictionary,
  loadCsMorphologyLexicons,
} from '@app/core-runtime/search/lexical/morphology/live';
import { Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { commerceSearchCapabilityStates } from '../../src/capabilities/registry.ts';
import { LEXICON_PARSE_OPTIONS, LexiconRuleSchema } from '../../src/configuration/lexicon/rules.ts';
import type { LexiconRule } from '../../src/configuration/lexicon/rules.ts';
import { discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { ConfigurationScopeSchema } from '../../src/configuration/policy/schema.ts';
import type { SearchOptions } from '../../src/configuration/policy/schema.ts';
import { planGroupMatch } from '../../src/query/group-match.ts';
import type { MatchedGroup } from '../../src/query/group-match.ts';
import { storefrontGroupRoutineReads } from '../../src/query/group-readers.ts';
import { planLexical } from '../../src/query/lexical-plan.ts';

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const uuid = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;

const scope = Schema.decodeUnknownSync(
  ConfigurationScopeSchema,
  LEXICON_PARSE_OPTIONS,
)({ languageTag: 'cs', storefrontAppId: 'kitchen-shop', tenantId });
const rule = Schema.decodeUnknownSync(LexiconRuleSchema, LEXICON_PARSE_OPTIONS);
/** The shop's active Lexicon: "sedačka" also finds "židle" in Czech. */
const seatSynonym = rule({
  from: 'sedačka',
  kind: 'ONE_WAY',
  languageTag: 'cs',
  revision: '1',
  ruleId: 'seat',
  to: ['židle'],
});

/** Core's installed Czech dictionary, the one Product lanes are indexed and queried with. */
const czech = Effect.map(loadCsMorphologyLexicons(CS_LEXICON_DATA_VERSIONS), csMorphologyDictionary);

interface Setup {
  readonly lexicon?: readonly LexiconRule[];
  readonly options?: Partial<SearchOptions>;
}

/** The plan Search builds for a group from the same configuration, Lexicon and analyzer as the Product query. */
const planFor = (group: MatchedGroup, query: string, { lexicon = [seatSynonym], options: changes = {} }: Setup = {}) =>
  Effect.gen(function* plan() {
    const dictionary = yield* czech;
    const { readiness } = dictionary;
    if (readiness.kind !== 'ready') {
      return yield* Effect.die('the installed Czech dictionary does not load');
    }
    const identity = Schema.decodeUnknownSync(MorphologyIdentitySchema)(readiness.identity);
    const options = { ...discoveryDefaultsV1.options, ...changes };
    const lexical = yield* planLexical(
      query,
      { lexicon, options, protectedIdentityTerms: [], scope },
      { capability: commerceSearchCapabilityStates['morphology.cs'], identity },
    );
    if (lexical.kind !== 'lexical') {
      return yield* Effect.die(`no lexical plan for ${query}`);
    }
    return Option.getOrUndefined(yield* planGroupMatch(group, lexical, options));
  }).pipe(Effect.orDie);

/** Matching runs with the installed Czech dictionary in the environment, as the storefront reads do. */
const withCzech = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  czech.pipe(Effect.flatMap((dictionary) => Effect.provideService(effect, MorphologyDictionary, dictionary)));

/** A scoped transaction whose owner routines hand over `rows` by routine name and record what they were asked. */
const transactionAnswering = (rows: Readonly<Record<string, readonly unknown[]>>) => {
  const asked: (readonly [string, readonly unknown[]])[] = [];
  const transaction = {
    invoke: <RowSchema extends Schema.ConstraintDecoder<object>>(
      routine: { readonly name: string; readonly resultSchema: RowSchema },
      values: readonly unknown[],
    ) =>
      Effect.sync(() => asked.push([routine.name, values])).pipe(
        Effect.andThen(Schema.decodeUnknownEffect(Schema.Array(routine.resultSchema))(rows[routine.name] ?? [])),
        Effect.orDie,
      ),
    scope: { tenantId },
  };
  return { asked, reads: storefrontGroupRoutineReads(transaction) };
};

/** The public Categories Catalog hands over in `cs`; a hidden Category is never among them. */
const categories = [
  { categoryId: uuid('b'), title: 'Stoly' },
  { categoryId: uuid('c'), title: 'Židle' },
];
/** The published pages Content hands over in `cs`; a draft or withdrawn page is never among them. */
const pages = [
  {
    contentId: uuid('d'),
    revisionId: uuid('e'),
    summaries: [],
    title: 'Jak vybrat židle',
    useKey: 'guide',
    variantId: uuid('f'),
  },
  {
    contentId: uuid('1'),
    revisionId: uuid('2'),
    summaries: ['Návod na péči o dřevěné stoly'],
    title: 'Péče o nábytek',
    useKey: 'care',
    variantId: uuid('3'),
  },
];
const owners = { public_category_search: categories, published_content_search: pages };

const findCategories = (query: string, setup?: Setup, limit = 24) =>
  Effect.gen(function* find() {
    const plan = yield* planFor('CATEGORIES', query, setup);
    const { asked, reads } = transactionAnswering(owners);
    const hits = plan === undefined ? [] : yield* withCzech(reads.categories({ languageTag: 'cs', limit, plan }));
    return { asked, titles: hits.map(({ title }) => title) };
  });
const findPages = (query: string, setup?: Setup, limit = 24) =>
  Effect.gen(function* find() {
    const plan = yield* planFor('CONTENT', query, setup);
    const { asked, reads } = transactionAnswering(owners);
    const hits = plan === undefined ? [] : yield* withCzech(reads.content({ languageTag: 'cs', limit, plan }));
    return { asked, hits, titles: hits.map(({ title }) => title) };
  });

const fieldsWith = (enabled: Readonly<Record<string, boolean>>, typo: Readonly<Record<string, boolean>> = {}) =>
  discoveryDefaultsV1.options.fields.map((field) => ({
    ...field,
    enabled: enabled[field.key.kind] ?? field.enabled,
    typo: typo[field.key.kind] ?? field.typo,
  }));

describe('Category and Content groups match as Products do', () => {
  it.effect('a typo, a Lexicon synonym and a Czech word form each find the Category and the article', () =>
    Effect.gen(function* check() {
      for (const query of ['zidke', 'sedačka', 'židlemi']) {
        expect(yield* findCategories(query)).toMatchObject({ titles: ['Židle'] });
        expect(yield* findPages(query)).toMatchObject({ titles: ['Jak vybrat židle'] });
      }
      // Nothing that is not the same word, a form of it, an approved synonym or a close typo matches.
      expect(yield* findCategories('lampami')).toMatchObject({ titles: [] });
      expect(yield* findPages('lampami')).toMatchObject({ titles: [] });
    }),
  );

  it.effect('asks each owner only for its public rows in the language and names them as Search hits', () =>
    Effect.gen(function* check() {
      const category = yield* findCategories('židle');
      expect(category.asked).toStrictEqual([['public_category_search', ['cs']]]);
      const page = yield* findPages('židle');
      expect(page.asked).toStrictEqual([['published_content_search', ['cs']]]);
      expect(page.hits).toStrictEqual([
        {
          identity: {
            contentRef: {
              moduleId: 'commerce.content',
              resourceId: uuid('d'),
              resourceType: 'commerce.content.content',
              tenantId,
            },
            kind: 'content',
            language: 'cs',
            pageUse: 'guide',
            publicationRevision: uuid('e'),
            publicationScope: 'TENANT',
            representationId: uuid('f'),
          },
          title: 'Jak vybrat židle',
        },
      ]);
    }),
  );

  it.effect('a retired synonym stops matching in both groups while the word itself still does', () =>
    Effect.gen(function* check() {
      const retired = { lexicon: [] };
      expect(yield* findCategories('sedačka', retired)).toMatchObject({ titles: [] });
      expect(yield* findPages('sedačka', retired)).toMatchObject({ titles: [] });
      expect(yield* findCategories('židle', retired)).toMatchObject({ titles: ['Židle'] });
      const switchedOff = { options: { synonymsEnabled: false } };
      expect(yield* findCategories('sedačka', switchedOff)).toMatchObject({ titles: [] });
      expect(yield* findPages('sedačka', switchedOff)).toMatchObject({ titles: [] });
    }),
  );

  it.effect('honors the typo, word-form and word-prefix switches of the active configuration', () =>
    Effect.gen(function* check() {
      expect(yield* findCategories('zidke', { options: { typoEnabled: false } })).toMatchObject({ titles: [] });
      expect(yield* findPages('židlemi', { options: { morphologyEnabled: false } })).toMatchObject({ titles: [] });
      expect(yield* findCategories('zid', { options: { wordPrefixEnabled: false } })).toMatchObject({ titles: [] });
      expect(yield* findCategories('zid')).toMatchObject({ titles: ['Židle'] });
    }),
  );

  it.effect('matches the published summary as Content text only while the text field is on', () =>
    Effect.gen(function* check() {
      const textOnly = { options: { fields: fieldsWith({ CONTENT_TEXT: true, CONTENT_TITLE: false }) } };
      // A word form of "stůl" in the summary finds the page with its title off.
      expect(yield* findPages('stůl', textOnly)).toMatchObject({ titles: ['Péče o nábytek'] });
      expect(yield* findPages('vybrat', textOnly)).toMatchObject({ titles: [] });
      // Off by default: the summary is not searched.
      expect(yield* findPages('stůl')).toMatchObject({ titles: [] });
      // The text field admits no typo by default; switched on, it does.
      expect(yield* findPages('drevene', textOnly)).toMatchObject({ titles: ['Péče o nábytek'] });
      expect(yield* findPages('drevenr', textOnly)).toMatchObject({ titles: [] });
      const typoText = { options: { fields: fieldsWith({ CONTENT_TEXT: true }, { CONTENT_TEXT: true }) } };
      expect(yield* findPages('drevenr', typoText)).toMatchObject({ titles: ['Péče o nábytek'] });
      // Every field off: nothing is read.
      const none = { options: { fields: fieldsWith({ CONTENT_TEXT: false, CONTENT_TITLE: false }) } };
      expect(yield* planFor('CONTENT', 'židle', none)).toBeUndefined();
    }),
  );

  it.effect('ranks exact title, direct, word form and typo in the configured tier order, then caps', () =>
    Effect.gen(function* check() {
      const rows = [
        { categoryId: uuid('4'), title: 'Zidke' },
        { categoryId: uuid('5'), title: 'O židlích' },
        { categoryId: uuid('6'), title: 'Kuchyňské židle' },
        { categoryId: uuid('7'), title: 'Židle' },
      ];
      const rank = (setup?: Setup, limit = 24) =>
        Effect.gen(function* ranked() {
          const plan = yield* planFor('CATEGORIES', 'židle', setup);
          const { reads } = transactionAnswering({ public_category_search: rows });
          if (plan === undefined) {
            return [];
          }
          return (yield* withCzech(reads.categories({ languageTag: 'cs', limit, plan }))).map(({ title }) => title);
        });
      expect(yield* rank()).toStrictEqual(['Židle', 'Kuchyňské židle', 'O židlích', 'Zidke']);
      const typoFirst = {
        options: {
          tierOrder: ['typo', 'exact_title', 'direct', 'morphology', 'synonym', 'historical_code', 'semantic_only'],
        },
      } as const;
      expect(yield* rank(typoFirst)).toStrictEqual(['Zidke', 'Židle', 'Kuchyňské židle', 'O židlích']);
      expect(yield* rank(undefined, 2)).toStrictEqual(['Židle', 'Kuchyňské židle']);
    }),
  );
});
