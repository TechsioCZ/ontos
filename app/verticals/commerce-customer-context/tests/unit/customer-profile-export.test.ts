import { ReadHandlerUnavailable, ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { Array as Arr, Effect, Option, Order, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import {
  CustomerProfileExportAvailableSchema,
  CustomerProfileExportRowRequestSchema,
} from '@app/party-registry/api/customer-profile-export';
import type {
  CustomerProfileExportRequest,
  CustomerProfileExportResponse,
  CustomerProfileExportRowRequest,
  CustomerProfileExportRowResponse,
} from '@app/party-registry/api/customer-profile-export';
import {
  CustomerProfileExportPageRequestSchema,
  CustomerProfileExportPageResponseSchema,
} from '../../shared/apis/customer-profile-export-page.ts';
import type { CustomerProfileExportPageRequest } from '../../shared/apis/customer-profile-export-page.ts';
import {
  CustomerExportCandidateSchema,
  CustomerExportScanRowSchema,
} from '../../shared/domain/customer-profile-export-candidate.ts';
import type { CustomerExportCandidate } from '../../shared/domain/customer-profile-export-candidate.ts';
import { SellingLegalEntityRefSchema } from '../../shared/domain/profile-contracts.ts';
import {
  pageEligibleCustomers as readOwnerPage,
  partyExportAnswer,
} from '../../src/api/customer-profile-export-page.read.ts';
import type { CustomerExportCursor } from '../../src/persistence/customer-profile-export-persistence.ts';
import {
  customerExportBatchSize,
  customerExportPageUnavailable,
} from '../../src/persistence/customer-profile-export-persistence.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '10000000-0000-4000-8000-000000000002';
const scope = Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
  authBindingId: '10000000-0000-4000-8000-000000000004',
  authContextRef: 'synthetic-customer-export',
  authMethod: 'api_key',
  legalEntityId,
  principalId: '10000000-0000-4000-8000-000000000003',
  tenantId,
});
const partyRef = (id: string) => ({
  moduleId: 'party.registry',
  resourceId: id,
  resourceType: 'party.registry.party',
  tenantId,
});
const company = Schema.decodeUnknownSync(SellingLegalEntityRefSchema)({
  moduleId: 'core.identity',
  resourceId: legalEntityId,
  resourceType: 'core.identity.legal-entity',
  tenantId,
});
const candidate = (id: string) =>
  Schema.decodeUnknownSync(CustomerExportCandidateSchema)({
    authorizationSubject: { kind: 'RETAIL', partyRef: partyRef(id), sellingLegalEntityRef: company },
    profileRef: {
      kind: 'RETAIL',
      moduleId: 'commerce.customer-context',
      resourceId: `profile-${id}`,
      resourceType: 'commerce.customer-context.retail-customer-profile',
      tenantId,
    },
  });
const available = (id: string, profileExportValidUntil = '2100-01-01T00:00:00.000Z') =>
  Schema.decodeUnknownSync(CustomerProfileExportAvailableSchema)({
    contacts: [{ type: 'EMAIL', value: `${id}@example.test` }],
    firstName: 'Synthetic',
    lastName: id,
    outcome: 'AVAILABLE',
    partyRef: partyRef(id),
    partyType: 'PERSON',
    profileExportValidUntil,
    revision: 1,
  });
const inspectRequest =
  (denied: readonly string[] = []) =>
  (request: CustomerProfileExportRowRequest): Effect.Effect<CustomerProfileExportRowResponse> => {
    if (request.authorizationSubject.kind !== 'RETAIL') {
      return Effect.die('Retail fixture requires a Party subject');
    }
    const id = request.authorizationSubject.partyRef.resourceId;
    return Effect.succeed(denied.includes(id) ? { outcome: 'NOT_AVAILABLE' } : available(id));
  };
const cursorKey = ({ kind, resourceId }: CustomerExportCursor) => `${kind === 'RETAIL' ? 0 : 1}:${resourceId}`;
const projectMixedProfile = ({ authorizationSubject }: CustomerProfileExportRowRequest) => {
  if (authorizationSubject.kind === 'RETAIL') {
    return Effect.succeed({ ...available('party-z'), contacts: [] });
  }
  return Effect.succeed(available(authorizationSubject.counterpartyRef.resourceId === 'cp-a' ? 'party-z' : 'party-a'));
};
// In-memory CCC owner: keyset reads use kind/id, and exact reads see changes committed by a remote call.
const pageEligibleCustomers = (
  input: CustomerProfileExportPageRequest,
  readScope: typeof scope,
  candidates: readonly CustomerExportCandidate[],
  inspect: (
    request: CustomerProfileExportRowRequest,
  ) => Effect.Effect<CustomerProfileExportRowResponse, ReadHandlerUnavailable>,
  owner: {
    currentRead?: () => void;
    currentRows?: () => readonly CustomerExportCandidate[];
    inspectBatch?: Parameters<typeof readOwnerPage>[3]['inspect'];
    inspected?: (request: CustomerProfileExportRequest) => void;
    scanned?: (size: number) => void;
  } = {},
) => {
  const currentRows = owner.currentRows ?? (() => candidates);
  const scan = (after: CustomerExportCursor | undefined, limit: number) => {
    owner.scanned?.(limit);
    const remaining = currentRows().filter(
      ({ profileRef }) => after === undefined || cursorKey(profileRef) > cursorKey(after),
    );
    const rows = Arr.sortWith(remaining, ({ profileRef }) => cursorKey(profileRef), Order.String).slice(0, limit);
    return { candidates: rows, next: rows.length === limit ? rows.at(-1)?.profileRef : undefined };
  };
  return readOwnerPage(
    input,
    readScope,
    scan(undefined, Math.min(customerExportBatchSize, input.offset + input.limit + 1)),
    {
      current: (requested) =>
        Effect.sync(() => {
          owner.currentRead?.();
          const ids = new Set(requested.map(({ profileRef }) => profileRef.resourceId));
          return currentRows().filter(({ profileRef }) => ids.has(profileRef.resourceId));
        }),
      inspect: (request) =>
        Effect.sync(() => owner.inspected?.(request)).pipe(
          Effect.andThen(
            owner.inspectBatch === undefined
              ? Effect.forEach(
                  request.profiles,
                  (row) => inspect(row).pipe(Effect.map((result) => ({ request: row, result }))),
                  { concurrency: 1 },
                ).pipe(Effect.map((profiles) => ({ profiles })))
              : owner.inspectBatch(request),
          ),
        ),
      scan: (after, limit) => Effect.sync(() => scan(after, limit)),
    },
  );
};

describe('canonical company customer export', () => {
  it('uses the exact request field codecs without treating a scan candidate as an authorized request', () => {
    const { fields } = CustomerExportCandidateSchema;
    const request = CustomerProfileExportRowRequestSchema.fields;
    expect(Object.keys(fields)).toEqual(Object.keys(request));
    expect(fields.authorizationSubject).toBe(request.authorizationSubject);
    expect(fields.profileRef).toBe(request.profileRef);
    const valid = candidate('a');
    const mismatched = { ...valid, profileRef: { ...valid.profileRef, tenantId: legalEntityId } };
    expect(Option.isSome(Schema.decodeUnknownOption(CustomerExportCandidateSchema)(mismatched))).toBe(true);
    expect(Option.isNone(Schema.decodeUnknownOption(CustomerProfileExportRowRequestSchema)(mismatched))).toBe(true);
  });
  it.effect('round-trips denied SQL candidates as explicit null while keeping their private cursor', () =>
    Effect.gen(function* scanRowCodec() {
      const wire = Schema.fromJsonString(CustomerExportScanRowSchema);
      const row = {
        candidate: Option.none<CustomerExportCandidate>(),
        profile_id: 'p001',
        profile_kind: 'RETAIL',
      } satisfies typeof CustomerExportScanRowSchema.Type;
      const encoded = yield* Schema.encodeEffect(wire)(row);
      const json = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(encoded);
      expect(json).toEqual({ candidate: null, profile_id: 'p001', profile_kind: 'RETAIL' });
      expect(yield* Schema.decodeUnknownEffect(wire)(encoded)).toEqual(row);
      const permitted = candidate('a');
      const allowed = { ...row, candidate: Option.some(permitted) };
      const encodedAllowed = yield* Schema.encodeEffect(wire)(allowed);
      expect(yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))(encodedAllowed)).toEqual({
        candidate: yield* Schema.encodeEffect(CustomerProfileExportRowRequestSchema)(permitted),
        profile_id: row.profile_id,
        profile_kind: row.profile_kind,
      });
      expect(yield* Schema.decodeUnknownEffect(wire)(encodedAllowed)).toEqual(allowed);
      expect(
        Option.isNone(
          Schema.decodeUnknownOption(CustomerExportScanRowSchema)({
            profile_id: row.profile_id,
            profile_kind: row.profile_kind,
          }),
        ),
      ).toBe(true);
    }),
  );
  it.effect('exports the completed-shop native profile without an import binding or fabricated Abra id', () =>
    Effect.gen(function* local() {
      const nativeProfile = candidate('local');
      const page = yield* pageEligibleCustomers({ limit: 10, offset: 0 }, scope, [nativeProfile], inspectRequest());
      expect(page.customers).toHaveLength(1);
      expect(page.customers[0]?.exportRef).toEqual({ partyRef: partyRef('local'), sellingLegalEntityRef: company });
      expect(page.customers[0]?.sourceCorrelation).toBeUndefined();
      expect(page).not.toHaveProperty('count');
      expect(page.customers[0]).not.toHaveProperty('id');
    }).pipe(withStandInDatabaseClock),
  );
  it.effect(
    'keeps canonical identity independent of creation origin; source association requires separate source admission',
    () =>
      Effect.gen(function* imported() {
        const page = yield* pageEligibleCustomers(
          { limit: 10, offset: 0 },
          scope,
          [candidate('imported'), candidate('local')],
          inspectRequest(),
        );
        expect(page.customers.map(({ exportRef }) => exportRef.partyRef.resourceId)).toEqual(['imported', 'local']);
        expect(page.customers.every(({ sourceCorrelation }) => sourceCorrelation === undefined)).toBe(true);
      }).pipe(withStandInDatabaseClock),
  );
  it.effect(
    'denied subjects before and between allowed ones have no paging, total, search or short-page footprint',
    () =>
      Effect.gen(function* invisibleDenied() {
        const allowed = [candidate('b'), candidate('d'), candidate('f')];
        const withDenied = [
          candidate('a'),
          candidate('b'),
          candidate('c'),
          candidate('d'),
          candidate('e'),
          candidate('f'),
        ];
        for (const offset of [0, 1, 2, 3]) {
          const query = { limit: 2, offset };
          const expected = yield* pageEligibleCustomers(query, scope, allowed, inspectRequest());
          const actual = yield* pageEligibleCustomers(query, scope, withDenied, inspectRequest(['a', 'c', 'e']));
          expect(actual).toEqual(expected);
        }
        const searched = yield* pageEligibleCustomers(
          { limit: 1, offset: 0, q: 'a@example.test' },
          scope,
          withDenied,
          inspectRequest(['a', 'c', 'e']),
        );
        expect(searched.customers).toEqual([]);
        expect(searched.hasMore).toBe(false);
      }).pipe(withStandInDatabaseClock),
  );
  it.effect('deduplicates repeated eligible native profiles before pagination', () =>
    Effect.gen(function* deduplicate() {
      const local = candidate('a');
      const duplicated = { ...local, profileRef: { ...local.profileRef, resourceId: 'profile-z' } };
      const page = yield* pageEligibleCustomers({ limit: 1, offset: 0 }, scope, [duplicated, local], inspectRequest());
      expect(page.customers).toHaveLength(1);
      expect(page.customers[0]?.profileRef.resourceId).toBe('profile-a');
      expect(page.hasMore).toBe(false);
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('stops at the distinct matching lookahead in profile order, not returned Party-ID order', () =>
    Effect.gen(function* bounded() {
      const subjects = ['denied', 'nomatch', 'z', 'z', 'a', 'b', ...Array.from({ length: 100 }, (_, i) => `tail${i}`)];
      const rows = subjects.map((id, i) => {
        const row = candidate(id);
        return { ...row, profileRef: { ...row.profileRef, resourceId: `p${String(i).padStart(3, '0')}` } };
      });
      const calls: string[] = [];
      const windows: number[] = [];
      const page = yield* pageEligibleCustomers(
        { limit: 1, offset: 1, q: 'matches' },
        scope,
        rows,
        (request) => {
          const id =
            request.authorizationSubject.kind === 'RETAIL' ? request.authorizationSubject.partyRef.resourceId : '';
          calls.push(id);
          if (id === 'denied') {
            return Effect.succeed({ outcome: 'NOT_AVAILABLE' });
          }
          return Effect.succeed({ ...available(id), firstName: id === 'nomatch' ? 'Other' : 'Matches' });
        },
        {
          scanned: (size) => {
            windows.push(size);
          },
        },
      );
      expect(calls).toEqual(['denied', 'nomatch', 'z', 'z', 'a', 'b']);
      expect(windows).toEqual([3, 2, 1]);
      expect(page.customers.map(({ party }) => party.partyRef.resourceId)).toEqual(['a']);
      expect(page.hasMore).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('bounds each owner window without truncating offsets beyond the first batch', () =>
    Effect.gen(function* deepOffset() {
      const rows = Array.from({ length: 100 }, (_, i) => candidate(String(i).padStart(3, '0')));
      let calls = 0;
      const windows: number[] = [];
      const page = yield* pageEligibleCustomers(
        { limit: 1, offset: 70 },
        scope,
        rows,
        (request) => {
          calls += 1;
          return inspectRequest()(request);
        },
        {
          scanned: (size) => {
            windows.push(size);
          },
        },
      );
      expect(windows).toEqual([32, 32, 8]);
      expect(calls).toBe(72);
      expect(page.customers.map(({ party }) => party.lastName)).toEqual(['070']);
      expect(page.hasMore).toBe(true);
    }).pipe(withStandInDatabaseClock),
  );
  for (const { calls, inspections, limit, offset, ownerReads } of [
    { calls: 10, inspections: 101, limit: 50, offset: 50, ownerReads: 9 },
    { calls: 16, inspections: 165, limit: 100, offset: 64, ownerReads: 13 },
  ]) {
    it.effect(`bounds pure-helper batch calls and owner reads for offset ${offset}, limit ${limit}`, () =>
      Effect.gen(function* boundedBatchPaging() {
        const rows = Array.from({ length: 200 }, (_, i) => candidate(String(i).padStart(3, '0')));
        const batches: CustomerProfileExportRequest[] = [];
        const windows: number[] = [];
        let reads = 0;
        const page = yield* pageEligibleCustomers({ limit, offset }, scope, rows, inspectRequest(), {
          currentRead: () => {
            reads += 1;
          },
          inspected: (request) => {
            batches.push(request);
          },
          scanned: (size) => {
            windows.push(size);
            reads += 1;
          },
        });
        const fullWindows = Math.floor(inspections / 32);
        expect(windows).toEqual([...Array.from({ length: fullWindows }, () => 32), inspections % 32]);
        expect(batches.map(({ profiles }) => profiles.length)).toEqual([
          ...Array.from({ length: fullWindows }, () => [12, 12, 8]).flat(),
          inspections % 32,
        ]);
        expect(batches).toHaveLength(calls);
        expect(batches.every(({ profiles }) => profiles.length >= 1 && profiles.length <= 12)).toBe(true);
        expect(batches.flatMap(({ profiles }) => profiles)).toEqual(rows.slice(0, inspections));
        // These are exact page-helper port counts, not a native SDK transaction-budget proof.
        expect(reads).toBe(ownerReads);
        expect(page.customers.map(({ party }) => party.lastName)).toEqual(
          Array.from({ length: limit }, (_, i) => String(offset + i).padStart(3, '0')),
        );
        expect(page.hasMore).toBe(true);
      }).pipe(withStandInDatabaseClock),
    );
  }
  it.effect('rejects empty, missing, extra, duplicate or reordered batch decisions without partial results', () =>
    Effect.gen(function* batchCardinalityAndOrder() {
      const corruptions: readonly ((
        profiles: CustomerProfileExportResponse['profiles'],
      ) => CustomerProfileExportResponse['profiles'])[] = [
        () => [],
        (profiles) => profiles.slice(0, 1),
        (profiles) => [...profiles, ...profiles],
        (profiles) => profiles.flatMap((row, index) => (index === 0 ? [row, row] : [])),
        (profiles) => Arr.reverse(profiles),
      ];
      for (const corrupt of corruptions) {
        const failure = yield* Effect.flip(
          pageEligibleCustomers({ limit: 1, offset: 0 }, scope, [candidate('a'), candidate('b')], inspectRequest(), {
            inspectBatch: ({ profiles }) =>
              Effect.succeed({
                profiles: corrupt(
                  profiles.map((request) => ({
                    request,
                    result: available(request.profileRef.resourceId.slice('profile-'.length)),
                  })),
                ),
              }),
          }),
        );
        expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
        expect(failure).not.toHaveProperty('customers');
      }
    }),
  );
  it.effect('rejects changed profile, tenant or selling-company echoes even for NOT_AVAILABLE decisions', () =>
    Effect.gen(function* exactBatchEchoes() {
      const changes: readonly ((request: CustomerProfileExportRowRequest) => CustomerProfileExportRowRequest)[] = [
        (request) => ({ ...request, profileRef: { ...request.profileRef, resourceId: 'unexpected-profile' } }),
        (request) => ({ ...request, profileRef: { ...request.profileRef, tenantId: legalEntityId } }),
        (request) => ({
          ...request,
          authorizationSubject: {
            ...request.authorizationSubject,
            sellingLegalEntityRef: { ...company, resourceId: tenantId },
          },
        }),
      ];
      for (const change of changes) {
        for (const denied of [false, true]) {
          const failure = yield* Effect.flip(
            pageEligibleCustomers({ limit: 1, offset: 0 }, scope, [candidate('a'), candidate('b')], inspectRequest(), {
              inspectBatch: ({ profiles }) =>
                Effect.succeed({
                  profiles: profiles.map((request, index) => ({
                    request: index === 0 ? request : change(request),
                    result:
                      denied && index === 1
                        ? { outcome: 'NOT_AVAILABLE' as const }
                        : available(request.profileRef.resourceId.slice('profile-'.length)),
                  })),
                }),
            }),
          );
          expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
          expect(failure).not.toHaveProperty('customers');
        }
      }
    }),
  );
  it.effect('rejects batch results carrying another Party identity or tenant', () =>
    Effect.gen(function* batchPartyIdentity() {
      for (const party of [
        available('other-party'),
        { ...available('b'), partyRef: { ...available('b').partyRef, tenantId: legalEntityId } },
      ]) {
        const failure = yield* Effect.flip(
          pageEligibleCustomers({ limit: 1, offset: 0 }, scope, [candidate('a'), candidate('b')], inspectRequest(), {
            inspectBatch: ({ profiles }) =>
              Effect.succeed({
                profiles: profiles.map((request, index) => ({ request, result: index === 0 ? available('a') : party })),
              }),
          }),
        );
        expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
        expect(failure).not.toHaveProperty('customers');
      }
    }),
  );
  it.effect('propagates a later batch failure instead of returning a truncated page', () =>
    Effect.gen(function* laterBatchUnavailable() {
      let calls = 0;
      const failure = yield* Effect.flip(
        pageEligibleCustomers(
          { limit: 50, offset: 0 },
          scope,
          Array.from({ length: 60 }, (_, i) => candidate(String(i).padStart(3, '0'))),
          inspectRequest(),
          {
            inspectBatch: ({ profiles }) => {
              calls += 1;
              return calls === 3
                ? Effect.fail(customerExportPageUnavailable())
                : Effect.succeed({
                    profiles: profiles.map((request) => ({
                      request,
                      result: available(request.profileRef.resourceId.slice('profile-'.length)),
                    })),
                  });
            },
          },
        ),
      );
      expect(calls).toBe(3);
      expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
      expect(failure).not.toHaveProperty('customers');
    }),
  );
  it.effect(
    'deduplicates the Party resolved by the counterparty owner; search cannot use a losing profile’s fields',
    () =>
      Effect.gen(function* mixedProfiles() {
        const retail = candidate('party-z');
        const counterparty = (id: string) =>
          Schema.decodeUnknownSync(CustomerExportCandidateSchema)({
            authorizationSubject: {
              counterpartyRef: {
                moduleId: 'party.registry',
                resourceId: id,
                resourceType: 'party.registry.counterparty',
                tenantId,
              },
              kind: 'COUNTERPARTY',
              sellingLegalEntityRef: company,
            },
            profileRef: {
              ...retail.profileRef,
              kind: 'COUNTERPARTY',
              resourceId: id,
              resourceType: 'commerce.customer-context.counterparty-purchasing-profile',
            },
          });
        const profiles = [counterparty('cp-b'), counterparty('cp-a'), retail];
        const page = yield* pageEligibleCustomers({ limit: 1, offset: 1 }, scope, profiles, projectMixedProfile);
        expect(page.customers.map(({ party }) => party.partyRef.resourceId)).toEqual(['party-a']);
        expect(page.hasMore).toBe(false);
        const hidden = yield* pageEligibleCustomers(
          { limit: 1, offset: 0, q: 'party-z@example.test' },
          scope,
          profiles,
          projectMixedProfile,
        );
        expect(hidden.customers).toEqual([]);
        expect(hidden.hasMore).toBe(false);
      }).pipe(withStandInDatabaseClock),
  );
  it.effect('a changed subject cannot disclose old Party fields or create a search hit or lookahead', () =>
    Effect.gen(function* subjectRace() {
      for (const q of [undefined, 'lost@example.test']) {
        const lost = candidate('lost');
        const safe = candidate('safe');
        let currentRows = [lost, safe];
        const query = { limit: 1, offset: 0 };
        const page = yield* pageEligibleCustomers(
          q === undefined ? query : { ...query, q },
          scope,
          currentRows,
          (request) => {
            currentRows = [{ ...lost, authorizationSubject: candidate('replacement').authorizationSubject }, safe];
            return inspectRequest()(request);
          },
          { currentRows: () => currentRows },
        );
        expect(page.customers.map(({ party }) => party.lastName)).toEqual(q === undefined ? ['safe'] : []);
        expect(page.hasMore).toBe(false);
      }
    }).pipe(withStandInDatabaseClock),
  );
  it.effect(
    'revocation during a later owner call invalidates earlier offset and lookahead and refills from the cursor',
    () =>
      Effect.gen(function* laterRevocation() {
        const deadline = '2026-11-25T10:00:01.000Z';
        for (const minimumId of ['a', 'e']) {
          let rows = ['a', 'b', 'c', 'd', 'e', 'f'].map(candidate);
          const calls: string[] = [];
          const page = yield* pageEligibleCustomers(
            { limit: 1, offset: 1 },
            scope,
            rows,
            (request) => {
              const id = request.profileRef.resourceId;
              calls.push(id);
              // First window provisionally matched a,b; c is denied. During d, a loses its CCC binding.
              if (id === 'profile-d') {
                rows = rows.filter(({ profileRef }) => profileRef.resourceId !== 'profile-a');
              }
              return inspectRequest(['c'])(request).pipe(
                Effect.map((result) =>
                  result.outcome === 'AVAILABLE' && id === `profile-${minimumId}`
                    ? { ...result, profileExportValidUntil: deadline }
                    : result,
                ),
              );
            },
            { currentRows: () => rows },
          );
          expect(calls).toEqual(['profile-a', 'profile-b', 'profile-c', 'profile-d', 'profile-e']);
          expect(page.customers.map(({ party }) => party.lastName)).toEqual(['d']);
          expect(page.hasMore).toBe(true);
          // Retain a removed disclosure's minimum, or lower it for the refill's lookahead.
          expect(page.profileExportValidUntil).toEqual(Option.some(deadline));
          expect(page.customers[0]?.party.profileExportValidUntil).toBe('2100-01-01T00:00:00.000Z');
        }
      }).pipe(withStandInDatabaseClock),
  );
  it('requires a finite private permission deadline for both person and organization exports', () => {
    const person = available('private');
    const organization = {
      businessName: 'Private Organization',
      contacts: person.contacts,
      outcome: person.outcome,
      partyRef: person.partyRef,
      partyType: 'ORGANIZATION',
      profileExportValidUntil: person.profileExportValidUntil,
      revision: person.revision,
    };
    for (const response of [person, organization]) {
      expect(Option.isSome(Schema.decodeUnknownOption(CustomerProfileExportAvailableSchema)(response))).toBe(true);
      for (const profileExportValidUntil of [undefined, null, '', 'unbounded', 'not-a-timestamp']) {
        expect(
          Option.isNone(
            Schema.decodeUnknownOption(CustomerProfileExportAvailableSchema)({ ...response, profileExportValidUntil }),
          ),
        ).toBe(true);
      }
    }
  });
  it.effect('requires a finite-or-null private page deadline without changing the public field codecs', () =>
    Effect.gen(function* privatePageCodec() {
      const page = { customers: [], hasMore: false, limit: 1, offset: 0 };
      expect(CustomerProfileExportPageResponseSchema.fields.limit).toBe(
        CustomerProfileExportPageRequestSchema.fields.limit,
      );
      expect(CustomerProfileExportPageResponseSchema.fields.offset).toBe(
        CustomerProfileExportPageRequestSchema.fields.offset,
      );
      expect(Option.isNone(Schema.decodeUnknownOption(CustomerProfileExportPageResponseSchema)(page))).toBe(true);
      for (const profileExportValidUntil of [null, '2026-11-25T10:00:01.000Z']) {
        const privatePage = { ...page, profileExportValidUntil };
        const decoded = yield* Schema.decodeUnknownEffect(CustomerProfileExportPageResponseSchema)(privatePage);
        expect(decoded).toEqual({
          ...privatePage,
          profileExportValidUntil:
            profileExportValidUntil === null ? Option.none() : Option.some(profileExportValidUntil),
        });
        expect(yield* Schema.encodeEffect(CustomerProfileExportPageResponseSchema)(decoded)).toEqual(privatePage);
      }
      for (const profileExportValidUntil of [undefined, '', 'unbounded', 'not-a-timestamp', Infinity, Number.NaN]) {
        expect(
          Option.isNone(
            Schema.decodeUnknownOption(CustomerProfileExportPageResponseSchema)({ ...page, profileExportValidUntil }),
          ),
        ).toBe(true);
      }
    }),
  );
  it.effect('distinguishes no AVAILABLE disclosure from empty search or offset pages using the real minimum', () =>
    Effect.gen(function* emptyPageDeadline() {
      const deadline = '2026-11-25T10:00:01.000Z';
      for (const { denied, ids, profileExportValidUntil, query } of [
        { denied: [], ids: [], profileExportValidUntil: null, query: { limit: 1, offset: 0 } },
        { denied: ['a', 'b'], ids: ['a', 'b'], profileExportValidUntil: null, query: { limit: 1, offset: 0 } },
        {
          denied: [],
          ids: ['a', 'b'],
          profileExportValidUntil: deadline,
          query: { limit: 1, offset: 0, q: 'no matching customer' },
        },
        { denied: [], ids: ['a', 'b'], profileExportValidUntil: deadline, query: { limit: 1, offset: 9 } },
      ]) {
        const page = yield* pageEligibleCustomers(query, scope, ids.map(candidate), (request) =>
          inspectRequest(denied)(request).pipe(
            Effect.map((result) =>
              result.outcome === 'AVAILABLE' && result.partyRef.resourceId === 'b'
                ? { ...result, profileExportValidUntil: deadline }
                : result,
            ),
          ),
        );
        const expected = {
          customers: [],
          hasMore: false,
          limit: query.limit,
          offset: query.offset,
          profileExportValidUntil:
            profileExportValidUntil === null ? Option.none() : Option.some(profileExportValidUntil),
        };
        expect(page).toEqual(expected);
        const encoded = yield* Schema.encodeEffect(CustomerProfileExportPageResponseSchema)(page);
        expect(yield* Schema.decodeUnknownEffect(CustomerProfileExportPageResponseSchema)(encoded)).toEqual(expected);
      }
    }).pipe(withStandInDatabaseClock),
  );
  for (const scenario of [
    { expectedId: 'a', expiredId: 'a', name: 'returned winner', query: { limit: 1, offset: 0 } },
    { expectedId: 'b', expiredId: 'a', name: 'skipped offset', query: { limit: 1, offset: 1 } },
    { expectedId: 'b', expiredId: 'a', name: 'nonmatching search', query: { limit: 1, offset: 0, q: 'matches' } },
    { expectedId: 'a', expiredId: 'b', name: 'lookahead', query: { limit: 1, offset: 0 } },
  ]) {
    for (const elapsed of [999, 1000]) {
      it.effect(
        `${scenario.name} permission ${elapsed === 1000 ? 'fails closed at exclusive expiry' : 'remains valid just before expiry'} during later inspection`,
        () =>
          Effect.gen(function* permissionExpiry() {
            const start = Date.parse('2026-11-25T10:00:00.000Z');
            const deadline = '2026-11-25T10:00:01.000Z';
            for (const partyType of ['PERSON', 'ORGANIZATION'] as const) {
              yield* TestClock.setTime(start);
              const calls: string[] = [];
              const profiles = new Map<string, typeof CustomerProfileExportAvailableSchema.Type>();
              for (const id of ['a', 'b', 'c']) {
                const response = available(id, id === scenario.expiredId ? deadline : undefined);
                const firstName = id === 'a' ? 'Private' : 'Matches';
                const result =
                  partyType === 'PERSON'
                    ? { ...response, firstName }
                    : yield* Schema.decodeUnknownEffect(CustomerProfileExportAvailableSchema)({
                        businessName: `${firstName} Organization ${id}`,
                        contacts: response.contacts,
                        outcome: response.outcome,
                        partyRef: response.partyRef,
                        partyType,
                        profileExportValidUntil: response.profileExportValidUntil,
                        revision: response.revision,
                      });
                profiles.set(id, result);
              }
              const read = pageEligibleCustomers(
                scenario.query,
                scope,
                ['a', 'b', 'c'].map(candidate),
                Effect.fnUntraced(function* laterInspection(request: CustomerProfileExportRowRequest) {
                  const id = request.profileRef.resourceId.slice('profile-'.length);
                  calls.push(id);
                  const result = profiles.get(id);
                  if (result === undefined) {
                    return yield* Effect.die(`Unexpected profile: ${id}`);
                  }
                  if (id === 'b') {
                    yield* TestClock.adjust(elapsed);
                  }
                  return result;
                }),
              );
              if (elapsed === 1000) {
                const failure = yield* Effect.flip(read);
                expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
                expect(failure).not.toHaveProperty('customers');
                expect(JSON.stringify(failure)).not.toContain(`${scenario.expiredId}@example.test`);
                expect(JSON.stringify(failure)).not.toContain('Private');
              } else {
                const page = yield* read;
                expect(page.customers.map(({ party }) => party.partyRef.resourceId)).toEqual([scenario.expectedId]);
                expect(page.hasMore).toBe(true);
                expect(page.profileExportValidUntil).toEqual(Option.some(deadline));
                const encoded = yield* Schema.encodeEffect(CustomerProfileExportPageResponseSchema)(page);
                expect(yield* Schema.decodeUnknownEffect(CustomerProfileExportPageResponseSchema)(encoded)).toEqual(
                  page,
                );
                expect(page.customers[0]?.party.profileExportValidUntil).toBe(
                  scenario.expectedId === scenario.expiredId ? deadline : '2100-01-01T00:00:00.000Z',
                );
              }
              expect(calls.slice(0, 2)).toEqual(['a', 'b']);
            }
          }).pipe(withStandInDatabaseClock),
      );
    }
  }
  it.effect('keeps the refusal of Party a refusal and its outage an outage', () =>
    Effect.gen(function* partyOutcomes() {
      const refused = yield* Effect.flip(partyExportAnswer({ _tag: 'Forbidden', reason: 'not granted' }));
      expect(Schema.is(ReadPermissionDenied)(refused)).toBe(true);
      for (const outcome of [
        { _tag: 'Unavailable', reason: 'unreachable', retryable: true },
        { _tag: 'NotFound', reason: 'absent' },
        { _tag: 'Rejected', code: 'not_current', reason: 'rejected' },
      ] as const) {
        const failure = yield* Effect.flip(partyExportAnswer(outcome));
        expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
      }
      const value = { profiles: [] };
      expect(yield* partyExportAnswer({ _tag: 'Ok', value })).toBe(value);
    }),
  );
  it.effect('does not convert owner failure or cross-company/tenant candidates to empty success', () =>
    Effect.gen(function* scopeAndFailure() {
      const local = candidate('a');
      const failed = yield* Effect.flip(
        pageEligibleCustomers({ limit: 1, offset: 0 }, scope, [local], () =>
          Effect.fail(customerExportPageUnavailable()),
        ),
      );
      expect(Schema.is(ReadHandlerUnavailable)(failed)).toBe(true);
      for (const foreign of [
        { ...local, profileRef: { ...local.profileRef, tenantId: '20000000-0000-4000-8000-000000000001' } },
        {
          ...local,
          authorizationSubject: {
            kind: 'RETAIL',
            partyRef: partyRef('a'),
            sellingLegalEntityRef: { ...company, resourceId: '20000000-0000-4000-8000-000000000002' },
          },
        },
      ]) {
        const invalid = yield* Effect.flip(
          pageEligibleCustomers(
            { limit: 1, offset: 0 },
            scope,
            [yield* Schema.decodeUnknownEffect(CustomerExportCandidateSchema)(foreign)],
            inspectRequest(),
          ),
        );
        expect(Schema.is(ReadHandlerUnavailable)(invalid)).toBe(true);
      }
    }),
  );
});
