import { partySubjectKeyFromString } from '../../shared/domain/identity-contracts.ts';
import { DateTime, Effect, Fiber, Layer } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { ViesCheckService, ViesCheckServiceLive } from '../../src/integrations/vies/vies-check.service.ts';
import { candidateViesIdentifiers, prepareVies } from '../../src/services/vies-observations.ts';

it('excludes source persons and birth-number DIČ before single or bulk VIES preparation', () => {
  const company = { identifierType: 'CZ_DIC', value: 'CZ01234567' } as const;
  const source = {
    provenance: { method: 'CLIENT_SOURCE_ASSERTION', source: 'example' },
    officialIdentifiers: [
      company,
      { identifierType: 'CZ_DIC', value: 'CZ123456789' },
      { identifierType: 'CZ_DIC', value: 'CZ1234567890' },
    ],
  } as const;
  expect(candidateViesIdentifiers({ ...source, partyType: 'PERSON' })).toEqual([]);
  expect(candidateViesIdentifiers({ ...source, partyType: 'ORGANIZATION' })).toEqual([company]);
});

it('keeps ABRA company identifiers out of synchronous preparation without suppressing other feeds', () => {
  const company = { identifierType: 'CZ_DIC', value: 'CZ01234567' } as const;
  const identifiers = (issuer: string) =>
    candidateViesIdentifiers({
      partyType: 'ORGANIZATION',
      officialIdentifiers: [company],
      provenance: { method: 'CLIENT_SOURCE_ASSERTION', source: 'route' },
      subjectEvidence: [
        {
          kind: 'CLIENT_SOURCE_ASSERTION',
          observedSubject: 'ORGANIZATION',
          occurrenceId: 'occurrence',
          recordId: 'record',
          source: { issuer, namespace: 'akros-erp', recordType: 'CUSTOMER', routeRef: 'route' },
          sourceObservedAt: DateTime.makeUnsafe('2026-12-31T00:00:00.000Z'),
          statement: 'Declared organization',
          subjectKey: partySubjectKeyFromString('record'),
        },
      ],
    });
  expect(identifiers('symmy-akros')).toEqual([]);
  expect(identifiers('other')).toEqual([company]);
});

const dic = 'CZ01234567';
const identity = { countryCode: 'CZ', vatNumber: '01234567' };
const mock = (run: Parameters<typeof HttpClient.make>[0]) =>
  ViesCheckServiceLive.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, HttpClient.make(run))));

{
  let calls = 0;
  const layer = mock((request) => {
    calls += 1;
    expect(request.method).toBe('POST');
    expect(request.url).toBe('https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number');
    expect(request.headers['authorization']).toBeUndefined();
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, Response.json({ ...identity, address: 'Praha', name: 'Firma', valid: true })),
    );
  });
  it.layer(layer)('VIES positive response', (suite) => {
    suite.effect('a valid lookup coalesces with the company write and retains only status and the original time', () =>
      Effect.gen(function* checkCompany() {
        const service = yield* ViesCheckService;
        const [preview, saved] = yield* Effect.all(
          [service.check(dic), prepareVies([{ identifierType: 'CZ_DIC', value: 'cz01234567' }])],
          { concurrency: 2 },
        );
        expect(preview).toMatchObject({ address: 'Praha', dic, name: 'Firma', status: 'VALID' });
        expect(saved.get(dic)).toEqual({ checkedAt: preview.checkedAt, status: 'VALID' });
        yield* TestClock.adjust('4 minutes');
        expect(yield* service.check(dic)).toEqual(preview);
        expect(calls).toBe(1);
      }),
    );
  });
}
{
  const replies = [
    Response.json({}, { status: 429 }),
    Response.json({}, { status: 503 }),
    Response.json({ ...identity, valid: false, userError: 'MS_UNAVAILABLE' }),
    Response.json({ ...identity, valid: false, errorWrappers: [{ error: 'MS_MAX_CONCURRENT_REQ' }] }),
    Response.json({ ...identity, valid: false, vatNumber: '99999999' }),
    Response.json({ ...identity, valid: false, name: '---' }),
  ];
  const layer = mock((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, replies.shift() ?? Response.error())),
  );
  it.layer(layer)('VIES failure classification', (suite) => {
    suite.effect('only a matching negative response invalidates the DIČ; outages are not cached or retried', () =>
      Effect.gen(function* checkFailures() {
        const service = yield* ViesCheckService;
        for (const status of ['UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE', 'UNAVAILABLE', 'INVALID']) {
          const result = yield* service.check(dic);
          expect(result.status).toBe(status);
          expect(result.name).toBeUndefined();
        }
        expect(replies).toHaveLength(0);
      }),
    );
  });
}
it.layer(
  mock((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ ...identity, valid: true }))).pipe(
      Effect.delay('7 seconds'),
    ),
  ),
)('VIES Czech latency', (suite) => {
  suite.effect('an answer after seven seconds, usual for Czech numbers, still verifies the DIČ', () =>
    Effect.gen(function* slowAnswer() {
      const service = yield* ViesCheckService;
      const fiber = yield* service.check(dic).pipe(Effect.forkChild);
      yield* TestClock.adjust('7 seconds');
      expect((yield* Fiber.join(fiber)).status).toBe('VALID');
    }),
  );
});
it.layer(mock(() => Effect.never))('VIES timeout', (suite) => {
  suite.effect('a stalled member state returns UNAVAILABLE within the lookup budget', () =>
    Effect.gen(function* timeout() {
      const service = yield* ViesCheckService;
      const fiber = yield* service.check(dic).pipe(Effect.forkChild);
      yield* TestClock.adjust('12 seconds');
      expect((yield* Fiber.join(fiber)).status).toBe('UNAVAILABLE');
    }),
  );
});

{
  let calls = 0;
  const layer = mock((request) => {
    calls += 1;
    return calls === 1
      ? Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({ ...identity, valid: true })))
      : Effect.never;
  });
  it.layer(layer)('VIES bulk observations', (suite) => {
    suite.effect('one stalled lookup spends only one lookup budget and preserves prior evidence', () =>
      Effect.gen(function* bulk() {
        const values = [dic, dic, 'CZ11111111', 'CZ22222222'];
        const fiber = yield* prepareVies(values.map((value) => ({ identifierType: 'CZ_DIC', value }))).pipe(
          Effect.forkChild,
        );
        yield* TestClock.adjust('12 seconds');
        const observations = yield* Fiber.join(fiber);
        expect([...observations.values()].map(({ status }) => status)).toEqual(['VALID', 'UNAVAILABLE', 'UNAVAILABLE']);
        expect(calls).toBe(2);
      }),
    );
  });
}
