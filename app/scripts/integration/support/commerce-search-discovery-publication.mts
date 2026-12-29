import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import { Effect, Option, Predicate, Redacted, Schema } from 'effect';
import { HttpBody, HttpClient } from 'effect/http';

import { isDiscoveryContentDetail, isDiscoveryContentMissing } from './commerce-search-discovery-content-detail.mts';
import type { startDiscoveryPublication } from './commerce-search-discovery-content.mts';
import { servingRevision } from './commerce-search-discovery-host-assertions.mts';
import {
  discoveryDefaultGroupOrder,
  discoveryEnglish,
  discoveryExpectedFacts,
  discoveryPrivateFacts,
  discoveryPublication,
  discoveryUnavailableLink,
} from './commerce-search-discovery-expected.mts';
import { isDiscoveryGroupsProof } from './commerce-search-discovery-groups.mts';
import type { DiscoveryGroupsProof } from './commerce-search-discovery-groups.mts';

interface Basis {
  readonly catalog: Parameters<typeof isDiscoveryGroupsProof>[1];
  readonly englishProjectionRevision: string;
  readonly groupsProof: DiscoveryGroupsProof;
  readonly projectionRevision: string;
}
interface Input<E, R> extends Basis {
  readonly bearer: Redacted.Redacted;
  readonly d24BaseUrl: string;
  readonly publication: Effect.Success<ReturnType<typeof startDiscoveryPublication>>;
  readonly settle: Effect.Effect<string, E, R>;
}
const Proof = Schema.ObjectKeyword.pipe(Schema.brand('DiscoveryPublicationProof'));
export type DiscoveryPublicationProof = typeof Proof.Type;
const observations = new WeakMap<object, Omit<Basis, 'catalog'> & { readonly catalog: WeakRef<Basis['catalog']> }>();
const valid = ({ catalog, englishProjectionRevision, groupsProof, projectionRevision }: Basis) =>
  servingRevision(projectionRevision) &&
  servingRevision(englishProjectionRevision) &&
  projectionRevision.split(':')[0] !== englishProjectionRevision.split(':')[0] &&
  isDiscoveryGroupsProof(groupsProof, catalog, projectionRevision);
export const isDiscoveryPublicationProof = (proof: typeof Schema.Unknown.Type, input: Basis) => {
  const receipt = Schema.is(Proof)(proof) ? observations.get(proof) : undefined;
  return (
    receipt !== undefined &&
    receipt.catalog.deref() === input.catalog &&
    receipt.groupsProof === input.groupsProof &&
    receipt.projectionRevision === input.projectionRevision &&
    receipt.englishProjectionRevision === input.englishProjectionRevision &&
    valid(input)
  );
};

const failure = () => new Error('D24: invalid discovery publication exchange');
const json = Schema.fromJsonString(Schema.JsonObject);
const uuid = Schema.is(Schema.String.check(Schema.isUUID(4)));
const {
  1: { intent },
} = discoveryExpectedFacts['guest-czech-mug'];
const language = intent.languageTag;
const fold = (text: string) => text.normalize('NFC').toLowerCase();

const Section = Schema.Struct({
  items: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  state: Schema.optionalKey(Schema.String),
});
const decodeSection = Schema.decodeUnknownOption(Section);
/** States and counts only: never an identifier, a title or a token. */
const fullGroupSummary = (body: typeof Schema.JsonObject.Type): string => {
  const group = (key: string) =>
    Option.match(decodeSection(body[key]), {
      onNone: () => 'absent',
      onSome: ({ items, state }) => `${state ?? 'none'}/${items?.length ?? 'none'}`,
    });
  return `state=${Schema.is(Schema.String)(body['state']) ? body['state'] : 'none'} categories=${group('categories')} content=${group('content')}`;
};
const decodeGroups = Schema.decodeUnknownOption(
  Schema.Array(Schema.Struct({ group: Schema.String, items: Schema.Array(Schema.Unknown) })),
);
const suggestionCounts = (body: typeof Schema.JsonObject.Type): string =>
  Option.match(decodeGroups(body['groups']), {
    onNone: () => 'groups=none content=none',
    onSome: (groups) =>
      `groups=${groups.length} content=${groups.find(({ group }) => group === 'CONTENT')?.items.length ?? 'none'}`,
  });

export const verifyDiscoveryPublication = Effect.fn('Discovery.verifyPublication')(function* verifyPublication<E, R>(
  input: Input<E, R>,
) {
  const { catalog, englishProjectionRevision, groupsProof, projectionRevision, publication } = input;
  const { contentId, revisionId, useKey, variantId } = publication;
  const { draftTitle, title } = discoveryPublication;
  if (!valid(input) || useKey !== discoveryPublication.useKey || !contentId || !variantId || !revisionId) {
    return yield* Effect.fail(failure());
  }
  const token = Redacted.value(input.bearer);
  const secrets = [
    token,
    catalog.hidden,
    catalog.hiddenVariant,
    intent.hiddenTitle,
    discoveryEnglish.hiddenTitle,
    draftTitle,
    ...Object.values(discoveryPrivateFacts),
  ];
  const correlations = new Set<string>();
  // The Content group is served from Core units that only the runner's catch-up changes (#1639 #1769). Each Content
  // change is applied by the runner turn its notice wakes, and that turn leaves the Czech Product lane as it was.
  const settled = input.settle.pipe(
    Effect.mapError(
      (cause) =>
        new Error(
          `D24: the Content change did not reach the Content group units: ${Predicate.isError(cause) ? cause.message : 'unknown'}`,
        ),
    ),
    Effect.flatMap((revision) =>
      revision === projectionRevision
        ? Effect.void
        : Effect.fail(new Error('D24: a Content change moved the Czech Product lane')),
    ),
  );
  const base = `${input.d24BaseUrl}/storefront/v1`;
  const exchange = Effect.fnUntraced(function* exchange(
    visible: boolean,
    question?: { locale: string; query: string; route: 'searches' | 'search-suggestions' },
  ) {
    const correlationId = randomUUID();
    const headers = { authorization: `Bearer ${token}`, 'ontos-channel': 'B2C', 'x-correlation-id': correlationId };
    const params = new URLSearchParams({ language });
    params.set('contentId', contentId);
    const request =
      question === undefined
        ? HttpClient.get(`${base}/contents/${useKey}?${params}`, { headers })
        : HttpBody.json({ locale: question.locale, query: question.query }).pipe(
            Effect.flatMap((body) => HttpClient.post(`${base}/${question.route}`, { body, headers })),
          );
    const response = yield* request.pipe(Effect.withTracerEnabled(false), Effect.mapError(failure));
    const raw = yield* response.text.pipe(Effect.mapError(failure));
    const body = yield* Schema.decodeUnknownEffect(json)(raw).pipe(Effect.mapError(failure));
    const normalized = yield* Schema.encodeEffect(json)(body).pipe(Effect.mapError(failure));
    const h = response.headers;
    const received = h['x-correlation-id'];
    const missing = question === undefined && !visible;
    const fields = [raw, normalized, ...Object.keys(h), ...Object.values(h)].map(fold);
    const forbidden = [
      ...secrets,
      ...(visible ? [] : [contentId, title, useKey]),
      ...(visible && !question ? [] : [variantId, revisionId]),
    ];
    if (
      response.status !== (missing ? 404 : 200) ||
      h['content-type']?.split(';')[0] !== (missing ? 'application/problem+json' : 'application/json') ||
      h['cache-control'] !== 'no-store' ||
      h['set-cookie'] !== undefined ||
      h['www-authenticate'] !== undefined ||
      !uuid(received) ||
      correlations.has(received) ||
      (question === undefined ? received !== correlationId : received === correlationId) ||
      forbidden.some((value) => fields.some((field) => field.includes(fold(value))))
    ) {
      return yield* Effect.fail(failure());
    }
    correlations.add(received);
    return { body, correlationId };
  });
  const pair = Effect.fnUntraced(function* pair(stage: 'unselected' | 'selected' | 'english' | 'draft' | 'withdrawn') {
    const visible = stage === 'selected';
    const locale = stage === 'english' ? discoveryEnglish.languageTag : language;
    const query = stage === 'draft' ? draftTitle : title;
    const items = visible ? [{ contentId, language, link: discoveryUnavailableLink, name: title, useKey }] : [];
    const full = yield* exchange(visible, { locale, query, route: 'searches' }).pipe(
      Effect.mapError(() => new Error(`D24: invalid ${stage} Full Content exchange`)),
    );
    if (
      !isDeepStrictEqual(full.body, {
        categories: { items: [], state: 'ready' },
        content: { items, state: 'ready' },
        groupOrder: discoveryDefaultGroupOrder,
        products: { items: [], total: 0 },
        state: 'results',
      })
    ) {
      return yield* Effect.fail(
        new Error(
          `D24: unexpected ${stage} Full Content groups (${fullGroupSummary(full.body)}; expected content=ready/${items.length})`,
        ),
      );
    }
    const suggest = yield* exchange(visible, { locale, query, route: 'search-suggestions' }).pipe(
      Effect.mapError(() => new Error(`D24: invalid ${stage} Suggest Content exchange`)),
    );
    if (
      !isDeepStrictEqual(suggest.body, {
        groups: [
          { group: 'PRODUCTS', items: [] },
          { group: 'CATEGORIES', items: [] },
          { group: 'CONTENT', items },
        ],
        state: 'suggestions',
      })
    ) {
      return yield* Effect.fail(
        new Error(
          `D24: unexpected ${stage} Suggest Content groups (${suggestionCounts(suggest.body)}; expected content=${items.length})`,
        ),
      );
    }
    return yield* Effect.void;
  });
  yield* settled;
  yield* pair('unselected');
  const { draftRevisionId, withdraw } = yield* publication.select.pipe(Effect.mapError(failure));
  if (!draftRevisionId || draftRevisionId === revisionId) {
    return yield* Effect.fail(failure());
  }
  secrets.push(draftRevisionId);
  yield* settled;
  yield* pair('selected');
  const { body } = yield* exchange(true);
  if (!isDiscoveryContentDetail(body, { contentId, revisionId, useKey, variantId }, 'PAGE', title)) {
    return yield* Effect.fail(new Error('D24: selected Content detail differs from published revision'));
  }
  yield* pair('english');
  yield* pair('draft');
  yield* withdraw.pipe(Effect.mapError(failure));
  yield* settled;
  yield* pair('withdrawn');
  const refused = yield* exchange(false);
  if (!isDiscoveryContentMissing(refused)) {
    return yield* Effect.fail(new Error('D24: expected withdrawn Content detail refusal'));
  }
  const proof = Proof.make(Object.freeze({}));
  observations.set(proof, {
    catalog: new WeakRef(catalog),
    englishProjectionRevision,
    groupsProof,
    projectionRevision,
  });
  return proof;
});
