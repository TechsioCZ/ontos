import { assert, expect, it } from 'effect-rstest';
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { computeActionRequestHash } from '@app/core-runtime/actions/canonical-value-hash';
import { Effect, Option, Predicate, Redacted, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import {
  SymmyDemoCatalogBatchResponseSchema,
  SymmyDemoCategoriesBatchRequestSchema,
  SymmyDemoImageUrlSchema,
  SymmyDemoMediaUploadRequestSchema,
  SymmyDemoProductsBatchRequestSchema,
  SymmyDemoProductLookupSchema,
  SymmyDemoProductUpdatesSchema,
} from '../../api/symmy/demo-catalog-contract.ts';
import { symmyDemoCategoryId } from '../../api/symmy/demo-catalog-identity.ts';
import { readSymmyDemoCatalogRevision } from '../../api/symmy/demo-catalog-revision.ts';
import {
  executeSymmyDemoCategoriesBatch,
  executeSymmyDemoMediaUpload,
  executeSymmyDemoProductsBatch,
  executeSymmyDemoProductUpdates,
  symmyDemoCatalogOwnerOperation,
} from '../../api/symmy/demo-catalog.ts';
import type { SymmyDemoCatalogContext } from '../../api/symmy/demo-catalog.ts';
import type { SymmySourceReadScope } from '../../api/symmy/source-read-projections.ts';
import type { ImportSourceCatalogResultSchema } from '@app/merchandise/contracts/import-source-catalog';
import { ImportSourceCatalogPayloadSchema } from '@app/merchandise/contracts/import-source-catalog';
import { executeImportSourceCatalogWithAuthorization } from '@app/merchandise/apis/import-source-catalog-action/client';
import {
  ImportSourceCatalogActionAlreadyCommittedProblemSchema,
  ImportSourceCatalogActionCommitIndeterminateProblemSchema,
  ImportSourceCatalogActionConflictProblemSchema,
  ImportSourceCatalogActionForbiddenProblemSchema,
} from '@app/merchandise/apis/import-source-catalog-action';

const product = {
  active: true,
  category: 'New source category',
  lowStockThreshold: 0,
  name: 'An arbitrary newly imported product',
  priceMinor: 12_345,
  sku: 'SYMMY-NEW-987',
  stockTracked: false,
  taxClassificationCode: 'cz.vat.standard',
  unit: 'ks',
};
const sourceRequestDigest = 'a'.repeat(64);
type OwnerCommand = typeof ImportSourceCatalogPayloadSchema.Type.command;
const importedRow = (command: OwnerCommand) =>
  Predicate.isTagged(command, 'ImportNativeRows') ? command.rows[0] : undefined;
const scope: SymmySourceReadScope = {
  allowedOwnerOperations: [],
  issuerId: 'issuer-one',
  legalEntityId: '22222222-2222-4222-8222-222222222222',
  mappingVersion: '1',
  routeId: 'products-route',
  routeRevision: '1',
  sourceNamespace: 'new-products',
  tenantId: '11111111-1111-4111-8111-111111111111',
};

const context: SymmyDemoCatalogContext = {
  admission: {
    acquireOwnerAssertion: () =>
      Effect.succeed({
        apiBaseUrl: '/shell-super-app-api/module-api/merchandise/installed-release/merchandise-api',
        assertion: Redacted.make('fresh-company-assertion'),
        compositionRevision: 'a'.repeat(64),
      }),
    apiBaseUrl: '/unused-admission-base',
    assertion: Redacted.make('unused-admission-assertion'),
    compositionRevision: 'a'.repeat(64),
  },
  idempotencyKey: 'new-source-intent',
  newRequestIdentifier: Effect.succeed('catalog-unit-request'),
  scope: { ...scope, allowedOwnerOperations: [symmyDemoCatalogOwnerOperation] },
};

it('public import accepts an arbitrary new product, source category and HTTPS gallery', () => {
  const raw = {
    expectedRevision: 0,
    products: [{ ...product, categoryCode: 'never-preseeded-category', images: ['https://www.akros.cz/data/new.jpg'] }],
  };
  expect(
    Schema.encodeSync(SymmyDemoProductsBatchRequestSchema)(
      Schema.decodeUnknownSync(SymmyDemoProductsBatchRequestSchema)(raw),
    ),
  ).toEqual(raw);
  const categories = {
    categories: [
      { code: 'never-preseeded-category', name: 'New category', slug: 'new-category' },
      { code: 'child', name: 'Child category', parentCode: 'never-preseeded-category', slug: 'new-child' },
    ],
    expectedRevision: 0,
  };
  expect(
    Schema.encodeSync(SymmyDemoCategoriesBatchRequestSchema)(
      Schema.decodeUnknownSync(SymmyDemoCategoriesBatchRequestSchema)(categories),
    ),
  ).toEqual(categories);
});

it('gallery URL and batch bounds reject unsafe or oversized input before owner I/O', () => {
  for (const url of [
    'http://images.example.test/a.png',
    'https://user:password@images.example.test/a.png',
    'https://127.0.0.1/a.png',
    'https://[::1]/a.png',
    'https://localhost/a.png',
    'https://machine.local/a.png',
    'https://machine.internal/a.png',
    'https://images.example.test:444/a.png',
    'https://images.example.test/a.png#fragment',
    'data:image/png;base64,aGVsbG8=',
    'media:11111111-1111-4111-8111-111111111111',
    `https://images.example.test/${'x'.repeat(500)}`,
  ]) {
    assert.equal(Schema.is(SymmyDemoImageUrlSchema)(url), false, url);
  }
  assert.equal(Schema.is(SymmyDemoProductsBatchRequestSchema)({ expectedRevision: 0, products: [] }), false);
  assert.equal(
    Schema.is(SymmyDemoProductsBatchRequestSchema)({
      expectedRevision: 0,
      products: Array.from({ length: 17 }, () => product),
    }),
    false,
  );
  assert.equal(
    Schema.is(SymmyDemoProductsBatchRequestSchema)({
      expectedRevision: 0,
      products: [{ ...product, categoryCode: 'code', categoryId: 'native-id' }],
    }),
    false,
  );
});

it.effect('native source category ids are stable and isolate tenant, company, issuer, namespace and source route', () =>
  Effect.gen(function* categoryIdentity() {
    const id = yield* symmyDemoCategoryId(scope, 'source-category');
    assert.equal(yield* symmyDemoCategoryId(scope, 'source-category'), id);
    assert.ok(id.startsWith('symmy-'));
    assert.ok(id.length <= 300);
    for (const alternate of [
      { ...scope, tenantId: '33333333-3333-4333-8333-333333333333' },
      { ...scope, legalEntityId: '33333333-3333-4333-8333-333333333333' },
      { ...scope, issuerId: 'other-issuer' },
      { ...scope, sourceNamespace: 'other-namespace' },
      { ...scope, sourceRouteId: 'other-source-route' },
    ]) {
      assert.notEqual(yield* symmyDemoCategoryId(alternate, 'source-category'), id);
    }
    assert.notEqual(yield* symmyDemoCategoryId(scope, 'another-category'), id);
  }),
);

it('the dedicated owner action cannot issue staff order, price, unversioned product or gallery commands', () => {
  for (const command of [
    { _tag: 'ChangeOrderStatus', id: 'order', status: 'SHIPPED' },
    { _tag: 'ChangePrice', id: 'product', priceMinor: 1 },
    { _tag: 'UpdateProduct', id: 'product', patch: { name: 'Changed' } },
    { _tag: 'ImportNativeRows', rows: [{ _tag: 'UpdateProduct', id: 'product', patch: { name: 'Changed' } }] },
    { _tag: 'ImportNativeRows', rows: [] },
    { _tag: 'CreateProduct', ...product },
    { _tag: 'ChangeProductImages', change: { _tag: 'Set', images: [] }, id: 'product' },
    { _tag: 'ChangeProductImages', change: { _tag: 'Remove', image: 'media:asset' }, id: 'product' },
    {
      _tag: 'ImportNativeRows',
      rows: [{ _tag: 'CreateProduct', ...product, images: ['media:another-products-asset'] }],
    },
  ]) {
    assert.equal(
      Schema.is(ImportSourceCatalogPayloadSchema)({ command, expectedRevision: 0, sourceRequestDigest }),
      false,
      command._tag,
    );
  }
  assert.equal(
    Schema.is(ImportSourceCatalogPayloadSchema)({
      command: { _tag: 'ImportNativeRows', rows: [{ _tag: 'CreateProduct', ...product }] },
      expectedRevision: 0,
      sourceRequestDigest,
    }),
    true,
  );
});

it('the import action requires a SHA-256 source request digest', () => {
  const payload = {
    command: { _tag: 'ImportNativeRows', rows: [{ _tag: 'CreateProduct', ...product }] },
    expectedRevision: 0,
  };
  assert.equal(Schema.is(ImportSourceCatalogPayloadSchema)(payload), false);
  assert.equal(Schema.is(ImportSourceCatalogPayloadSchema)({ ...payload, sourceRequestDigest: 'not-a-digest' }), false);
});

it('image uploads retain CoreMedia rendition byte and dimension bounds', () => {
  const request = {
    expectedRevision: 0,
    image: { filename: 'photo.png', full: { contentBase64: 'iVBORw==' } },
    productId: 'native-product-id',
  };
  assert.equal(Schema.is(SymmyDemoMediaUploadRequestSchema)(request), true);
  assert.equal(
    Schema.is(SymmyDemoMediaUploadRequestSchema)({
      ...request,
      image: { ...request.image, full: { contentBase64: 'AAAA', width: 4097 } },
    }),
    false,
  );
  assert.equal(
    Schema.is(SymmyDemoMediaUploadRequestSchema)({
      ...request,
      image: { ...request.image, full: { contentBase64: 'A'.repeat(Math.ceil((5 * 1024 * 1024) / 3) * 4 + 4) } },
    }),
    false,
  );
});

it.effect('real owner client sends native creates with bearer, idempotency and composition headers', () =>
  Effect.gen(function* ownerRequest() {
    const calls: Request[] = [];
    const answer = {
      entityIds: ['native-product-id'],
      revision: 1,
      rows: [{ entityId: 'native-product-id', revision: 1 }],
    };
    const fetch: typeof globalThis.fetch = async (input, init) => {
      calls.push(new Request(input, init));
      return Response.json(answer);
    };
    const payload = yield* Schema.decodeUnknownEffect(ImportSourceCatalogPayloadSchema)({
      command: { _tag: 'ImportNativeRows', rows: [{ _tag: 'CreateProduct', ...product }] },
      expectedRevision: 0,
      sourceRequestDigest,
    });
    const result = yield* executeImportSourceCatalogWithAuthorization(
      payload,
      'Bearer fresh-owner-assertion',
      'catalog-import-test',
      {
        baseUrl: 'https://owner.example.test/merchandise-api',
        compositionRevision: 'a'.repeat(64),
        idempotencyKey: 'source-scoped-intent',
      },
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    assert.equal(calls.length, 1);
    const [request] = calls;
    assert.ok(request);
    assert.equal(request.url, 'https://owner.example.test/merchandise-api/merchandise/actions/import-source-catalog');
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.get('authorization'), 'Bearer fresh-owner-assertion');
    assert.equal(request.headers.get('idempotency-key'), 'source-scoped-intent');
    assert.equal(request.headers.get('x-ontos-composition-revision'), 'a'.repeat(64));
    assert.deepEqual(yield* Effect.promise(() => request.json()), payload);
    expect(result).toEqual(answer);
  }),
);

it.effect('owner denial, already committed and uncertain commit stay failures, never fake completion', () =>
  Effect.gen(function* ownerRefusals() {
    const detail = {
      detail: 'Owner outcome',
      title: 'Owner outcome',
      type: 'https://ontos.dev/problems/owner-outcome',
    };
    const problems = [
      ImportSourceCatalogActionForbiddenProblemSchema.make({
        ...detail,
        code: 'action_permission_denied',
        status: 403,
      }),
      ImportSourceCatalogActionAlreadyCommittedProblemSchema.make({
        ...detail,
        code: 'action_already_committed',
        invocationId: 'owner-invocation',
        resolution: 'REFRESH_GOVERNED_READS',
        retryCommand: false,
        status: 409,
      }),
      ImportSourceCatalogActionCommitIndeterminateProblemSchema.make({
        ...detail,
        invocationId: 'owner-invocation',
        resolution: 'RESOLVE_COMMIT',
        retryCommand: false,
        status: 503,
      }),
    ];
    const payload = yield* Schema.decodeUnknownEffect(ImportSourceCatalogPayloadSchema)({
      command: { _tag: 'ImportNativeRows', rows: [{ _tag: 'CreateProduct', ...product }] },
      expectedRevision: 0,
      sourceRequestDigest,
    });
    for (const problem of problems) {
      const fetch: typeof globalThis.fetch = async () =>
        Response.json(problem, { headers: { 'content-type': 'application/problem+json' }, status: problem.status });
      const error = yield* executeImportSourceCatalogWithAuthorization(
        payload,
        'Bearer denied',
        'catalog-import-test',
        {
          baseUrl: 'https://owner.example.test/merchandise-api',
          idempotencyKey: 'same-intent',
        },
      ).pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, fetch));
      assert.equal(Predicate.isTagged(error, problem._tag), true);
    }
  }),
);

it.effect(
  'public helpers create source categories, arbitrary products and bind native CoreMedia uploads in owner order',
  () =>
    Effect.gen(function* ownerWrites() {
      const calls: {
        command: typeof ImportSourceCatalogPayloadSchema.Type.command;
        expectedRevision: number;
        request: Request;
      }[] = [];
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        const payload = Schema.decodeUnknownSync(ImportSourceCatalogPayloadSchema)(await request.json());
        calls.push({ ...payload, request });
        if (Predicate.isTagged(payload.command, 'ChangeProductImages')) {
          return Response.json({
            entityIds: ['owner-created-product'],
            image: 'media:33333333-3333-4333-8333-333333333333',
            revision: calls.length,
          });
        }
        const row = importedRow(payload.command);
        const entityId = Predicate.isTagged(row, 'CreateCategory') ? row.id : 'owner-created-product';
        return Response.json({
          entityIds: [entityId],
          revision: calls.length,
          rows: [{ entityId, revision: calls.length }],
        });
      };
      const withOwnerFetch = <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
      const categories = yield* withOwnerFetch(
        executeSymmyDemoCategoriesBatch(
          context,
          yield* Schema.decodeUnknownEffect(SymmyDemoCategoriesBatchRequestSchema)({
            categories: [{ code: 'new', name: 'New category', slug: 'new-category' }],
            expectedRevision: 0,
          }),
        ),
      );
      const [created] = categories.items;
      assert.ok(created);
      const products = yield* withOwnerFetch(
        executeSymmyDemoProductsBatch(
          context,
          yield* Schema.decodeUnknownEffect(SymmyDemoProductsBatchRequestSchema)({
            expectedRevision: categories.revision,
            products: [{ ...product, categoryId: created.entityId }],
          }),
        ),
      );
      const uploaded = yield* withOwnerFetch(
        executeSymmyDemoMediaUpload(
          context,
          yield* Schema.decodeUnknownEffect(SymmyDemoMediaUploadRequestSchema)({
            expectedRevision: products.revision,
            image: { filename: 'new-product.png', full: { contentBase64: 'iVBORw==' } },
            productId: 'owner-created-product',
          }),
        ),
      );
      const [firstCall, secondCall, thirdCall] = calls;
      assert.equal(calls.length, 3);
      assert.ok(firstCall && secondCall);
      assert.equal(Predicate.isTagged(thirdCall?.command, 'ChangeProductImages'), true);
      assert.deepEqual(
        calls.map(({ expectedRevision }) => expectedRevision),
        [0, 1, 2],
      );
      const categoryRow = importedRow(firstCall.command);
      const productRow = importedRow(secondCall.command);
      assert.ok(Predicate.isTagged(categoryRow, 'CreateCategory'));
      assert.ok(Predicate.isTagged(productRow, 'CreateProduct'));
      assert.equal(productRow.categoryId, created.entityId);
      assert.equal(Option.isNone(categoryRow.parentId), true);
      for (const { request } of calls) {
        assert.equal(request.headers.get('authorization'), 'Bearer fresh-company-assertion');
        assert.equal(
          request.url,
          'https://symmy-owner-relay.invalid/module-api/merchandise/installed-release/merchandise-api/merchandise/actions/import-source-catalog',
        );
        assert.equal(request.headers.get('idempotency-key')?.length, 64);
      }
      assert.equal(new Set(calls.map(({ request }) => request.headers.get('idempotency-key'))).size, 3);
      assert.equal(uploaded.items[0]?.image, 'media:33333333-3333-4333-8333-333333333333');
      assert.equal(uploaded.legalEntityId, scope.legalEntityId);
      assert.equal(uploaded.tenantId, scope.tenantId);
    }),
);

const ownerPrincipal = Schema.decodeUnknownSync(
  TrustedPrincipalContextSchema.mapFields(({ legalEntityId, principalId, tenantId }) => ({
    legalEntityId,
    principalId,
    tenantId,
  })),
)({ ...scope, principalId: '33333333-3333-4333-8333-333333333333' });
const problemResponse = (problem: { readonly status: number }) =>
  Response.json(problem, { headers: { 'content-type': 'application/problem+json' }, status: problem.status });
type OwnerAnswer = typeof ImportSourceCatalogResultSchema.Encoded;
const refusal = (code: 'action_request_hash_conflict' | 'merchandise_lifecycle_conflict') =>
  problemResponse(
    ImportSourceCatalogActionConflictProblemSchema.make({
      code,
      detail: 'Refused',
      status: 409,
      title: 'Conflict',
      type: 'https://ontos.dev/problems/action-request-hash-conflict',
    }),
  );
const savedAt = (revision: number) => new Date(Date.UTC(2026, 11, 2) + revision).toISOString();
type NativeRow = Extract<OwnerCommand, { readonly _tag: 'ImportNativeRows' }>['rows'][number];
const rowName = (row: NativeRow | undefined) =>
  Predicate.isTagged(row, 'UpdateNativeProduct') ? row.patch.name : row?.name;

/**
 * The owner behind the real HTTP client and the published payload codec, with the Action's own request hash: receipts
 * by idempotency key, one company revision, and rows saved up to the first refused one.
 */
const nativeOwner = (initialRevision = 0) => {
  const attempts: { hash: string; key: string; revision: number; rows: number }[] = [];
  const receipts = new Map<string, { readonly answer: OwnerAnswer; readonly hash: string }>();
  const saved: { readonly id: string; readonly name: string | undefined }[] = [];
  const refusedNames = new Set<string>();
  /** Calls (counted from one) whose answer is lost after the owner committed it. */
  const lostAnswers = new Set<number>();
  let revision = initialRevision;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const payload = Schema.decodeUnknownSync(ImportSourceCatalogPayloadSchema)(await request.json());
    const key = request.headers.get('idempotency-key') ?? '';
    const hash = computeActionRequestHash({
      actionKey: 'demo.merchandise.import-source-catalog',
      normalizedPayload: Schema.encodeSync(ImportSourceCatalogPayloadSchema)(payload),
      owningModuleKey: 'demo.merchandise',
      principal: ownerPrincipal,
      schemaVersion: '1',
      target: {},
    });
    assert.ok(Predicate.isTagged(payload.command, 'ImportNativeRows'));
    const { rows } = payload.command;
    attempts.push({ hash, key, revision: payload.expectedRevision, rows: rows.length });
    const previous = receipts.get(key);
    if (previous !== undefined) {
      return previous.hash === hash ? Response.json(previous.answer) : refusal('action_request_hash_conflict');
    }
    const end = rows.findIndex((row) => refusedNames.has(rowName(row) ?? ''));
    const accepted = end === -1 ? rows : rows.slice(0, end);
    if (accepted.length === 0 || payload.expectedRevision !== revision) {
      return refusal('merchandise_lifecycle_conflict');
    }
    const answers = accepted.map((row) => {
      revision += 1;
      const entityId = Predicate.isTagged(row, 'CreateProduct') ? `product-${revision}` : row.id;
      saved.push({ id: entityId, name: rowName(row) });
      const answer = { entityId, revision };
      return Predicate.isTagged(row, 'UpdateNativeProduct') ? { ...answer, updatedAt: savedAt(revision) } : answer;
    });
    const answer = { entityIds: answers.map(({ entityId }) => entityId), revision, rows: answers };
    receipts.set(key, { answer, hash });
    if (lostAnswers.delete(attempts.length)) {
      return await Promise.reject(new TypeError('The connection was lost after the owner committed'));
    }
    return Response.json(answer);
  };
  const run = <A, E>(effect: Effect.Effect<A, E>) => effect.pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  return { attempts, lostAnswers, refusedNames, run, saved };
};
const namesOf = (count: number) => Array.from({ length: count }, (_, index) => `row-${index}`);

const nativeRoutes = {
  categories: (names: readonly string[], expectedRevision = 0, selected = context) =>
    executeSymmyDemoCategoriesBatch(
      selected,
      Schema.decodeUnknownSync(SymmyDemoCategoriesBatchRequestSchema)({
        categories: names.map((name) => ({ code: name, name, slug: name })),
        expectedRevision,
      }),
    ),
  products: (names: readonly string[], expectedRevision = 0, selected = context) =>
    executeSymmyDemoProductsBatch(
      selected,
      Schema.decodeUnknownSync(SymmyDemoProductsBatchRequestSchema)({
        expectedRevision,
        products: names.map((name) => ({ ...product, name, sku: name })),
      }),
    ),
  updates: (names: readonly string[], expectedRevision = 0, selected = context) =>
    executeSymmyDemoProductUpdates(
      selected,
      Schema.decodeUnknownSync(SymmyDemoProductUpdatesSchema)({
        expectedRevision,
        products: names.map((name) => ({
          expectedUpdatedAt: '2026-12-01T10:00:00.000Z',
          patch: { name },
          productId: `id-${name}`,
        })),
      }),
    ),
} as const;

for (const kind of ['categories', 'products', 'updates'] as const) {
  const batch = nativeRoutes[kind];

  it.effect(`${kind}: 500 rows cost three owner calls and are answered in request order`, () =>
    Effect.gen(function* manyRows() {
      const owner = nativeOwner(7);
      const names = namesOf(500);
      const result = yield* owner.run(batch(names, 7));
      assert.deepEqual(
        owner.attempts.map(({ revision, rows }) => [revision, rows]),
        [
          [7, 200],
          [207, 200],
          [407, 100],
        ],
      );
      assert.deepEqual(
        owner.saved.map(({ name }) => name),
        names,
      );
      assert.deepEqual(
        result.items.map(({ entityId, index, revision }) => [entityId, index, revision]),
        owner.saved.map(({ id }, index) => [id, index, 8 + index]),
      );
      assert.equal(result.revision, 507);
      expect(
        (yield* Schema.encodeEffect(SymmyDemoCatalogBatchResponseSchema)(result)).items.map(
          ({ updatedAt }) => updatedAt,
        ),
      ).toEqual(result.items.map(({ revision }) => (kind === 'updates' ? savedAt(revision) : undefined)));
    }),
  );

  it.effect(`${kind}: a retry after a lost answer replays the saved calls and applies no row twice`, () =>
    Effect.gen(function* lostAnswer() {
      const owner = nativeOwner();
      const names = namesOf(500);
      owner.lostAnswers.add(2);
      yield* owner.run(batch(names).pipe(Effect.flip));
      assert.equal(owner.attempts.length, 2);
      assert.equal(owner.saved.length, 400);
      const result = yield* owner.run(batch(names));
      assert.deepEqual(owner.attempts.slice(2, 4), owner.attempts.slice(0, 2));
      assert.equal(owner.attempts.length, 5);
      assert.deepEqual(
        owner.saved.map(({ name }) => name),
        names,
      );
      const again = yield* owner.run(batch(names));
      assert.deepEqual(again, result);
      assert.equal(owner.saved.length, 500);
    }),
  );

  it.effect(`${kind}: the first refused row ends the request with every earlier row saved`, () =>
    Effect.gen(function* refusedRow() {
      const owner = nativeOwner();
      const names = namesOf(500);
      owner.refusedNames.add('row-250');
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const conflict = yield* owner.run(batch(names).pipe(Effect.flip));
        assert.equal(Predicate.isTagged(conflict, 'ImportSourceCatalogActionConflictProblem'), true);
        // The first call, the rows before the refused one, and the refused row first in a call of its own.
        assert.equal(owner.attempts.length, 3 * (attempt + 1));
        assert.equal(owner.saved.length, 250);
      }
      owner.refusedNames.clear();
      const result = yield* owner.run(batch(names));
      assert.equal(result.items.length, 500);
      assert.deepEqual(
        owner.saved.map(({ name }) => name),
        names,
      );
    }),
  );

  it.effect(`${kind}: saved rows resume only for the original ordered request`, () =>
    Effect.gen(function* changedRequest() {
      const owner = nativeOwner();
      const original = namesOf(201);
      owner.refusedNames.add('row-200');
      yield* owner.run(batch(original).pipe(Effect.flip));
      const [first] = owner.attempts;
      assert.ok(first);
      const last = original.slice(0, 200);
      for (const changed of [
        last,
        [...original, 'extra'],
        [...original.slice(1), 'row-0'],
        [...last, 'edited'],
        ['edited', ...original.slice(1)],
      ]) {
        const start = owner.attempts.length;
        const conflict = yield* owner.run(batch(changed).pipe(Effect.flip));
        assert.equal(Predicate.isTagged(conflict, 'ImportSourceCatalogActionConflictProblem'), true);
        assert.equal(owner.attempts.length, start + 1);
        assert.equal(owner.attempts[start]?.key, first.key);
        assert.notEqual(owner.attempts[start]?.hash, first.hash);
        assert.equal(owner.saved.length, 200);
      }
      // Extending even a fully saved one-row request cannot append a write.
      const singleton = { ...context, idempotencyKey: 'completed-singleton' };
      yield* owner.run(batch(['delta'], 200, singleton));
      const extension = yield* owner.run(batch(['delta', 'epsilon'], 200, singleton).pipe(Effect.flip));
      assert.equal(Predicate.isTagged(extension, 'ImportSourceCatalogActionConflictProblem'), true);
      assert.equal(owner.saved.length, 201);
    }),
  );
}

const variantsOf = (sku: string, count: number) =>
  Array.from({ length: count }, (_, index) => ({
    attributes: '',
    name: `M${index}`,
    priceMinor: 100,
    sku: `${sku}-${index}`,
  }));

it.effect('a product counts its variants towards an owner call, and one heavier than a call goes alone', () =>
  Effect.gen(function* heavyRows() {
    const owner = nativeOwner();
    yield* owner.run(
      executeSymmyDemoProductsBatch(
        context,
        yield* Schema.decodeUnknownEffect(SymmyDemoProductsBatchRequestSchema)({
          expectedRevision: 0,
          products: [
            { ...product, sku: 'light' },
            { ...product, sku: 'heavy', variants: variantsOf('heavy', 1000) },
            { ...product, sku: 'half', variants: variantsOf('half', 99) },
            { ...product, sku: 'other-half', variants: variantsOf('other-half', 99) },
            { ...product, sku: 'last' },
          ],
        }),
      ),
    );
    assert.deepEqual(
      owner.attempts.map(({ rows }) => rows),
      [1, 1, 2, 1],
    );
  }),
);

it.effect('an owner answer that does not match the rows sent is never reported as saved', () =>
  Effect.gen(function* mismatchedAnswers() {
    const row = { entityId: 'id-row-0', revision: 1, updatedAt: savedAt(1) };
    for (const answer of [
      { entityIds: ['id-row-0'], revision: 1 },
      { entityIds: [], revision: 0, rows: [] },
      { entityIds: ['id-row-0'], revision: 2, rows: [row] },
      { entityIds: ['other'], revision: 1, rows: [{ ...row, entityId: 'other' }] },
      { entityIds: ['id-row-0'], revision: 1, rows: [{ entityId: 'id-row-0', revision: 1 }] },
      { entityIds: ['id-row-0', 'more'], revision: 2, rows: [row, { ...row, entityId: 'more', revision: 2 }] },
    ]) {
      const fetch: typeof globalThis.fetch = async () => Response.json(answer);
      const failure = yield* nativeRoutes
        .updates(['row-0'])
        .pipe(Effect.flip, Effect.provideService(FetchHttpClient.Fetch, fetch));
      assert.equal(Predicate.isTagged(failure, 'SymmyUnavailableProblem'), true);
    }
  }),
);

it.effect('missing company or owner enrollment is refused before obtaining any assertion', () =>
  Effect.gen(function* forbiddenScope() {
    let attempts = 0;
    const request = yield* Schema.decodeUnknownEffect(SymmyDemoCategoriesBatchRequestSchema)({
      categories: [{ code: 'new', name: 'New', slug: 'new' }],
      expectedRevision: 0,
    });
    const { legalEntityId: _unselected, ...withoutCompany } = context.scope;
    const acquireOwnerAssertion = () => {
      attempts += 1;
      return Effect.die('Unexpected assertion attempt');
    };
    for (const selected of [scope, withoutCompany]) {
      // The issuer callback is deliberately a defect if reached; a fail-closed branch must not invoke it.
      const deniedContext = {
        ...context,
        admission: {
          ...context.admission,
          acquireOwnerAssertion,
        },
        scope: selected,
      };
      const error = yield* executeSymmyDemoCategoriesBatch(deniedContext, request).pipe(Effect.flip);
      assert.equal(Predicate.isTagged(error, 'GatewayForbiddenProblem'), true);
    }
    assert.equal(attempts, 0);
  }),
);

it.effect('preflight rejects category cycles, foreign native ids and unconfigured image hosts without a write', () =>
  Effect.gen(function* preflightValidation() {
    let calls = 0;
    const fetch: typeof globalThis.fetch = async () => {
      calls += 1;
      return Response.json({});
    };
    const cycle = yield* Schema.decodeUnknownEffect(SymmyDemoCategoriesBatchRequestSchema)({
      categories: [
        { code: 'parent', name: 'Parent', parentCode: 'child', slug: 'parent' },
        { code: 'child', name: 'Child', parentCode: 'parent', slug: 'child' },
      ],
      expectedRevision: 0,
    });
    const cycleError = yield* executeSymmyDemoCategoriesBatch(context, cycle).pipe(
      Effect.flip,
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
    assert.equal(Predicate.isTagged(cycleError, 'SymmyInvalidProblem'), true);
    for (const extra of [
      { categoryId: yield* symmyDemoCategoryId({ ...scope, issuerId: 'foreign' }, 'new') },
      { images: ['https://unconfigured-image-host.example.test/new.png'] },
    ]) {
      const request = yield* Schema.decodeUnknownEffect(SymmyDemoProductsBatchRequestSchema)({
        expectedRevision: 0,
        products: [{ ...product, ...extra }],
      });
      const error = yield* executeSymmyDemoProductsBatch(context, request).pipe(
        Effect.flip,
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
      assert.ok(
        Predicate.isTagged(error, 'GatewayForbiddenProblem') || Predicate.isTagged(error, 'SymmyInvalidProblem'),
      );
    }
    assert.equal(calls, 0);
  }),
);

it.effect('a changed composition is refused before native transport and uncertain native writes remain uncertain', () =>
  Effect.gen(function* changedComposition() {
    let calls = 0;
    const problem = ImportSourceCatalogActionCommitIndeterminateProblemSchema.make({
      detail: 'Resolve the owner invocation before retrying',
      invocationId: 'uncertain-owner-invocation',
      resolution: 'RESOLVE_COMMIT',
      retryCommand: false,
      status: 503,
      title: 'Commit uncertain',
      type: 'https://ontos.dev/problems/action-commit-indeterminate',
    });
    const fetch: typeof globalThis.fetch = async () => {
      calls += 1;
      return Response.json(problem, { headers: { 'content-type': 'application/problem+json' }, status: 503 });
    };
    const request = yield* Schema.decodeUnknownEffect(SymmyDemoProductsBatchRequestSchema)({
      expectedRevision: 0,
      products: [product],
    });
    const changed = {
      ...context,
      admission: { ...context.admission, compositionRevision: 'b'.repeat(64) },
    };
    const staleError = yield* executeSymmyDemoProductsBatch(changed, request).pipe(
      Effect.flip,
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
    assert.equal(Predicate.isTagged(staleError, 'SymmyUnavailableProblem'), true);
    assert.equal(calls, 0);
    const uncertain = yield* executeSymmyDemoProductsBatch(context, request).pipe(
      Effect.flip,
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
    assert.equal(Predicate.isTagged(uncertain, 'ImportSourceCatalogActionCommitIndeterminateProblem'), true);
    assert.ok('retryCommand' in uncertain);
    assert.equal(uncertain.retryCommand, false);
    assert.equal(calls, 1);
  }),
);

it.effect('revision read returns actual company metadata with fresh authorization and no idempotency requirement', () =>
  Effect.gen(function* revisionRequest() {
    const calls: Request[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      calls.push(new Request(input, init));
      return Response.json({ legalEntityId: scope.legalEntityId, revision: 471, tenantId: scope.tenantId });
    };
    const result = yield* readSymmyDemoCatalogRevision({
      admission: context.admission,
      newRequestIdentifier: context.newRequestIdentifier,
      scope: context.scope,
    }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
    expect(result).toEqual({ legalEntityId: scope.legalEntityId, revision: 471, tenantId: scope.tenantId });
    const [request] = calls;
    assert.ok(request);
    assert.equal(
      request.url,
      'https://symmy-owner-relay.invalid/module-api/merchandise/installed-release/merchandise-api/reads/demo-catalog-revision',
    );
    assert.equal(request.headers.get('authorization'), 'Bearer fresh-company-assertion');
    assert.equal(request.headers.get('idempotency-key'), null);
    assert.equal(request.headers.get('cache-control'), 'no-store');
    assert.deepEqual(yield* Effect.promise(() => request.json()), {});
  }),
);

const foreignRevisionFetch: typeof globalThis.fetch = () =>
  Promise.resolve(
    Response.json({
      legalEntityId: '33333333-3333-4333-8333-333333333333',
      revision: 471,
      tenantId: scope.tenantId,
    }),
  );

it.effect('revision snapshots cannot cross the enrolled company boundary', () =>
  Effect.gen(function* revisionScope() {
    const error = yield* readSymmyDemoCatalogRevision(context).pipe(
      Effect.flip,
      Effect.provideService(FetchHttpClient.Fetch, foreignRevisionFetch),
    );
    assert.equal(Predicate.isTagged(error, 'SymmyUnavailableProblem'), true);
  }),
);

const nativeEdit = {
  expectedUpdatedAt: '2026-12-01T10:00:00.000Z',
  patch: { name: 'Šroub', variants: [{ description: 'Nerez A2', id: 'v1' }] },
  productId: 'native',
};
it('requires a single exact lookup and bounded, versioned, non-destructive product edits', () => {
  for (const lookup of [{}, { productId: ' ' }, { sku: ' ' }, { productId: 'another', sku: 'one' }]) {
    expect(Schema.is(SymmyDemoProductLookupSchema)(lookup)).toBe(false);
  }
  const child = { attributes: '', name: 'M6', priceMinor: 120, sku: product.sku.toLowerCase() };
  expect(
    Schema.is(SymmyDemoProductsBatchRequestSchema)({
      expectedRevision: 1,
      products: [{ ...product, variants: [child] }],
    }),
  ).toBe(false);
  const decode = Schema.decodeUnknownOption(SymmyDemoProductUpdatesSchema, { onExcessProperty: 'error' });
  for (const products of [
    [],
    [nativeEdit, nativeEdit],
    [{ patch: { name: 'blind' }, productId: 'native' }],
    ...[
      {},
      { sku: 'new' },
      { images: ['media:foreign'] },
      { variants: [] },
      { variants: [{ id: 'v1' }] },
      { variants: [{ id: 'v1', priceMinor: 1 }] },
      { variants: [{ catalogVariantId: 'different', id: 'v1', name: 'Edited' }] },
      { addVariants: [{ attributes: '', id: 'forged', name: 'New', priceMinor: 123, sku: 's' }] },
    ].map((patch) => [{ ...nativeEdit, patch }]),
  ]) {
    expect(Option.isNone(decode({ expectedRevision: 1, products }))).toBe(true);
  }
});

it.effect('accepts SEO texts of categories and products and sends the owner none', () =>
  Effect.gen(function* seoTexts() {
    const sent: unknown[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const body: unknown = await new Request(input, init).json();
      sent.push(body);
      const id = /"id":"(?<id>[^"]+)"/u.exec(JSON.stringify(body))?.groups?.['id'] ?? 'created';
      return Response.json({
        entityIds: [id],
        revision: 8,
        rows: [{ entityId: id, revision: 8, updatedAt: '2026-12-02T10:00:00.000Z' }],
      });
    };
    const withFetch = Effect.provideService(FetchHttpClient.Fetch, fetch);
    const strict = { onExcessProperty: 'error' } as const;
    const created = yield* Schema.decodeUnknownEffect(
      SymmyDemoProductsBatchRequestSchema,
      strict,
    )({ expectedRevision: 7, products: [{ ...product, seoDescription: null, seoTitle: 'Titulek' }] });
    yield* executeSymmyDemoProductsBatch(context, created).pipe(withFetch);
    // An edit of nothing but SEO texts still succeeds; it changes nothing.
    const edits = yield* Schema.decodeUnknownEffect(
      SymmyDemoProductUpdatesSchema,
      strict,
    )({ expectedRevision: 7, products: [{ ...nativeEdit, patch: { seoDescription: null, seoTitle: 'Titulek' } }] });
    yield* executeSymmyDemoProductUpdates(context, edits).pipe(withFetch);
    const categories = yield* Schema.decodeUnknownEffect(
      SymmyDemoCategoriesBatchRequestSchema,
      strict,
    )({
      categories: [
        { code: 'SEO', name: 'Šrouby', seoDescription: null, slug: 'srouby' },
        { code: 'PLAIN', name: 'Matice', slug: 'matice' },
      ],
      expectedRevision: 7,
    });
    yield* executeSymmyDemoCategoriesBatch(context, categories).pipe(withFetch);
    expect(sent).toMatchObject([
      { command: { rows: [{ _tag: 'CreateProduct' }] } },
      { command: { rows: [{ _tag: 'UpdateNativeProduct', patch: {} }] } },
      {
        command: {
          rows: [
            { _tag: 'CreateCategory', keepExisting: true, name: 'Šrouby' },
            { _tag: 'CreateCategory', keepExisting: false, name: 'Matice' },
          ],
        },
      },
      // The stub answers one row per call, so the second category goes again on its own.
      { command: { rows: [{ _tag: 'CreateCategory', name: 'Matice' }] } },
    ]);
    expect(JSON.stringify(sent)).not.toMatch(/seo(?:Title|Description)/u);
  }),
);

it.effect('looks up by variant SKU and returns native versions for idempotent edits under the selected company', () =>
  Effect.gen(function* nativeProducts() {
    const calls: Request[] = [];
    const updatedAt = '2026-12-02T10:00:00.000Z';
    const fetch: typeof globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      calls.push(request);
      if (request.url.endsWith('/reads/demo-catalog-revision')) {
        return Response.json({
          legalEntityId: scope.legalEntityId,
          products: [
            {
              ...product,
              archived: false,
              currentPriceMinor: 123,
              id: 'native',
              updatedAt: nativeEdit.expectedUpdatedAt,
              variants: [{ attributes: '', id: 'v1', name: 'M6', sku: 'ERP-V1' }],
            },
          ],
          revision: 7,
          tenantId: scope.tenantId,
        });
      }
      return Response.json({
        entityIds: ['native'],
        revision: 8,
        rows: [{ entityId: 'native', revision: 8, updatedAt }],
      });
    };
    const read = yield* readSymmyDemoCatalogRevision(context, { sku: 'ERP-V1' }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    );
    expect(read.products?.[0]?.variants?.[0]?.id).toBe('v1');
    const [lookup] = calls;
    assert.ok(lookup);
    expect(yield* Effect.promise(() => lookup.json())).toEqual({ lookup: { sku: 'ERP-V1' } });
    const body = yield* Schema.decodeUnknownEffect(SymmyDemoProductUpdatesSchema)({
      expectedRevision: read.revision,
      products: [nativeEdit],
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const saved = yield* executeSymmyDemoProductUpdates(context, body).pipe(
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
      expect((yield* Schema.encodeEffect(SymmyDemoCatalogBatchResponseSchema)(saved)).items).toEqual([
        { entityId: 'native', index: 0, outcome: 'APPLIED', revision: 8, updatedAt },
      ]);
    }
    const [, first, retry] = calls;
    assert.ok(first && retry);
    expect(first.headers.get('idempotency-key')).toBeTruthy();
    expect(first.headers.get('idempotency-key')).toBe(retry.headers.get('idempotency-key'));
    expect(yield* Effect.promise(() => first.json())).toMatchObject({
      command: {
        _tag: 'ImportNativeRows',
        rows: [
          {
            _tag: 'UpdateNativeProduct',
            expectedUpdatedAt: nativeEdit.expectedUpdatedAt,
            id: 'native',
            patch: nativeEdit.patch,
          },
        ],
      },
      expectedRevision: 7,
    });
  }),
);
