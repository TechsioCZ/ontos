import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Effect, Option, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import { discoveryAnswerDifference } from './commerce-search-discovery-answers.mts';
import {
  discoveryDefaultGroupOrder,
  discoveryEnglish,
  discoveryExpectedFacts,
  discoveryLimitCorpus,
  discoveryOfferedSorts,
  discoveryPrivateFacts,
  discoveryUnavailableLink,
} from './commerce-search-discovery-expected.mts';
import { isDiscoveryGroupsProof, isDiscoveryMembershipProof } from './commerce-search-discovery-groups.mts';
import { servingRevision } from './commerce-search-discovery-host-assertions.mts';

type Receipt = Parameters<typeof isDiscoveryMembershipProof>[0] & { readonly englishProjectionRevision: string };
type Controls = Pick<Receipt, 'configurationProof' | 'productsOnlyProof'>;
interface Input extends Omit<Receipt, keyof Controls> {
  readonly bearer: Redacted.Redacted;
  readonly d24BaseUrl: string;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryLexicalProof'));
export type DiscoveryLexicalProof = typeof Proof.Type;
const receipts = new WeakMap<object, Receipt>();
export const isDiscoveryLexicalProof = (proof: typeof Schema.Unknown.Type, input: Receipt) => {
  const saved = Schema.is(Proof)(proof) ? receipts.get(proof) : undefined;
  return (
    saved !== undefined &&
    saved.catalog === input.catalog &&
    saved.groupsProof === input.groupsProof &&
    saved.configurationProof === input.configurationProof &&
    saved.productsOnlyProof === input.productsOnlyProof &&
    saved.projectionRevision === input.projectionRevision &&
    saved.englishProjectionRevision === input.englishProjectionRevision &&
    isDeepStrictEqual(saved.limitProductIds, input.limitProductIds)
  );
};
const {
  1: { intent },
} = discoveryExpectedFacts['guest-czech-mug'];
const routes = ['product-searches', 'searches', 'search-suggestions'] as const;
const title = { field: 'PRODUCT_TITLE', kind: 'text', mechanism: 'DIRECT' };
const description = { ...title, field: 'PRODUCT_DESCRIPTION' };
const morphology = { ...description, mechanism: 'MORPHOLOGY' };
const typo = { ...title, mechanism: 'TYPO' };
const question = (locale: string, query: string, ...matches: (typeof title)[]) => ({ locale, matches, query });
const before = [question(intent.languageTag, 'TV držák'), question(discoveryEnglish.languageTag, 'golden')];
const czech = [
  question(intent.languageTag, 'drzak', title),
  // "sten" only starts the description word "stěna": a word-prefix match, ranked as direct.
  question(intent.languageTag, 'sten drzak', { ...description, mechanism: 'PREFIX' }, title),
  question(intent.languageTag, 'zidlemi', morphology),
  question(intent.languageTag, 'detskeho stolu', morphology),
  question(intent.languageTag, 'TV držák', { ...description, mechanism: 'SYNONYM' }, title),
  question(intent.languageTag, 'drzaj', typo),
  question(intent.languageTag, 'sten drzak neexistujici'),
  question(intent.languageTag, 'ten'),
  question(intent.languageTag, 'lampa', description),
  // A different lexeme stays unmatched: the diminutive lampička is not the lexeme lampa of the description.
  question(intent.languageTag, 'lampicka'),
  question(intent.languageTag, 'dxzaj'),
  question(intent.languageTag, 'televizxr'),
  question(intent.languageTag, 'yellow', description),
  question(intent.languageTag, 'golden'),
];
const english = [
  question(discoveryEnglish.languageTag, 'phone', title),
  question(discoveryEnglish.languageTag, 'phnoe', typo),
  question(discoveryEnglish.languageTag, 'yellow', title),
  question(discoveryEnglish.languageTag, 'golden', { ...title, mechanism: 'SYNONYM' }),
  question(discoveryEnglish.languageTag, 'mug', title),
  question(discoveryEnglish.languageTag, 'mugs'),
  question(discoveryEnglish.languageTag, 'drzak'),
  question(discoveryEnglish.languageTag, 'zidlemi'),
  question(discoveryEnglish.languageTag, 'TV držák'),
];
const phases = { after: [...czech, ...english], before };
const count = (locale: string) =>
  Object.values(phases)
    .flat()
    .filter((q) => q.locale === locale).length * routes.length;
export const discoveryLexicalCounts = Object.freeze({
  czechLexical: count(intent.languageTag),
  englishLexical: count(discoveryEnglish.languageTag),
});
type Wire = Omit<Input, 'groupsProof'>;
const recovered = [
  question(intent.languageTag, 'hrnek'),
  question(discoveryEnglish.languageTag, 'mug'),
  question(intent.languageTag, intent.permittedSku),
  question(discoveryEnglish.languageTag, intent.permittedSku),
  question(intent.languageTag, 'TV držák', { ...description, mechanism: 'SYNONYM' }, title),
  question(intent.languageTag, 'zidlemi', morphology),
  question(discoveryEnglish.languageTag, 'golden', { ...title, mechanism: 'SYNONYM' }),
];
const expected = (
  { catalog, limitProductIds }: Wire,
  { locale, matches, query }: ReturnType<typeof question>,
  active: boolean,
) => {
  const englishTarget =
    query === 'mug'
      ? { name: discoveryEnglish.permittedTitle, productId: catalog.permitted }
      : { name: discoveryEnglish.products[4], productId: limitProductIds[4] };
  const target =
    locale === intent.languageTag
      ? { name: discoveryLimitCorpus.products[3], productId: limitProductIds[3] }
      : englishTarget;
  const items = matches.length === 0 ? [] : [{ ...target, link: discoveryUnavailableLink, matches }];
  const products = { items, total: items.length };
  const section = active ? { state: 'disabled' } : { items: [], state: 'ready' };
  const groups = [{ group: 'PRODUCTS', items }];
  if (!active) {
    groups.push({ group: 'CATEGORIES', items: [] }, { group: 'CONTENT', items: [] });
  }
  return {
    'product-searches': { ...products, sort: 'RELEVANCE', sorts: discoveryOfferedSorts, state: 'results' },
    'search-suggestions': { groups, state: 'suggestions' },
    searches: {
      categories: section,
      content: section,
      groupOrder: discoveryDefaultGroupOrder,
      products,
      state: 'results',
    },
  };
};
const decode = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject));
const isCorrelation = Schema.is(Schema.String.check(Schema.isUUID(4)));
const normalize = (value: string) => value.normalize('NFC').toLowerCase();
const allowed = new Set([
  'cache-control',
  'content-type',
  'content-length',
  'content-encoding',
  'connection',
  'date',
  'keep-alive',
  'transfer-encoding',
  'vary',
  'x-correlation-id',
]);
const observe = Effect.fnUntraced(function* observe(
  input: Wire,
  phase: keyof typeof phases | 'recovered',
  correlations: Set<string>,
) {
  const bearer = Redacted.value(input.bearer);
  const secrets = [
    bearer,
    input.catalog.hidden,
    input.catalog.hiddenVariant,
    input.catalog.permittedVariant,
    intent.hiddenTitle,
    discoveryEnglish.hiddenTitle,
    ...Object.values(discoveryPrivateFacts),
    ...[input.projectionRevision, input.englishProjectionRevision].map((r) => r.split(':')[0] ?? r),
  ].map(normalize);
  const headerSecrets = [...secrets, input.catalog.permitted, ...input.limitProductIds];
  const questions = phase === 'recovered' ? recovered : phases[phase];
  for (const [index, q] of questions.entries()) {
    const answers = expected(input, q, phase !== 'before');
    for (const route of routes) {
      const sent = randomUUID();
      correlations.add(sent);
      const failure = (reason: string) => new Error(`D24 lexical ${q.locale} ${phase} ${index} ${route}: ${reason}`);
      const response = yield* HttpBody.json({ locale: q.locale, query: q.query }).pipe(
        Effect.flatMap((body) =>
          HttpClient.post(`${input.d24BaseUrl}/storefront/v1/${route}`, {
            body,
            headers: { authorization: `Bearer ${bearer}`, 'ontos-channel': 'B2C', 'x-correlation-id': sent },
          }),
        ),
        Effect.withTracerEnabled(false),
        Effect.mapError(() => failure('transport failure')),
      );
      const { headers, status } = response;
      const invalid = () => failure(`HTTP ${status}`);
      const received = headers['x-correlation-id'];
      const fields = Object.values(headers).map(normalize);
      if (
        status !== 200 ||
        headers['cache-control'] !== 'no-store' ||
        headers['content-type']?.split(';')[0] !== 'application/json' ||
        Object.keys(headers).some((key) => !allowed.has(key)) ||
        !isCorrelation(received) ||
        correlations.has(received.toLowerCase()) ||
        headerSecrets.some((secret) => fields.some((field) => field.includes(secret)))
      ) {
        return yield* Effect.fail(failure(`invalid headers or status (HTTP ${status})`));
      }
      correlations.add(received.toLowerCase());
      const text = yield* response.text.pipe(Effect.withTracerEnabled(false), Effect.mapError(invalid));
      const normalized = normalize(text);
      if (secrets.some((secret) => normalized.includes(secret))) {
        return yield* Effect.fail(failure('the public answer names a private value'));
      }
      const answer = Option.getOrUndefined(decode(text));
      if (!isDeepStrictEqual(answer, answers[route])) {
        return yield* Effect.fail(
          failure(`unexpected public answer: ${discoveryAnswerDifference(answers[route], answer, secrets)}`),
        );
      }
    }
  }
  return yield* Effect.void;
});
export const observeRecoveredLexical = (input: Wire) => observe(input, 'recovered', new Set());

export const startDiscoveryLexical = Effect.fn('Discovery.startLexical')(function* start(input: Input) {
  const { bearer, catalog, d24BaseUrl, englishProjectionRevision, groupsProof, projectionRevision } = input;
  const limitProductIds = [...input.limitProductIds];
  const publication = { catalog, englishProjectionRevision, groupsProof, limitProductIds, projectionRevision };
  if (
    !servingRevision(projectionRevision) ||
    !servingRevision(englishProjectionRevision) ||
    projectionRevision.split(':')[0] === englishProjectionRevision.split(':')[0] ||
    !isDiscoveryGroupsProof(groupsProof, catalog, projectionRevision)
  ) {
    return yield* Effect.fail(new Error('D24 lexical before: invalid publication'));
  }
  const correlations = new Set<string>();
  const wire = { ...publication, bearer, d24BaseUrl };
  yield* observe(wire, 'before', correlations);
  return Effect.fn('Discovery.finishLexical')(function* finish({ configurationProof, productsOnlyProof }: Controls) {
    const receipt = { ...publication, configurationProof, productsOnlyProof };
    if (!isDiscoveryMembershipProof(receipt)) {
      return yield* Effect.fail(new Error('D24 lexical after: unrelated activation'));
    }
    yield* observe(wire, 'after', correlations);
    const proof = Proof.make(Object.freeze({}));
    receipts.set(proof, receipt);
    return proof;
  });
});
