import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  decodeOpenApiDocument,
  describeStorefrontContract,
  storefrontContractBreaks,
} from '../../src/contract-baseline.ts';

/** What a test changes about the one route; the default is the released contract. */
interface Change {
  /** An added request field, and whether it must be sent. */
  readonly extra?: 'optional' | 'required' | 'requiredInsideOptional';
  /** An added response field. */
  readonly extraAnswer?: boolean;
  /** The response `id` type. */
  readonly idType?: string;
  /** A request `kind` enumeration; the released one is `A`, `B`. */
  readonly kinds?: readonly string[];
  /** The `limit` query parameter's type and whether it must be sent. */
  readonly limitRequired?: boolean;
  readonly limitType?: string;
  /** A response `name` field: kept, renamed to `title`, or kept but optional. */
  readonly name?: 'kept' | 'optional' | 'renamed';
  /** The path of the route. */
  readonly path?: string;
  /** The response `state` enumeration; the released one is `OPEN`, `DONE`. */
  readonly states?: readonly string[];
}

const documentOf = (change: Change = {}) => {
  const name = change.name ?? 'kept';
  const answerFields = Object.fromEntries([
    ['id', { type: change.idType ?? 'string' }],
    [name === 'renamed' ? 'title' : 'name', { type: 'string' }],
    ['note', { type: 'string' }],
    ['state', { enum: change.states ?? ['OPEN', 'DONE'], type: 'string' }],
    ...(change.extraAnswer === true ? [['extra', { type: 'number' }]] : []),
  ]);
  const extraField =
    change.extra === 'requiredInsideOptional'
      ? { properties: { inner: { type: 'string' } }, required: ['inner'], type: 'object' }
      : { type: 'string' };
  const bodyFields = Object.fromEntries([
    ['kind', { enum: change.kinds ?? ['A', 'B'], type: 'string' }],
    ['label', { type: 'string' }],
    ...(change.extra === undefined ? [] : [['extra', extraField]]),
  ]);
  return {
    paths: {
      '/commerce-storefront-api/readiness': { get: { operationId: 'foundation.readiness' } },
      [change.path ?? '/storefront/v1/things']: {
        parameters: [],
        post: {
          operationId: 'things.create',
          parameters: [
            {
              in: 'query',
              name: 'limit',
              required: change.limitRequired ?? false,
              schema: { type: change.limitType ?? 'integer' },
            },
          ],
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  properties: bodyFields,
                  required: [...(change.extra === 'required' ? ['extra'] : []), 'label'],
                  type: 'object',
                },
              },
            },
          },
          responses: {
            '200': {
              content: {
                'application/json': {
                  schema: {
                    properties: answerFields,
                    required: ['id', ...(name === 'optional' ? [] : [name === 'renamed' ? 'title' : 'name']), 'state'],
                    type: 'object',
                  },
                },
              },
            },
            '404': {
              content: { 'application/problem+json': { schema: { properties: { gone: {} }, type: 'object' } } },
            },
          },
        },
      },
    },
  };
};

const contractOf = (change: Change = {}) =>
  decodeOpenApiDocument(documentOf(change)).pipe(Effect.map((document) => describeStorefrontContract(document, '1')));

const breaksFor = (change: Change) =>
  Effect.gen(function* breaks() {
    return storefrontContractBreaks(yield* contractOf(), yield* contractOf(change));
  });

describe('Commerce Storefront contract baseline', () => {
  it.effect('describes the fields of each published route and no refusal or foundation route', () =>
    Effect.gen(function* described() {
      const released = yield* contractOf();
      expect(Object.keys(released.routes)).toStrictEqual(['things.create']);
      expect(released.routes['things.create']?.request).toMatchObject({
        'body.kind': { enum: ['A', 'B'], required: false, type: 'string' },
        'body.label': { enum: [], required: true, type: 'string' },
        'query.limit': { required: false, type: 'integer' },
      });
      expect(Object.keys(released.routes['things.create']?.response ?? {})).toStrictEqual([
        '200',
        '200.id',
        '200.name',
        '200.note',
        '200.state',
      ]);
    }),
  );

  it.effect('passes an unchanged contract, an added optional request field and any added response field', () =>
    Effect.gen(function* compatible() {
      expect(yield* breaksFor({})).toStrictEqual([]);
      expect(yield* breaksFor({ extra: 'optional' })).toStrictEqual([]);
      expect(yield* breaksFor({ extraAnswer: true })).toStrictEqual([]);
      expect(yield* breaksFor({ extra: 'requiredInsideOptional' })).toStrictEqual([]);
    }),
  );

  it.effect('fails a removed or renamed response field', () =>
    Effect.gen(function* renamed() {
      expect(yield* breaksFor({ name: 'renamed' })).toStrictEqual([
        'things.create: response field 200.name was removed or renamed',
      ]);
    }),
  );

  it.effect('fails a retyped field in either direction', () =>
    Effect.gen(function* retyped() {
      expect(yield* breaksFor({ idType: 'integer' })).toStrictEqual([
        'things.create: response field 200.id changed type from string to integer',
      ]);
      expect(yield* breaksFor({ limitType: 'string' })).toStrictEqual([
        'things.create: request field query.limit changed type from integer to string',
      ]);
    }),
  );

  it.effect('fails a request field made required or added as required, and a response field made optional', () =>
    Effect.gen(function* requiredness() {
      expect(yield* breaksFor({ limitRequired: true })).toStrictEqual([
        'things.create: request field query.limit was made required',
      ]);
      expect(yield* breaksFor({ extra: 'required' })).toStrictEqual([
        'things.create: request field body.extra was added as required',
      ]);
      expect(yield* breaksFor({ name: 'optional' })).toStrictEqual([
        'things.create: response field 200.name was made optional',
      ]);
    }),
  );

  it.effect('fails a request enumeration that narrows and a response enumeration that widens', () =>
    Effect.gen(function* enumerations() {
      expect(yield* breaksFor({ kinds: ['A'] })).toStrictEqual([
        'things.create: request field body.kind no longer accepts B',
      ]);
      expect(yield* breaksFor({ states: ['DONE', 'LOST', 'OPEN'] })).toStrictEqual([
        'things.create: response field 200.state may now answer LOST',
      ]);
      expect(yield* breaksFor({ kinds: ['A', 'B', 'C'] })).toStrictEqual([]);
      expect(yield* breaksFor({ states: ['OPEN'] })).toStrictEqual([]);
    }),
  );

  it.effect('fails a removed route and a moved route', () =>
    Effect.gen(function* routes() {
      expect(storefrontContractBreaks(yield* contractOf(), { routes: {}, version: '1' })).toStrictEqual([
        'things.create: the route was removed',
      ]);
      expect(yield* breaksFor({ path: '/storefront/v1/other' })).toStrictEqual([
        'things.create: moved from POST /storefront/v1/things to POST /storefront/v1/other',
      ]);
    }),
  );

  it.effect('describes a union of objects by the fields every alternative has', () =>
    Effect.gen(function* union() {
      const document = yield* decodeOpenApiDocument({
        paths: {
          '/storefront/v1/things': {
            post: {
              operationId: 'things.change',
              requestBody: {
                content: {
                  'application/json': {
                    schema: {
                      anyOf: [
                        {
                          properties: { label: { type: 'string' }, operation: { enum: ['add'], type: 'string' } },
                          required: ['label', 'operation'],
                          type: 'object',
                        },
                        {
                          properties: { operation: { enum: ['remove'], type: 'string' } },
                          required: ['operation'],
                          type: 'object',
                        },
                      ],
                    },
                  },
                },
              },
            },
          },
        },
      });
      const { routes } = describeStorefrontContract(document, '1');
      expect(routes['things.change']?.request).toMatchObject({
        'body.label': { required: false, type: 'string' },
        'body.operation': { enum: ['add', 'remove'], required: true, type: 'string' },
      });
    }),
  );
});
