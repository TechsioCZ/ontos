import { Context, Deferred, Effect, Exit, Fiber, Layer, Match, Option, Result, Schema, Scope } from 'effect';
import { expect, it } from 'effect-rstest';
import {
  RetrievalAuthoritySnapshotSchema,
  RetrievalBatchSchema,
  RetrievalCandidateSchema,
  RetrievalEvidenceSchema,
  RetrievalGroupPolicySchema,
  RetrievalRequestSchema,
  defaultOrdinaryPriority,
} from '../../src/search/retrieval/contracts.ts';
import type {
  RetrievalAuthoritySnapshot,
  RetrievalBatch,
  RetrievalCandidate,
  RetrievalEvidence,
  RetrievalGroupPolicy,
  RetrievalRequest,
  UnparsedRetrievalInput,
} from '../../src/search/retrieval/contracts.ts';
import {
  mergeRetrievalCandidates,
  applyRetrievalRerank,
  readAuthorizedRetrievalGroups,
} from '../../src/search/retrieval/merge.ts';
import type { RetrievalMergeOutcome } from '../../src/search/retrieval/merge.ts';
import { readRetrievalAuthority } from '../../src/search/retrieval/authority.ts';
import { CoreRetrievalCurrentAuthorityRead } from '../../src/search/retrieval/current-authority-read.ts';
import { resolveRetrievalReadiness } from '../../src/search/retrieval/ports.ts';
import type { RetrievalCapabilities } from '../../src/search/retrieval/ports.ts';
import { RetrievalSessionLive } from '../../src/search/retrieval/session-live.ts';
import { RetrievalSession } from '../../src/search/retrieval/session-internal.ts';
import { RetrievalBoundaryError } from '../../src/search/retrieval/errors.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const scope = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '40000000-0000-4000-8000-000000000009',
    authContextRef: 'better-auth-session:core-search-retrieval-test',
    authMethod: 'session',
    principalId: '40000000-0000-4000-8000-000000000008',
    tenantId,
  }),
  correlationId: 'core-search-retrieval-test',
};
const ref = (id: string, moduleId = 'test.owner') => ({
  moduleId,
  resourceId: id,
  resourceType: `${moduleId}.record`,
  tenantId,
});

const sourceBasis = (id: string) => ({
  field: 'public-description',
  locale: 'cs-CZ',
  origin: 'owner-source',
  ref: ref(`source-${id}`),
  representationId: 'published-text',
  representationRevision: 'representation-v1',
  revision: 'source-v1',
  use: 'customer-discovery',
});
const evidence = (
  id: string,
  kind: 'direct' | 'semantic' | 'current-exact-code' | 'historical-code',
): RetrievalEvidence =>
  Schema.decodeUnknownSync(RetrievalEvidenceSchema)({
    basis: sourceBasis(id),
    locator: { kind: 'entity' },
    ...Match.value(kind).pipe(
      Match.when('direct', () => ({ kind: 'lexical', mechanism: 'direct', slots: ['query-slot'] })),
      Match.when('current-exact-code', () => ({ attributedRef: ref(id), codeKind: 'sku', kind })),
      Match.when('historical-code', () => ({ attributedRef: ref(id), kind })),
      Match.when('semantic', () => ({ kind })),
      Match.exhaustive,
    ),
  });
const candidate = (
  id: string,
  items: readonly RetrievalEvidence[],
  overrides: Partial<typeof RetrievalCandidateSchema.Encoded> = {},
): RetrievalCandidate =>
  Schema.decodeUnknownSync(RetrievalCandidateSchema)({
    coherentSubject: ref(id),
    evidence: items,
    group: 'records',
    ref: ref(id),
    revision: 'result-v1',
    ...overrides,
  });
const request = (overrides: Partial<typeof RetrievalRequestSchema.Encoded> = {}): RetrievalRequest =>
  Schema.decodeUnknownSync(RetrievalRequestSchema)({
    consumer: 'test-consumer',
    groups: ['records'],
    hardPredicates: [],
    mode: 'EXPAND',
    paths: ['lexical', 'semantic'],
    requestBinding: 'trusted-query-policy-scope-v1',
    requiredTextSlots: ['query-slot'],
    tenantId,
    ...overrides,
  });
const authority = (
  candidates: readonly RetrievalCandidate[],
  input: RetrievalRequest = request(),
): RetrievalAuthoritySnapshot =>
  Schema.decodeUnknownSync(RetrievalAuthoritySnapshotSchema)({
    consumer: input.consumer,
    reads: candidates.map((item) => ({
      coherentSubject: item.coherentSubject,
      evidenceGrants: item.evidence.map((grantEvidence) => ({ evidence: grantEvidence })),
      group: item.group,
      predicateResults: input.hardPredicates.map((predicate) => ({
        coherentSubject: item.coherentSubject,
        predicate,
        status: 'satisfied',
      })),
      ref: item.ref,
      revision: item.revision,
    })),
    requestBinding: input.requestBinding,
    tenantId,
  });
const batch = (candidates: readonly RetrievalCandidate[], input = request()) =>
  Schema.decodeUnknownSync(RetrievalBatchSchema)({
    candidates,
    coverage: { kind: 'ann-top-k', limit: 20 },
    requestBinding: input.requestBinding,
  });
// Deterministic owner-boundary fixture, not a production authority issuer or provider implementation.
const issue = (current: UnparsedRetrievalInput, input: RetrievalRequest, batches: readonly RetrievalBatch[]) =>
  readRetrievalAuthority(scope, { batches, request: input }).pipe(
    Effect.provideService(CoreRetrievalCurrentAuthorityRead, {
      readCurrentAuthority: () => Effect.succeed(current),
    }),
  );
const mergeCurrent = Effect.fn('RetrievalTest.mergeCurrent')(function* buildCurrentFixtureMerge(input: {
  readonly authority: RetrievalAuthoritySnapshot;
  readonly batches: readonly RetrievalBatch[];
  readonly policies: readonly RetrievalGroupPolicy[];
  readonly request: RetrievalRequest;
}) {
  const verified = yield* issue(input.authority, input.request, input.batches);
  return yield* mergeRetrievalCandidates({ ...input, authority: verified });
});

const ready = (outcome: RetrievalMergeOutcome) => {
  expect(outcome.kind).toBe('ready');
  if (outcome.kind !== 'ready') {
    throw new Error('Expected ready merge');
  }
  return outcome;
};
const merge = (candidates: readonly RetrievalCandidate[], input = request(), current = authority(candidates, input)) =>
  mergeCurrent({
    authority: current,
    batches: [batch(candidates, input)],
    policies: [],
    request: input,
  });
const ids = (outcome: RetrievalMergeOutcome) =>
  ready(outcome).groups.flatMap((group) => group.hits.map((hit) => hit.ref.resourceId));

const mergeWithOwnerPrices = (
  paths: RetrievalRequest['paths'],
  candidates: readonly RetrievalCandidate[],
  pricesCzk: ReadonlyMap<string, number>,
) => {
  const input = request({
    hardPredicates: [
      {
        currency: 'CZK',
        id: 'maximum-price',
        kind: 'price',
        operator: 'lte',
        ownerModuleId: 'test.owner',
        value: 3000,
      },
    ],
    paths,
  });
  const snapshot = authority(candidates, input);
  return merge(candidates, input, {
    ...snapshot,
    reads: snapshot.reads.map((read) => ({
      ...read,
      predicateResults: read.predicateResults.map((result) => {
        const price = pricesCzk.get(result.coherentSubject.resourceId);
        const { predicate } = result;
        if (
          price === undefined ||
          predicate.kind !== 'price' ||
          predicate.currency !== 'CZK' ||
          predicate.operator !== 'lte'
        ) {
          return { ...result, status: 'unavailable' as const };
        }
        return { ...result, status: price <= predicate.value ? ('satisfied' as const) : ('not-satisfied' as const) };
      }),
    })),
  });
};

const lexicalSlotEvidence = (id: string, value: string): RetrievalEvidence =>
  Schema.decodeUnknownSync(RetrievalEvidenceSchema)({
    basis: sourceBasis(id),
    kind: 'lexical',
    locator: { kind: 'entity' },
    mechanism: 'direct',
    slots: [value],
  });

it.layer(RetrievalSessionLive)('shared Core retrieval', (suite) => {
  suite.effect(
    'EXPAND adds semantic-only members while RANK_ONLY uses semantic evidence only for existing members',
    () =>
      Effect.gen(function* exerciseRetrievalCase1() {
        const lexical = candidate('lexical', [evidence('lexical', 'direct'), evidence('lexical', 'semantic')]);
        const semantic = candidate('semantic', [evidence('semantic', 'semantic')]);
        expect(ids(yield* merge([semantic, lexical]))).toEqual(['lexical', 'semantic']);
        const rankOnly = ready(yield* merge([semantic, lexical], request({ mode: 'RANK_ONLY' })));
        expect(rankOnly.groups[0]?.hits.map((hit) => hit.ref.resourceId)).toEqual(['lexical']);
        expect(rankOnly.groups[0]?.hits[0]?.evidence.map((item) => item.kind).toSorted()).toEqual([
          'lexical',
          'semantic',
        ]);
      }),
  );

  suite.effect('merges source evidence deterministically regardless of batch and input order', () =>
    Effect.gen(function* exerciseRetrievalCase2() {
      const first = candidate('a', [evidence('a', 'direct')]);
      const second = candidate('a', [evidence('a', 'semantic')]);
      const other = candidate('b', [evidence('b', 'direct')]);
      const current = authority([candidate('a', [...first.evidence, ...second.evidence]), other]);
      const forward = yield* merge([first, second, other], request(), current);
      const reverse = yield* mergeCurrent({
        authority: current,
        batches: [batch([other, second]), batch([first])],
        policies: [],
        request: request(),
      });
      expect(reverse).toEqual(forward);
      expect(ids(forward)).toEqual(['a', 'b']);
      expect(ready(forward).groups[0]?.hits[0]?.evidence).toHaveLength(2);
    }),
  );

  suite.effect('merges only current granted representations of one source across batches', () =>
    Effect.gen(function* mergeRepresentations() {
      const source = evidence('a', 'direct');
      const text = yield* Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
        ...source,
        locator: { kind: 'text-span', length: 4, offsetUnit: 'bytes', start: 17 },
      });
      const cellAt = (representationRevision: string) =>
        Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
          ...source,
          basis: { ...source.basis, representationId: 'published-cells', representationRevision },
          locator: { column: 'B', kind: 'table-cell', row: 3, table: 'items' },
        });
      const cell = yield* cellAt('representation-v2');
      const stale = yield* cellAt('representation-v1');
      const first = batch([candidate('a', [text])]);
      const second = batch([candidate('a', [cell]), candidate('a', [stale])]);
      const input = { authority: authority([candidate('a', [text, cell])]), policies: [], request: request() };
      const forward = ready(yield* mergeCurrent({ ...input, batches: [first, second] }));
      expect(yield* mergeCurrent({ ...input, batches: [second, first, first] })).toEqual(forward);
      expect(ids(forward)).toEqual(['a']);
      const retained = forward.groups[0]?.hits[0]?.evidence;
      expect(retained).toHaveLength(2);
      expect(retained).toContainEqual(text);
      expect(retained).toContainEqual(cell);
    }),
  );

  suite.effect('keeps distinct granted cells matching the same lexical slot on one result', () =>
    Effect.gen(function* retainGrantedCells() {
      const basis = { ...sourceBasis('ledger'), field: 'balance', representationId: 'published-cells' };
      const cell = (row: number, column: string, revision = basis.revision) =>
        Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
          ...evidence('ledger', 'direct'),
          basis: { ...basis, revision },
          locator: { column, kind: 'table-cell', row, table: 'balances' },
        });
      const first = yield* cell(3, 'B');
      const second = yield* cell(4, 'B');
      const adjacent = yield* cell(3, 'C');
      const stale = yield* cell(4, 'B', 'source-v0');
      const granted = candidate('ledger', [first, second]);
      const mergeCells = (rows: readonly (readonly RetrievalEvidence[])[]) =>
        mergeCurrent({
          authority: authority([granted]),
          batches: rows.map((cells) => batch([candidate('ledger', cells)])),
          policies: [],
          request: request(),
        }).pipe(Effect.map(ready));
      expect(ids(yield* mergeCells([[adjacent, stale]]))).toEqual([]);
      const outcome = yield* mergeCells([
        [adjacent, first],
        [stale, second, first],
      ]);
      expect(ids(outcome)).toEqual(['ledger']);
      const hit = outcome.groups[0]?.hits[0];
      expect(hit).toMatchObject({ ref: granted.ref, revision: granted.revision });
      expect(hit?.evidence).toHaveLength(2);
      expect(hit?.evidence).toContainEqual(first);
      expect(hit?.evidence).toContainEqual(second);
      expect(hit?.evidence).not.toContainEqual(adjacent);
      expect(hit?.evidence).not.toContainEqual(stale);
    }),
  );

  suite.effect('deduplicates owner-qualified identities, never same ids belonging to distinct owners', () =>
    Effect.gen(function* exerciseRetrievalCase3() {
      const a = candidate('same-id', [evidence('a', 'direct')]);
      const b = candidate('same-id', [evidence('b', 'direct')], {
        coherentSubject: ref('same-id', 'another.owner'),
        ref: ref('same-id', 'another.owner'),
      });
      const hits = ready(yield* merge([a, b])).groups[0]?.hits;
      expect(hits).toHaveLength(2);
      expect(hits?.map((hit) => hit.ref.moduleId).toSorted()).toEqual(['another.owner', 'test.owner']);
    }),
  );

  suite.effect('keeps result groups independent and exposes no common score', () =>
    Effect.gen(function* exerciseRetrievalCase4() {
      const a = candidate('same', [evidence('a', 'direct')]);
      const b = candidate('same', [evidence('b', 'semantic')], { group: 'documents' });
      const input = request({ groups: ['records', 'documents'] });
      const output = ready(yield* merge([a, b], input));
      expect(output.groups.map((group) => [group.group, group.hits.length])).toEqual([
        ['records', 1],
        ['documents', 1],
      ]);
      expect(output.groups[0]?.hits[0]).not.toHaveProperty('score');
    }),
  );

  suite.effect(
    'preserves Current exact code above tenant-adjusted ordinary priority and adversarial rerank order',
    () =>
      Effect.gen(function* exerciseRetrievalCase5() {
        const exact = candidate('exact', [evidence('exact', 'current-exact-code')]);
        const historical = candidate('historical', [evidence('historical', 'historical-code')]);
        const semantic = candidate('semantic', [evidence('semantic', 'semantic')]);
        const direct = candidate('direct', [evidence('direct', 'direct')]);
        const peer = candidate('peer', [evidence('peer', 'direct')]);
        const candidates = [direct, peer, historical, semantic, exact];
        const policy = yield* Schema.decodeUnknownEffect(RetrievalGroupPolicySchema)({
          group: 'records',
          ordinaryPriority: ['semantic', ...defaultOrdinaryPriority.filter((reason) => reason !== 'semantic')],
        });
        const output = ready(
          yield* mergeCurrent({
            authority: authority(candidates),
            batches: [batch(candidates)],
            policies: [policy],
            request: request(),
          }),
        );
        expect(output.groups[0]?.hits.map((hit) => hit.ref.resourceId)).toEqual([
          'exact',
          'semantic',
          'direct',
          'peer',
          'historical',
        ]);
        const reranked = yield* applyRetrievalRerank({
          groups: output.groups,
          orders: [
            { group: policy.group, orderedRefs: [historical.ref, peer.ref, direct.ref, semantic.ref, exact.ref] },
          ],
          policies: [policy],
        });
        expect(reranked.kind).toBe('ready');
        if (reranked.kind === 'ready') {
          const hits = reranked.groups[0]?.hits;
          expect(hits?.map((hit) => hit.ref)).toEqual([exact.ref, semantic.ref, peer.ref, direct.ref, historical.ref]);
          expect(hits?.[0]?.evidence).toEqual(exact.evidence);
        }
      }),
  );

  suite.effect('accepts a real rerank permutation within a group but rejects added or duplicate identities', () =>
    Effect.gen(function* exerciseRetrievalCase6() {
      const a = candidate('a', [evidence('a', 'direct')]);
      const b = candidate('b', [evidence('b', 'direct')]);
      const output = ready(yield* merge([b, a]));
      const reranked = yield* applyRetrievalRerank({
        groups: output.groups,
        orders: [{ group: a.group, orderedRefs: [b.ref, a.ref] }],
        policies: [],
      });
      expect(reranked.kind).toBe('ready');
      if (reranked.kind === 'ready') {
        expect(reranked.groups[0]?.hits.map((hit) => hit.ref.resourceId)).toEqual(['b', 'a']);
        expect(reranked.groups[0]?.hits[0]?.evidence).toEqual(b.evidence);
        expect(reranked.groups[0]?.ranking).toBe('reranked');
      }
      for (const orderedRefs of [
        [a.ref, a.ref],
        [a.ref, ref('unretrieved')],
      ]) {
        expect(
          yield* applyRetrievalRerank({
            groups: output.groups,
            orders: [{ group: a.group, orderedRefs }],
            policies: [],
          }),
        ).toEqual({ kind: 'unavailable', reason: 'invalid-rerank-permutation' });
      }
    }),
  );

  suite.effect('hidden evidence cannot change membership, ordering or output under a counterfactual', () =>
    Effect.gen(function* exerciseRetrievalCase7() {
      const a = candidate('a', [evidence('a', 'direct')]);
      const b = candidate('b', [evidence('b', 'semantic')]);
      const safe = yield* merge([b, a]);
      const hidden = candidate('hidden', [evidence('hidden', 'current-exact-code')]);
      const mixed = candidate('b', [...b.evidence, evidence('hidden', 'direct')]);
      // The trusted owner discloses only the original safe evidence.
      const current = authority([a, b]);
      expect(yield* merge([hidden, mixed, a], request(), current)).toEqual(safe);
      const changedHidden = candidate('hidden', [evidence('changed-secret', 'semantic')]);
      expect(yield* merge([a, mixed, changedHidden], request(), current)).toEqual(safe);
    }),
  );

  suite.effect('denied evidence cannot complete lexical AND slots or improve semantic-only priority', () =>
    Effect.gen(function* exerciseRetrievalCase8() {
      const partial = yield* Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
        basis: sourceBasis('partial'),
        kind: 'lexical',
        locator: { kind: 'entity' },
        mechanism: 'direct',
        slots: ['slot-one'],
      });
      const semantic = candidate('a', [partial, evidence('a', 'semantic')]);
      const lexical = candidate('z', [
        yield* Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
          basis: sourceBasis('z'),
          kind: 'lexical',
          locator: { kind: 'entity' },
          mechanism: 'typo',
          slots: ['slot-one', 'slot-two'],
        }),
      ]);
      const input = request({ requiredTextSlots: ['slot-one', 'slot-two'] });
      const output = ready(yield* merge([semantic, lexical], input));
      expect(output.groups[0]?.hits.map((hit) => [hit.ref.resourceId, hit.membership])).toEqual([
        ['z', 'lexical'],
        ['a', 'semantic'],
      ]);
      expect(ids(yield* merge([semantic, lexical], { ...input, mode: 'RANK_ONLY' }))).toEqual(['z']);
    }),
  );

  suite.effect('J1-02: enforces the owner price ceiling of 3000 CZK on every membership path', () =>
    Effect.gen(function* enforcePriceCeiling() {
      const id = 'product';
      const prefix = yield* Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
        attributedRef: ref(id),
        basis: sourceBasis(id),
        codeKind: 'sku',
        kind: 'code-prefix',
        locator: { kind: 'entity' },
      });
      const visual = yield* Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
        basis: sourceBasis(id),
        kind: 'visual',
        locator: { kind: 'image' },
      });
      const page = yield* Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
        ...evidence(id, 'direct'),
        locator: { kind: 'document-page', page: 1 },
      });
      for (const [path, membership, proof] of [
        ['lexical', 'lexical', evidence(id, 'direct')],
        ['lexical', 'current-exact-code', evidence(id, 'current-exact-code')],
        ['lexical', 'historical-code', evidence(id, 'historical-code')],
        ['lexical', 'code-prefix', prefix],
        ['semantic', 'semantic', evidence(id, 'semantic')],
        ['visual', 'visual', visual],
        ['document', 'lexical', page],
      ] as const) {
        const items = [candidate(id, [proof])];
        const accepted = ready(yield* mergeWithOwnerPrices([path], items, new Map([[id, 3000]])));
        expect(
          accepted.groups.flatMap((group) => group.hits.map((hit) => [hit.ref.resourceId, hit.membership])),
        ).toEqual([[id, membership]]);
        expect(ids(yield* mergeWithOwnerPrices([path], items, new Map([[id, 3001]])))).toEqual([]);
      }
      const hybrid = [
        candidate('drill', [evidence('drill', 'direct')]),
        candidate('other', [evidence('other', 'semantic')]),
      ];
      const prices = new Map([
        ['drill', 3000],
        ['other', 2999],
      ]);
      expect(ids(yield* mergeWithOwnerPrices(['lexical', 'semantic'], hybrid, prices))).toEqual(['drill', 'other']);
      prices.set('other', 3001);
      expect(ids(yield* mergeWithOwnerPrices(['lexical', 'semantic'], hybrid, prices))).toEqual(['drill']);
    }),
  );

  suite.effect('requires every hard predicate on the same owner-confirmed subject before membership or ranking', () =>
    Effect.gen(function* exerciseRetrievalCase9() {
      const input = request({
        hardPredicates: [
          {
            currency: 'CZK',
            id: 'maximum-price',
            kind: 'price',
            operator: 'lte',
            ownerModuleId: 'test.owner',
            value: 3000,
          },
          { id: 'in-stock', kind: 'availability', ownerModuleId: 'test.owner', required: true },
          {
            field: 'diameter',
            id: 'diameter',
            kind: 'quantity',
            operator: 'eq',
            ownerModuleId: 'test.owner',
            unit: 'mm',
            value: 8,
          },
          { id: 'identity', kind: 'identity', ownerModuleId: 'test.owner', ref: ref('expensive') },
          {
            from: ref('expensive'),
            id: 'relation',
            kind: 'relation',
            ownerModuleId: 'test.owner',
            relationType: 'owner-confirmed-variant',
            to: ref('variant'),
          },
          {
            id: 'coherence',
            kind: 'owner-rule',
            ownerModuleId: 'test.owner',
            rule: 'coherent-variant',
            ruleRevision: 'v1',
          },
        ],
      });
      const exact = candidate('expensive', [evidence('expensive', 'current-exact-code')]);
      const approved = authority([exact], input);
      expect(ids(yield* merge([exact], input, approved))).toEqual(['expensive']);
      for (const status of ['not-satisfied', 'unavailable']) {
        const denied = yield* Schema.decodeUnknownEffect(RetrievalAuthoritySnapshotSchema)({
          ...approved,
          reads: approved.reads.map((read) => ({
            ...read,
            predicateResults: read.predicateResults.map((proof) => ({ ...proof, status })),
          })),
        });
        expect(ids(yield* merge([exact], input, denied))).toEqual([]);
      }
      const incoherent = yield* Schema.decodeUnknownEffect(RetrievalAuthoritySnapshotSchema)({
        ...approved,
        reads: approved.reads.map((read) => ({
          ...read,
          predicateResults: read.predicateResults.map((proof, index) => ({
            ...proof,
            coherentSubject: index === 0 ? exact.coherentSubject : ref('another-variant'),
          })),
        })),
      });
      expect(ids(yield* merge([exact], input, incoherent))).toEqual([]);
      const missing = { ...approved, reads: approved.reads.map((read) => ({ ...read, predicateResults: [] })) };
      expect(ids(yield* merge([exact], input, missing))).toEqual([]);
      const contradictory = yield* Schema.decodeUnknownEffect(RetrievalAuthoritySnapshotSchema)({
        ...approved,
        reads: approved.reads.map((read) => ({
          ...read,
          predicateResults: [
            ...read.predicateResults,
            ...read.predicateResults.map((proof) => ({ ...proof, status: 'not-satisfied' })),
          ],
        })),
      });
      expect(ids(yield* merge([exact], input, contradictory))).toEqual([]);
    }),
  );

  suite.effect('does not reuse a predicate proof for a different threshold with the same predicate id', () =>
    Effect.gen(function* exerciseRetrievalCase10() {
      const input = request({
        hardPredicates: [
          { currency: 'CZK', id: 'price', kind: 'price', operator: 'lte', ownerModuleId: 'test.owner', value: 5000 },
        ],
      });
      const item = candidate('item', [evidence('item', 'semantic')]);
      const current = authority([item], input);
      const stricter = request({
        ...input,
        hardPredicates: [
          { currency: 'CZK', id: 'price', kind: 'price', operator: 'lte', ownerModuleId: 'test.owner', value: 3000 },
        ],
      });
      expect(ids(yield* merge([item], stricter, current))).toEqual([]);
    }),
  );

  suite.effect('rejects stale result and stale source revisions rather than treating a reference as permission', () =>
    Effect.gen(function* exerciseRetrievalCase11() {
      const item = candidate('item', [evidence('item', 'direct')]);
      const current = authority([item]);
      const staleResult = yield* Schema.decodeUnknownEffect(RetrievalCandidateSchema)({
        ...item,
        revision: 'result-v0',
      });
      expect(ids(yield* merge([staleResult], request(), current))).toEqual([]);
      const staleEvidence = yield* Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
        ...item.evidence[0],
        basis: { ...sourceBasis('item'), revision: 'source-v0' },
      });
      expect(ids(yield* merge([candidate('item', [staleEvidence])], request(), current))).toEqual([]);
      const staleRepresentation = yield* Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
        ...item.evidence[0],
        basis: { ...sourceBasis('item'), representationRevision: 'representation-v0' },
      });
      expect(ids(yield* merge([candidate('item', [staleRepresentation])], request(), current))).toEqual([]);
      expect(ids(yield* merge([item], request(), { ...current, reads: [] }))).toEqual([]);
    }),
  );

  suite.effect('fails closed on an authority or candidate request-binding mismatch', () =>
    Effect.gen(function* exerciseRetrievalCase12() {
      const item = candidate('item', [evidence('item', 'semantic')]);
      const invalidAuthority = yield* Effect.result(
        issue({ ...authority([item]), requestBinding: 'old-query' }, request(), [batch([item])]),
      );
      expect(Result.isFailure(invalidAuthority)).toBe(true);
      expect(
        yield* mergeCurrent({
          authority: authority([item]),
          batches: [{ ...batch([item]), requestBinding: 'different-query' }],
          policies: [],
          request: request(),
        }),
      ).toEqual({ kind: 'unavailable', reason: 'candidate-binding' });
    }),
  );

  suite.effect('ignores inactive groups and cross-tenant candidates before influence', () =>
    Effect.gen(function* exerciseRetrievalCase13() {
      const a = candidate('a', [evidence('a', 'direct')]);
      const inactive = candidate('inactive', [evidence('inactive', 'current-exact-code')], { group: 'disabled' });
      const otherTenant = candidate('foreign', [evidence('foreign', 'current-exact-code')], {
        ref: { ...ref('foreign'), tenantId: '10000000-0000-4000-8000-000000000002' },
      });
      expect(ids(yield* merge([inactive, otherTenant, a]))).toEqual(['a']);
    }),
  );

  suite.effect('does not accept semantic influence unless that path was explicitly requested', () =>
    Effect.gen(function* exerciseRetrievalCase14() {
      const semantic = candidate('semantic', [evidence('semantic', 'semantic')]);
      expect(ids(yield* merge([semantic], request({ paths: ['lexical'] })))).toEqual([]);
    }),
  );

  suite.effect('admits unchanged invoice evidence only while the owner confirms an outstanding balance', () =>
    Effect.gen(function* invoiceSettlement() {
      const csv = yield* Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
        ...evidence('invoice-csv', 'direct'),
        basis: { ...sourceBasis('invoice-csv'), field: 'balance', representationId: 'csv-cells' },
        locator: { column: 'B', kind: 'table-cell', row: 3, table: 'invoice-totals' },
      });
      const ocr = yield* Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
        basis: { ...sourceBasis('invoice-document'), field: 'balance', origin: 'ocr' },
        kind: 'semantic',
        locator: { column: 'B', kind: 'table-cell', page: 1, row: 3, table: 'invoice-totals' },
      });
      for (const [path, cell] of [
        ['document', csv],
        ['semantic', ocr],
      ] as const) {
        const invoice = candidate('invoice-42', [cell]);
        const input = request({
          hardPredicates: [
            {
              id: 'outstanding',
              kind: 'owner-rule',
              ownerModuleId: 'test.owner',
              rule: 'invoice-outstanding',
              ruleRevision: 'v1',
            },
          ],
          paths: [path],
        });
        const batches = [batch([invoice], input)];
        const snapshot = authority([invoice], input);
        const settlements = new Map<string, 'outstanding' | 'settled'>([[invoice.ref.resourceId, 'outstanding']]);
        const currentDecision = (result: RetrievalAuthoritySnapshot['reads'][number]['predicateResults'][number]) => {
          const { predicate } = result;
          const settlement = settlements.get(result.coherentSubject.resourceId);
          if (settlement === undefined || predicate.kind !== 'owner-rule' || predicate.rule !== 'invoice-outstanding') {
            return { ...result, status: 'unavailable' as const };
          }
          return {
            ...result,
            status: settlement === 'outstanding' ? ('satisfied' as const) : ('not-satisfied' as const),
          };
        };
        const retrieve = () =>
          mergeCurrent({
            authority: {
              ...snapshot,
              reads: snapshot.reads.map((read) => ({
                ...read,
                predicateResults: read.predicateResults.map(currentDecision),
              })),
            },
            batches,
            policies: [],
            request: input,
          });

        const outstanding = ready(yield* retrieve());
        expect(ids(outstanding)).toEqual(['invoice-42']);
        expect(outstanding.groups[0]?.hits[0]).toMatchObject({ evidence: [cell], ref: invoice.ref });
        settlements.set(invoice.ref.resourceId, 'settled');
        expect(ids(yield* retrieve())).toEqual([]);
        settlements.delete(invoice.ref.resourceId);
        expect(ids(yield* retrieve())).toEqual([]);
      }
    }),
  );

  suite.effect('keeps real document/table/image locators and derived origin without asserting owner truth', () =>
    Effect.gen(function* exerciseRetrievalCase15() {
      const tableEvidence = yield* Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
        basis: { ...sourceBasis('document'), origin: 'ocr' },
        kind: 'semantic',
        locator: { column: 'B', kind: 'table-cell', page: 17, row: 3, table: 'invoice-lines' },
      });
      const imageEvidence = yield* Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
        basis: sourceBasis('image'),
        kind: 'visual',
        locator: { kind: 'image', region: { coordinateSystem: 'pixels', height: 40, width: 20, x: 10, y: 30 } },
      });
      const derived = yield* Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
        basis: { ...sourceBasis('caption'), origin: 'model-derived' },
        kind: 'semantic',
        locator: { kind: 'image' },
      });
      const item = candidate('document', [tableEvidence, imageEvidence, derived]);
      const output = ready(yield* merge([item], request({ paths: ['semantic', 'visual'] })));
      expect(output.groups[0]?.hits[0]?.evidence).toEqual(
        expect.arrayContaining([tableEvidence, imageEvidence, derived]),
      );
      expect(output.groups[0]?.hits[0]).not.toHaveProperty('ownerFacts');
      expect(output.groups[0]?.hits[0]?.evidence.some((proof) => proof.kind === 'lexical')).toBe(false);
      for (const kind of ['lexical', 'current-exact-code', 'visual']) {
        const rejected = yield* Effect.result(
          Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
            attributedRef: ref('document'),
            basis: { ...sourceBasis('caption'), origin: 'model-derived' },
            codeKind: 'sku',
            kind,
            locator: { kind: 'image' },
            mechanism: 'direct',
            slots: ['query-slot'],
          }),
        );
        expect(Result.isFailure(rejected)).toBe(true);
      }
    }),
  );

  suite.effect('never represents an ANN top-k or empty candidate set as a complete count or global sort', () =>
    Effect.gen(function* exerciseRetrievalCase16() {
      const item = candidate('item', [evidence('item', 'semantic')]);
      for (const candidates of [[item], []]) {
        const output = ready(yield* merge(candidates));
        expect(output.coverage).toBe('limited-candidates');
        expect(output).not.toHaveProperty('count');
        expect(output).not.toHaveProperty('hasNext');
        expect(output).not.toHaveProperty('ownerSort');
      }
    }),
  );

  suite.effect(
    'reports unsupported semantic readiness honestly and only applies an explicitly permitted fallback',
    () =>
      Effect.gen(function* exerciseRetrievalCase17() {
        const capabilities = [
          { path: 'lexical', readiness: { kind: 'ready', revision: 'native-lexical-v1' } },
          { path: 'semantic', readiness: { kind: 'unsupported' } },
        ] satisfies RetrievalCapabilities;
        expect(
          yield* resolveRetrievalReadiness({
            capabilities,
            fallback: 'forbid',
            paths: ['lexical', 'semantic'],
          }),
        ).toEqual({ kind: 'unsupported' });
        expect(
          yield* resolveRetrievalReadiness({
            capabilities,
            fallback: 'lexical-preserves-meaning',
            paths: ['lexical', 'semantic'],
          }),
        ).toEqual({ kind: 'ready', paths: ['lexical'], quality: 'permitted-lexical-fallback' });
        expect(
          yield* resolveRetrievalReadiness({
            capabilities,
            fallback: 'lexical-preserves-meaning',
            paths: ['lexical', 'visual'],
          }),
        ).toEqual({ kind: 'unsupported' });
        expect(
          yield* resolveRetrievalReadiness({
            capabilities: [{ path: 'semantic', readiness: { kind: 'disabled' } }],
            fallback: 'lexical-preserves-meaning',
            paths: ['semantic'],
          }),
        ).toEqual({ kind: 'disabled' });
        expect(
          yield* resolveRetrievalReadiness({
            capabilities: [{ path: 'semantic', readiness: { kind: 'unavailable' } }],
            fallback: 'forbid',
            paths: ['semantic'],
          }),
        ).toEqual({ kind: 'unavailable' });
      }),
  );

  suite.effect('cannot obtain permission from parsed authority data, cloned tokens or trusted Booleans', () =>
    Effect.gen(function* exerciseRetrievalCase18() {
      const item = candidate('item', [evidence('item', 'current-exact-code')]);
      const input = request();
      const batches = [batch([item], input)];
      const current = authority([item], input);
      const nonObject = yield* Effect.result(
        mergeRetrievalCandidates({
          authority: true,
          batches,
          policies: [],
          request: input,
        }),
      );
      expect(Result.isFailure(nonObject)).toBe(true);
      for (const forged of [{ trusted: true }, current, { ...current, trusted: true }]) {
        expect(
          yield* mergeRetrievalCandidates({
            authority: forged,
            batches,
            policies: [],
            request: input,
          }),
        ).toEqual({ kind: 'unavailable', reason: 'unverified-authority' });
      }
      const token = yield* issue(current, input, batches);
      expect(
        yield* mergeRetrievalCandidates({
          authority: { ...token },
          batches,
          policies: [],
          request: input,
        }),
      ).toEqual({ kind: 'unavailable', reason: 'unverified-authority' });
      expect(
        ids(
          yield* mergeRetrievalCandidates({
            authority: token,
            batches,
            policies: [],
            request: input,
          }),
        ),
      ).toEqual(['item']);
      expect(
        yield* mergeRetrievalCandidates({
          authority: token,
          batches,
          policies: [],
          request: input,
        }),
      ).toEqual({ kind: 'unavailable', reason: 'unverified-authority' });
    }),
  );

  suite.effect(
    'binds a governed Current answer to the whole request and candidate data, not a caller-supplied binding string',
    () =>
      Effect.gen(function* exerciseRetrievalCase19() {
        const item = candidate('item', [evidence('item', 'semantic')]);
        const rankOnly = request({ mode: 'RANK_ONLY' });
        const batches = [batch([item], rankOnly)];
        const token = yield* issue(authority([item], rankOnly), rankOnly, batches);
        expect(
          yield* mergeRetrievalCandidates({
            authority: token,
            batches,
            policies: [],
            request: { ...rankOnly, mode: 'EXPAND' },
          }),
        ).toEqual({ kind: 'unavailable', reason: 'unverified-authority' });
        const fresh = yield* issue(authority([item]), request(), [batch([item])]);
        expect(
          yield* mergeRetrievalCandidates({
            authority: fresh,
            batches: [batch([candidate('item', [evidence('item', 'direct')])])],
            policies: [],
            request: request(),
          }),
        ).toEqual({ kind: 'unavailable', reason: 'unverified-authority' });
      }),
  );

  suite.effect('strictly decodes both provider candidates and governed answers before using any grant', () =>
    Effect.gen(function* exerciseRetrievalCase20() {
      const item = candidate('item', [evidence('item', 'semantic')]);
      const current = authority([item]);
      const malformedRead = yield* Effect.result(issue({ ...current, trusted: true }, request(), [batch([item])]));
      expect(Result.isFailure(malformedRead)).toBe(true);
      const token = yield* issue(current, request(), [batch([item])]);
      const malformedCandidate = yield* Effect.result(
        mergeRetrievalCandidates({
          authority: token,
          batches: [{ ...batch([item]), candidates: [{ ...item, authorized: true }] }],
          policies: [],
          request: request(),
        }),
      );
      expect(Result.isFailure(malformedCandidate)).toBe(true);
      if (Result.isFailure(malformedCandidate)) {
        expect(malformedCandidate.failure).toBeInstanceOf(RetrievalBoundaryError);
        if (Schema.is(RetrievalBoundaryError)(malformedCandidate.failure)) {
          expect(Schema.isSchemaError(malformedCandidate.failure.cause)).toBe(true);
        }
      }
    }),
  );

  suite.effect('does not let a forged rerank input mint evidence or mutate an already authorized hit', () =>
    Effect.gen(function* exerciseRetrievalCase21() {
      const item = candidate('item', [evidence('item', 'semantic')]);
      const output = ready(yield* merge([item]));
      const hit = output.groups[0]?.hits[0];
      if (hit === undefined) {
        throw new Error('Expected authorized hit');
      }
      expect(Reflect.set(hit, 'membership', 'current-exact-code')).toBe(false);
      expect(Reflect.set(hit.evidence, '0', evidence('item', 'direct'))).toBe(false);
      const unchanged = yield* applyRetrievalRerank({ groups: output.groups, orders: [], policies: [] });
      if (unchanged.kind !== 'ready') {
        throw new Error('Expected base order');
      }
      expect(unchanged.groups[0]?.ranking).toBe('base');
      expect(
        yield* applyRetrievalRerank({
          groups: structuredClone(output.groups),
          orders: [],
          policies: [],
        }),
      ).toEqual({ kind: 'unavailable', reason: 'unverified-ranking-input' });
      const changedPolicy = yield* Schema.decodeUnknownEffect(RetrievalGroupPolicySchema)({
        group: 'records',
        ordinaryPriority: ['semantic', ...defaultOrdinaryPriority.filter((reason) => reason !== 'semantic')],
      });
      expect(
        yield* applyRetrievalRerank({
          groups: output.groups,
          orders: [],
          policies: [changedPolicy],
        }),
      ).toEqual({ kind: 'unavailable', reason: 'rerank-policy-mismatch' });
    }),
  );

  suite.effect('publishes deeply immutable proof paths and independent authorized ranking snapshots', () =>
    Effect.gen(function* immutableRetrievalPublication() {
      const input = request({
        hardPredicates: [{ id: 'identity', kind: 'identity', ownerModuleId: 'test.owner', ref: ref('item') }],
      });
      const exact = yield* Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
        attributedRef: ref('item'),
        basis: sourceBasis('item'),
        codeKind: 'sku',
        kind: 'current-exact-code',
        locator: {
          kind: 'document-page',
          page: 1,
          region: { coordinateSystem: 'normalized', height: 0.5, width: 0.5, x: 0, y: 0 },
        },
      });
      const item = candidate('item', [exact, evidence('item', 'direct')]);
      const output = ready(yield* merge([item], input));
      const hit = output.groups[0]?.hits[0];
      const path = hit?.paths[0];
      if (hit === undefined || path === undefined) {
        throw new Error('Expected authorized proof path');
      }
      const before = structuredClone(output.groups);
      expect(Reflect.set(hit.ref, 'resourceId', 'forged')).toBe(false);
      expect(Reflect.set(path, 'membership', 'semantic')).toBe(false);
      expect(Reflect.set(path.coherentSubject, 'resourceId', 'forged')).toBe(false);
      expect(Reflect.set(path.satisfiedPredicates, 'length', 0)).toBe(false);
      const [predicate] = path.satisfiedPredicates;
      if (predicate?.kind !== 'identity') {
        throw new Error('Expected identity predicate');
      }
      expect(Reflect.set(predicate, 'id', 'forged')).toBe(false);
      expect(Reflect.set(predicate.ref, 'resourceId', 'forged')).toBe(false);
      for (const proof of [...hit.evidence, ...path.evidence]) {
        expect(Reflect.set(proof, 'kind', 'semantic')).toBe(false);
        expect(Reflect.set(proof.basis, 'revision', 'forged')).toBe(false);
        expect(Reflect.set(proof.basis.ref, 'resourceId', 'forged')).toBe(false);
        expect(Reflect.set(proof.locator, 'kind', 'entity')).toBe(false);
        if (proof.kind === 'lexical') {
          expect(Reflect.set(proof.slots, '0', 'forged')).toBe(false);
        }
        if (proof.kind === 'current-exact-code') {
          expect(Reflect.set(proof.attributedRef, 'resourceId', 'forged')).toBe(false);
          if (proof.locator.kind === 'document-page' && proof.locator.region !== undefined) {
            expect(Reflect.set(proof.locator.region, 'x', 0.2)).toBe(false);
          }
        }
      }
      const authorized = yield* readAuthorizedRetrievalGroups(output.groups);
      if (Option.isNone(authorized)) {
        throw new Error('Expected authorized model evidence');
      }
      expect(authorized.value).toEqual(before);
      expect(authorized.value).not.toBe(output.groups);
      const modelHit = authorized.value[0]?.hits[0];
      if (modelHit === undefined) {
        throw new Error('Expected model evidence');
      }
      const [modelEvidence] = modelHit.evidence;
      expect(Reflect.set(modelEvidence.basis.ref, 'resourceId', 'forged')).toBe(false);
      expect(Option.isNone(yield* readAuthorizedRetrievalGroups(authorized.value))).toBe(true);
      const reranked = yield* applyRetrievalRerank({ groups: output.groups, orders: [], policies: [] });
      expect(reranked.kind).toBe('ready');
      if (reranked.kind !== 'ready') {
        throw new Error('Expected authorized reranked groups');
      }
      expect(reranked.groups).toEqual(before);
    }),
  );

  suite.effect('does not interpret malformed or contradictory readiness data as provider availability', () =>
    Effect.gen(function* exerciseRetrievalCase22() {
      for (const capabilities of [
        [{ path: 'semantic', readiness: { kind: 'ready', trusted: true } }],
        [
          { path: 'semantic', readiness: { kind: 'ready', revision: 'v1' } },
          { path: 'semantic', readiness: { kind: 'unsupported' } },
        ],
      ]) {
        const invalid = yield* Effect.result(
          resolveRetrievalReadiness({
            capabilities,
            fallback: 'forbid',
            paths: ['semantic'],
          }),
        );
        expect(Result.isFailure(invalid)).toBe(true);
      }
    }),
  );

  suite.effect(
    'deduplicates two independently eligible Variant paths into one Product without lying about the subject',
    () =>
      Effect.gen(function* exerciseRetrievalCase23() {
        const input = request({
          hardPredicates: [
            { currency: 'CZK', id: 'price', kind: 'price', operator: 'lte', ownerModuleId: 'test.owner', value: 3000 },
            { id: 'stock', kind: 'availability', ownerModuleId: 'test.owner', required: true },
          ],
        });
        const variantA = candidate('product', [evidence('variant-a', 'direct')], { coherentSubject: ref('variant-a') });
        const variantB = candidate('product', [evidence('variant-b', 'semantic')], {
          coherentSubject: ref('variant-b'),
        });
        const forward = ready(yield* merge([variantA, variantB], input));
        const reverse = ready(yield* merge([variantB, variantA], input));
        expect(reverse).toEqual(forward);
        expect(forward.groups[0]?.hits).toHaveLength(1);
        const hit = forward.groups[0]?.hits[0];
        if (hit === undefined) {
          throw new Error('Expected the deduplicated Product');
        }
        expect(hit.ref).toEqual(variantA.ref);
        expect(hit).not.toHaveProperty('coherentSubject');
        expect(hit.paths.map((path) => path.coherentSubject.resourceId)).toEqual(['variant-a', 'variant-b']);
        expect(hit.paths.map((path) => path.membership)).toEqual(['lexical', 'semantic']);
        expect(hit.evidence).toHaveLength(2);
        for (const path of hit.paths) {
          expect(path.satisfiedPredicates).toEqual(input.hardPredicates);
        }
        const reranked = yield* applyRetrievalRerank({
          groups: forward.groups,
          orders: [{ group: input.groups[0], orderedRefs: [variantA.ref] }],
          policies: [],
        });
        if (reranked.kind !== 'ready') {
          throw new Error('Expected eligible Product rerank');
        }
        expect(reranked.groups[0]?.hits[0]?.paths).toEqual(hit.paths);
      }),
  );

  suite.effect('does not manufacture a coherent Product by joining hard predicates across different Variants', () =>
    Effect.gen(function* exerciseRetrievalCase24() {
      const input = request({
        hardPredicates: [
          { currency: 'CZK', id: 'price', kind: 'price', operator: 'lte', ownerModuleId: 'test.owner', value: 3000 },
          { id: 'stock', kind: 'availability', ownerModuleId: 'test.owner', required: true },
        ],
      });
      const variantA = candidate('product', [evidence('variant-a', 'direct')], { coherentSubject: ref('variant-a') });
      const variantB = candidate('product', [evidence('variant-b', 'direct')], { coherentSubject: ref('variant-b') });
      const approved = authority([variantA, variantB], input);
      const split = yield* Schema.decodeUnknownEffect(RetrievalAuthoritySnapshotSchema)({
        ...approved,
        reads: approved.reads.map((read) => ({
          ...read,
          predicateResults: read.predicateResults.map((proof) => ({
            ...proof,
            status:
              (proof.predicate.id === 'price') === (read.coherentSubject.resourceId === 'variant-a')
                ? 'satisfied'
                : 'not-satisfied',
          })),
        })),
      });
      expect(ids(yield* merge([variantA, variantB], input, split))).toEqual([]);
    }),
  );

  suite.effect('does not join lexical AND slots across Variant paths to invent lexical membership', () =>
    Effect.gen(function* exerciseRetrievalCase25() {
      const variantA = candidate('product', [lexicalSlotEvidence('variant-a', 'one')], {
        coherentSubject: ref('variant-a'),
      });
      const variantB = candidate('product', [lexicalSlotEvidence('variant-b', 'two')], {
        coherentSubject: ref('variant-b'),
      });
      const input = request({ mode: 'RANK_ONLY', requiredTextSlots: ['one', 'two'] });
      expect(ids(yield* merge([variantA, variantB], input))).toEqual([]);
    }),
  );

  suite.effect('preserves a governed owner failure rather than replacing it with a success or empty result', () =>
    Effect.gen(function* exerciseRetrievalCase26() {
      const original = { kind: 'unavailable' } satisfies { readonly kind: 'unavailable' };
      const outcome = yield* Effect.result(
        readRetrievalAuthority(scope, { batches: [], request: request() }).pipe(
          Effect.provideService(CoreRetrievalCurrentAuthorityRead, {
            readCurrentAuthority: () => Effect.fail(original),
          }),
        ),
      );
      expect(Result.isFailure(outcome)).toBe(true);
      if (Result.isFailure(outcome)) {
        expect(outcome.failure).toBe(original);
      }
    }),
  );

  suite.effect(
    'exposes only the scoped layer and governed authority read, not session mutation or token consumption',
    () =>
      Effect.gen(function* verifyPublicCapabilitySurface() {
        const publicSession = yield* Effect.promise(() => import('../../src/search/retrieval/session-live.ts'));
        const publicAuthority = yield* Effect.promise(() => import('../../src/search/retrieval/authority.ts'));
        expect(publicSession).toHaveProperty('RetrievalSessionLive');
        expect(publicSession).not.toHaveProperty('RetrievalSession');
        expect(publicSession).not.toHaveProperty('makeRetrievalSession');
        expect(publicSession).not.toHaveProperty('state');
        expect(publicAuthority).toHaveProperty('readRetrievalAuthority');
        expect(publicAuthority).not.toHaveProperty('consumeRetrievalAuthority');
        expect(publicAuthority).not.toHaveProperty('issueAuthority');
      }),
  );
});

it.effect('permanently closes a retained contextual retrieval session without repopulating its registry', () =>
  Effect.gen(function* closeRetainedRetrievalSession() {
    const lifetime = yield* Scope.fork(yield* Effect.scope);
    const services = yield* Layer.buildWithScope(RetrievalSessionLive, lifetime);
    const session = Context.get(services, RetrievalSession);
    const item = candidate('item', [evidence('item', 'semantic')]);
    const input = { batches: [batch([item])], request: request() };
    const current = authority([item]);
    const token = yield* session.issueAuthority(input, current);
    const output = ready(
      yield* mergeRetrievalCandidates({ ...input, authority: token, policies: [] }).pipe(
        Effect.provideService(RetrievalSession, session),
      ),
    );
    const spare = yield* session.issueAuthority(input, current);
    yield* Scope.close(lifetime, Exit.void);
    expect(Option.isNone(yield* session.consumeAuthority(spare, input))).toBe(true);
    expect(Option.isNone(yield* session.readRanking(output.groups))).toBe(true);
    const issuance = yield* Effect.flip(session.issueAuthority(input, current));
    expect(issuance).toBeInstanceOf(RetrievalBoundaryError);
    expect(issuance.stage).toBe('scope');
    expect(yield* Effect.flip(session.rememberRanking(output.groups, []))).toBeInstanceOf(RetrievalBoundaryError);
    let ownerReads = 0;
    const afterClose = yield* Effect.flip(
      readRetrievalAuthority(scope, input).pipe(
        Effect.provideService(RetrievalSession, session),
        Effect.provideService(CoreRetrievalCurrentAuthorityRead, {
          readCurrentAuthority: () =>
            Effect.sync(() => {
              ownerReads += 1;
              return current;
            }),
        }),
      ),
    );
    expect(afterClose).toBeInstanceOf(RetrievalBoundaryError);
    expect(ownerReads).toBe(0);
    expect(Option.isNone(yield* session.readRanking(output.groups))).toBe(true);
  }).pipe(Effect.scoped),
);

it.effect('interrupts an in-flight Current read when its retrieval session Scope closes', () =>
  Effect.gen(function* cancelScopedRetrievalRead() {
    const lifetime = yield* Scope.fork(yield* Effect.scope);
    const services = yield* Layer.buildWithScope(RetrievalSessionLive, lifetime);
    const session = Context.get(services, RetrievalSession);
    const entered = yield* Deferred.make<true>();
    let interrupted = false;
    const pending = yield* Effect.forkChild(
      Effect.exit(
        readRetrievalAuthority(scope, { batches: [], request: request() }).pipe(
          Effect.provideService(RetrievalSession, session),
          Effect.provideService(CoreRetrievalCurrentAuthorityRead, {
            readCurrentAuthority: () =>
              Deferred.succeed(entered, true).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    interrupted = true;
                  }),
                ),
              ),
          }),
        ),
      ),
    );
    yield* Deferred.await(entered);
    yield* Scope.close(lifetime, Exit.void);
    const outcome = yield* Fiber.join(pending);
    expect(Exit.isFailure(outcome)).toBe(true);
    expect(interrupted).toBe(true);
    expect(
      yield* Effect.flip(session.issueAuthority({ batches: [], request: request() }, authority([]))),
    ).toBeInstanceOf(RetrievalBoundaryError);
  }).pipe(Effect.scoped),
);

it.effect('rejects a late Current answer if the owner closes the retrieval Scope before returning it', () =>
  Effect.gen(function* rejectRetrievalAnswerAfterClosure() {
    const lifetime = yield* Scope.fork(yield* Effect.scope);
    const services = yield* Layer.buildWithScope(RetrievalSessionLive, lifetime);
    const session = Context.get(services, RetrievalSession);
    const outcome = yield* Effect.exit(
      readRetrievalAuthority(scope, { batches: [], request: request() }).pipe(
        Effect.provideService(RetrievalSession, session),
        Effect.provideService(CoreRetrievalCurrentAuthorityRead, {
          readCurrentAuthority: () => Scope.close(lifetime, Exit.void).pipe(Effect.as(authority([]))),
        }),
      ),
    );
    expect(Exit.isFailure(outcome)).toBe(true);
    expect(Option.isNone(yield* session.readRanking([]))).toBe(true);
  }).pipe(Effect.scoped),
);
