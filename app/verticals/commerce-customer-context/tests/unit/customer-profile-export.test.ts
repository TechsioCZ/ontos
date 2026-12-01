import { ReadHandlerUnavailable, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { Array as Arr, Effect, Option, Order, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import {
  CustomerProfileExportAvailableSchema,
  CustomerProfileExportRequestSchema,
} from '@app/party-registry/apis/customer-profile-export';
import type {
  CustomerProfileExportRequest,
  CustomerProfileExportResponse,
} from '@app/party-registry/apis/customer-profile-export';
import type { CustomerProfileExportPageRequest } from '../../shared/apis/customer-profile-export-page.ts';
import {
  CustomerExportCandidateSchema,
  CustomerExportScanRowSchema,
} from '../../shared/domain/customer-profile-export-candidate.ts';
import type { CustomerExportCandidate } from '../../shared/domain/customer-profile-export-candidate.ts';
import { pageEligibleCustomers as readOwnerPage } from '../../src/api/customer-profile-export-page.read.ts';
import type { CustomerExportCursor } from '../../src/persistence/customer-profile-export-persistence.ts';
import {
  customerExportBatchSize,
  customerExportPageUnavailable,
} from '../../src/persistence/customer-profile-export-persistence.ts';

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
const company = {
  moduleId: 'core.identity',
  resourceId: legalEntityId,
  resourceType: 'core.identity.legal-entity',
  tenantId,
};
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
const available = (id: string) =>
  Schema.decodeUnknownSync(CustomerProfileExportAvailableSchema)({
    contacts: [{ type: 'EMAIL', value: `${id}@example.test` }],
    firstName: 'Synthetic',
    lastName: id,
    outcome: 'AVAILABLE',
    partyRef: partyRef(id),
    partyType: 'PERSON',
    revision: 1,
  });
const inspectRequest =
  (denied: readonly string[] = []) =>
  (request: CustomerProfileExportRequest): Effect.Effect<CustomerProfileExportResponse> => {
    if (request.authorizationSubject.kind !== 'RETAIL') {
      return Effect.die('Retail fixture requires a Party subject');
    }
    const id = request.authorizationSubject.partyRef.resourceId;
    return Effect.succeed(denied.includes(id) ? { outcome: 'NOT_AVAILABLE' } : available(id));
  };
const cursorKey = ({ kind, resourceId }: CustomerExportCursor) => `${kind === 'RETAIL' ? 0 : 1}:${resourceId}`;
const projectMixedProfile = ({ authorizationSubject }: CustomerProfileExportRequest) => {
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
  inspect: Parameters<typeof readOwnerPage>[3]['inspect'],
  owner: {
    currentRows?: () => readonly CustomerExportCandidate[];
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
          const ids = new Set(requested.map(({ profileRef }) => profileRef.resourceId));
          return currentRows().filter(({ profileRef }) => ids.has(profileRef.resourceId));
        }),
      inspect,
      scan: (after, limit) => Effect.sync(() => scan(after, limit)),
    },
  );
};

describe('canonical company customer export', () => {
  it('uses the exact request field codecs without treating a scan candidate as an authorized request', () => {
    const { fields } = CustomerExportCandidateSchema;
    const request = CustomerProfileExportRequestSchema.fields;
    expect(Object.keys(fields)).toEqual(Object.keys(request));
    expect(fields.authorizationSubject).toBe(request.authorizationSubject);
    expect(fields.profileRef).toBe(request.profileRef);
    const valid = candidate('a');
    const mismatched = { ...valid, profileRef: { ...valid.profileRef, tenantId: legalEntityId } };
    expect(Option.isSome(Schema.decodeUnknownOption(CustomerExportCandidateSchema)(mismatched))).toBe(true);
    expect(Option.isNone(Schema.decodeUnknownOption(CustomerProfileExportRequestSchema)(mismatched))).toBe(true);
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
        candidate: yield* Schema.encodeEffect(CustomerProfileExportRequestSchema)(permitted),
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
    }),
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
      }),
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
      }),
  );
  it.effect('deduplicates repeated eligible native profiles before pagination', () =>
    Effect.gen(function* deduplicate() {
      const local = candidate('a');
      const duplicated = { ...local, profileRef: { ...local.profileRef, resourceId: 'profile-z' } };
      const page = yield* pageEligibleCustomers({ limit: 1, offset: 0 }, scope, [duplicated, local], inspectRequest());
      expect(page.customers).toHaveLength(1);
      expect(page.customers[0]?.profileRef.resourceId).toBe('profile-a');
      expect(page.hasMore).toBe(false);
    }),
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
    }),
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
      }),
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
    }),
  );
  it.effect(
    'revocation during a later owner call invalidates earlier offset and lookahead and refills from the cursor',
    () =>
      Effect.gen(function* laterRevocation() {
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
            return inspectRequest(['c'])(request);
          },
          { currentRows: () => rows },
        );
        expect(calls).toEqual(['profile-a', 'profile-b', 'profile-c', 'profile-d', 'profile-e']);
        expect(page.customers.map(({ party }) => party.lastName)).toEqual(['d']);
        expect(page.hasMore).toBe(true);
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
            [Schema.decodeUnknownSync(CustomerExportCandidateSchema)(foreign)],
            inspectRequest(),
          ),
        );
        expect(Schema.is(ReadHandlerUnavailable)(invalid)).toBe(true);
      }
    }),
  );
});
