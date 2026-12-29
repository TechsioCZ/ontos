import { fakeNetwork, json } from '@app/storefront-foundation/testing';
import { Layer, Effect, Option } from 'effect';
import { expect, it } from 'effect-rstest';
import { askSearch } from '../../src/search/ask-search.ts';
import { SEARCH_MEDIA_TYPE } from '../../src/search/search-wire.ts';

const address = 'https://shop.example.test/search';
const question = { kind: 'suggestions', language: 'cs-CZ', query: 'klad' } as const;
const identity = { audience: { company: null, market: null, signedIn: false }, question };
const answer = { identity, outcome: 'REFUSED', reason: 'SEARCH_UNAVAILABLE' };
const headers = { 'content-type': `${SEARCH_MEDIA_TYPE}; charset=utf-8` };
it.effect('posts the question to the BFF and decodes its echoed identity', () =>
  Effect.gen(function* check() {
    const network = fakeNetwork([[() => true, json(200, answer, headers)]]);
    expect(yield* askSearch(address, question).pipe(Effect.provideContext(yield* Layer.build(network.layer)))).toEqual(
      Option.some({
        ...answer,
        identity: { audience: { company: Option.none(), market: Option.none(), signedIn: false }, question },
      }),
    );
    expect(network.seen).toHaveLength(1);
    const [sent] = network.seen;
    expect(sent?.url.href).toBe(address);
    expect(sent?.method).toBe('POST');
    expect(sent?.headers['accept']).toBe(SEARCH_MEDIA_TYPE);
    expect(sent?.headers['content-type']).toContain('application/json');
    expect(JSON.parse(sent?.body ?? '')).toEqual(question);
  }),
);
for (const [name, response] of [
  ['wrong media', json(200, answer)],
  ['invalid body', json(200, {}, headers)],
  ['unavailable', json(503, answer, headers)],
] as const) {
  it.effect(`returns none for ${name}`, () =>
    Effect.gen(function* check() {
      const network = fakeNetwork([[() => true, response]]);
      expect(
        yield* askSearch(address, question).pipe(Effect.provideContext(yield* Layer.build(network.layer))),
      ).toEqual(Option.none());
    }),
  );
}
