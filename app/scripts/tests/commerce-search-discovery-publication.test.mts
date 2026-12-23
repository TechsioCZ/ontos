import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';
import { HttpClient } from 'effect/http';
import { describe, expect, it } from 'effect-rstest';

import { runDiscoveryGroups } from '../integration/support/commerce-search-discovery-groups.mts';
import { isDiscoveryPublicationProof } from '../integration/support/commerce-search-discovery-publication.mts';
import { groupClient, groupFixture } from './support/commerce-search-discovery-groups.spec.mts';
import {
  detail,
  draftRevisionId,
  draftTitle,
  full,
  hit,
  publicationJourney,
  runPublication,
  suggest,
  token,
} from './support/commerce-search-discovery-publication.spec.mts';
import type { Reply } from './support/commerce-search-discovery-retail.spec.mts';

const revision = () => `${randomUUID()}:2:4:0`;
const groups = (projectionRevision: string) =>
  runDiscoveryGroups({ ...groupFixture, projectionRevision }).pipe(
    Effect.provideService(HttpClient.HttpClient, groupClient(false)),
  );
const binding = Effect.gen(function* bind() {
  const projectionRevision = revision();
  return {
    catalog: groupFixture.catalog,
    englishProjectionRevision: revision(),
    groupsProof: yield* groups(projectionRevision),
    projectionRevision,
  };
});
const refuse = Effect.fnUntraced(function* refuse(
  input: Effect.Success<typeof binding>,
  at: string,
  change: (reply: Reply, id: string) => Reply | 'offline',
) {
  const { events, run } = publicationJourney(input, (stage, reply, id) => (stage === at ? change(reply, id) : reply));
  const error = yield* Effect.flip(run);
  expect(events.at(-1)).toBe(at);
  for (const value of [token, draftRevisionId, draftTitle, detail.revisionId]) {
    expect(String(error)).not.toContain(value);
  }
});

describe('D24 Guest Content publication lifecycle', () => {
  it.effect('binds the complete journey to the same catalog, group observation and both projections', () =>
    Effect.gen(function* proofBinding() {
      const input = yield* binding;
      const proof = yield* runPublication(input);
      expect(Object.keys(proof)).toStrictEqual([]);
      expect(isDiscoveryPublicationProof(proof, input)).toBe(true);
      expect(isDiscoveryPublicationProof({ ...proof }, input)).toBe(false);
      expect(isDiscoveryPublicationProof(input.groupsProof, input)).toBe(false);
      for (const patch of [
        { catalog: { ...input.catalog } },
        { groupsProof: yield* groups(input.projectionRevision) },
        { projectionRevision: revision() },
        { englishProjectionRevision: revision() },
      ]) {
        expect(isDiscoveryPublicationProof(proof, { ...input, ...patch })).toBe(false);
      }
      for (const patch of [
        { catalog: { ...input.catalog } },
        { projectionRevision: revision() },
        { englishProjectionRevision: input.projectionRevision },
        { englishProjectionRevision: 'invalid' },
      ]) {
        const { events, run } = publicationJourney({ ...input, ...patch });
        yield* Effect.flip(run);
        expect(events).toStrictEqual([]);
      }
    }),
  );
  it.effect('asks Search only after the runner applied each Content change, and never on a moved Product lane', () =>
    Effect.gen(function* settlement() {
      const input = yield* binding;
      const journey = publicationJourney(input);
      yield* journey.run;
      expect(journey.settledBefore).toStrictEqual(['before', 'current', 'after'].map((stage) => `${stage}:full`));
      const unreached = publicationJourney(input, undefined, undefined, Effect.fail(new Error('units behind')));
      const refused = yield* Effect.flip(unreached.run);
      expect(String(refused)).toContain('did not reach the Content group units: units behind');
      expect(unreached.events).toStrictEqual([]);
      const moved = publicationJourney(input, undefined, undefined, Effect.succeed(revision()));
      expect(String(yield* Effect.flip(moved.run))).toContain('moved the Czech Product lane');
      expect(moved.events).toStrictEqual([]);
    }),
  );
  it.effect('requires exact empty groups before selection, in English, for the draft and after withdrawal', () =>
    Effect.gen(function* empty() {
      const input = yield* binding;
      for (const stage of ['before', 'english', 'draft', 'after']) {
        yield* refuse(input, `${stage}:full`, (reply) => ({ ...reply, body: full([hit]) }));
        yield* refuse(input, `${stage}:suggest`, (reply) => ({ ...reply, body: suggest([hit]) }));
      }
      yield* refuse(input, 'before:full', (reply) => ({
        ...reply,
        body: { ...full([]), content: { state: 'disabled' } },
      }));
      yield* refuse(input, 'after:suggest', (reply) => ({ ...reply, body: { ...suggest([]), groups: [] } }));
    }),
  );
  it.effect('requires the single selected hit on both routes and only its published page on detail', () =>
    Effect.gen(function* current() {
      const input = yield* binding;
      for (const items of [
        [],
        [hit, hit],
        [{ ...hit, name: draftTitle }],
        [{ ...hit, language: 'en-US' }],
        [{ ...hit, contentId: randomUUID() }],
        [{ ...hit, useKey: 'other' }],
        [{ ...hit, revisionId: detail.revisionId }],
      ]) {
        yield* refuse(input, 'current:full', (reply) => ({ ...reply, body: full(items) }));
        yield* refuse(input, 'current:suggest', (reply) => ({ ...reply, body: suggest(items) }));
      }
      for (const patch of [
        { revisionId: randomUUID() },
        { revisionId: draftRevisionId },
        { variantId: randomUUID() },
        { contentId: randomUUID() },
        { title: draftTitle },
        { blocks: [] },
        { changePosition: 0 },
        { kind: 'ARTICLE' },
      ]) {
        yield* refuse(input, 'published', (reply) => ({ ...reply, body: { ...detail, ...patch } }));
      }
    }),
  );
  it.effect('requires the correlated canonical Content not found problem after withdrawal', () =>
    Effect.gen(function* missing() {
      const input = yield* binding;
      for (const patch of [
        { code: 'CONTENT_LANGUAGE_MISSING' },
        { correlationId: randomUUID() },
        { detail: token },
        { title: 'not found' },
        { messageKey: 'other' },
        { type: 'about:blank' },
        { extra: true },
      ]) {
        yield* refuse(input, 'missing', (reply) => ({ ...reply, body: { ...reply.body, ...patch } }));
      }
    }),
  );
  it.effect('refuses private, cacheable, miscorrelated or failed exchanges without disclosing secrets', () =>
    Effect.gen(function* privacy() {
      const input = yield* binding;
      for (const stage of ['current:full', 'draft:suggest', 'published', 'missing']) {
        yield* refuse(input, stage, () => 'offline');
        yield* refuse(input, stage, (reply) => ({ ...reply, status: stage === 'missing' ? 200 : 404 }));
        for (const [key, value] of [
          ['cache-control', 'public'],
          ['set-cookie', 'session=opaque'],
          ['www-authenticate', 'Bearer'],
          ['x-debug', input.catalog.hiddenVariant],
          ['content-type', 'text/plain'],
          ['x-debug', token],
          ['x-debug', draftRevisionId],
          ['x-debug', draftTitle],
        ] as const) {
          yield* refuse(input, stage, (reply) => {
            reply.headers.set(key, value);
            return reply;
          });
        }
        yield* refuse(input, stage, (reply, id) => {
          reply.headers.set('x-correlation-id', stage.includes(':') ? id : randomUUID());
          return reply;
        });
      }
      for (const stage of ['select', 'withdraw'] as const) {
        const { events, run } = publicationJourney(input, undefined, stage);
        const error = yield* Effect.flip(run);
        expect(events.at(-1)).toBe(stage);
        expect(String(error)).not.toContain(token);
      }
    }),
  );
});
