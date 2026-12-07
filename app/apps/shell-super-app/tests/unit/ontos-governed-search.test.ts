import { makeModuleContractFixture } from '@app/core-runtime/testing/module-contract';
import { counterpartyResourceDescriptor } from '@app/party-registry/resources/counterparty';
import { partyResourceDescriptor } from '@app/party-registry/resources/party';
import { declaredCall, moduleOperation } from '@app/core-runtime/sdk';
import { PlanningEvidenceSchema } from '@app/core-runtime/search/planning/contract';
import type { PlanningEvidence } from '@app/core-runtime/search/planning/contract';
import { bindPlanningReadCall } from '@app/core-runtime/search/planning/governed-call';
import {
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Inspectable,
  Layer,
  Logger,
  Redacted,
  Result,
  Schema,
  Struct,
} from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import type { ShellInstalledCatalog } from '../../api/modules/installed-module-catalog.ts';
import {
  GovernedSearchRegistry,
  ontosRetrievalGroup,
  runOntosGovernedSearch,
} from '../../api/ontos-search/governed-search/retrieval.ts';
import type {
  GovernedOwnerRequest,
  GovernedSearchGateway,
  GovernedSearchOwnerBinding,
} from '../../api/ontos-search/governed-search/retrieval.ts';
import { ShellProviderUnavailableError } from '../../api/ontos-search/provider-contracts.ts';
import type {
  OntosSearchRequest,
  ShellProviderAssertionIssuer,
  ShellSearchProviderRequest,
} from '../../api/ontos-search/provider-contracts.ts';
import { searchProviders } from '../../api/ontos-search/providers.ts';
import { makeOntosSearch } from '../../api/ontos-search/service.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { makeShellTestAccessGate, shellTestScope } from '../support/access-decision-double.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '20000000-0000-4000-8000-000000000001';
const baseContract = makeModuleContractFixture({ appId: 'party-registry', moduleId: 'party.registry' });
const declaration = (key: string) => ({
  key,
  kind: 'read',
  modes: ['run'],
  placement: { group: 'search', level: 'basic' },
  risk: 'sensitive',
  selectors: ['all'],
});
const searchContribution = (name: string, accessKey: string, moduleId = 'party.registry') => ({
  accessDeclaration: declaration(accessKey),
  contributionKey: `${moduleId}.search.${name}`,
  entrypoint: {
    access: 'read',
    authorization: { kind: 'protected' },
    entrypointKey: `${moduleId}.search.${name}`,
    moduleKey: moduleId,
    role: 'search',
    scope: 'tenant',
  },
  searchKey: `${moduleId}.${name}`,
});
const contract = {
  ...baseContract,
  manifest: {
    ...baseContract.manifest,
    publicSurface: {
      ...baseContract.manifest.publicSurface,
      resourceTypes: [counterpartyResourceDescriptor, partyResourceDescriptor],
      search: [
        {
          accessFiltering: 'resource_permission',
          accessKey: 'party.registry.counterparty.search',
          key: 'party.registry.counterparties',
          legalEntityScope: 'required',
          owningModuleId: 'party.registry',
          requestFilters: ['includeArchived', 'role'],
          resourceType: 'party.registry.counterparty',
        },
        {
          accessFiltering: 'tenant_scope',
          accessKey: 'party.registry.party.search',
          key: 'party.registry.parties',
          legalEntityScope: 'optional',
          owningModuleId: 'party.registry',
          requestFilters: ['includeArchived'],
          resourceType: 'party.registry.party',
          tenantPermission: 'read_party_identity',
        },
      ],
      shellContributions: {
        ...baseContract.manifest.publicSurface.shellContributions,
        search: [
          searchContribution('counterparties', 'party.registry.counterparty.search'),
          searchContribution('parties', 'party.registry.party.search'),
        ],
      },
    },
  },
};

const partyKey = 'party.registry.party.search';
const counterpartyKey = 'party.registry.counterparty.search';
const context = shellTestScope({ legalEntityId, principalId: '40000000-0000-4000-8000-000000000008', tenantId });
const query = 'ACME';
const sentinel = 'synthetic-query-sentinel';
const fail = () => Effect.fail(new ShellProviderUnavailableError({ cause: new Error(sentinel) }));
const issueAssertion = () => Effect.succeed(Redacted.make('Bearer issued-assertion'));
const ok = (candidates: readonly unknown[] = [], appliedPredicateIds: readonly string[] = []) =>
  Effect.succeed({ appliedPredicateIds, candidates, mode: 'candidates' });
const empty = () => ok();
const verifyRequest = Schema.Struct({ evidence: PlanningEvidenceSchema, purpose: Schema.String, use: Schema.String });
const verifyResponse = Schema.Struct({ allowed: Schema.Boolean });
const party = (id: number, title?: string) => {
  const row = {
    archived: false,
    kind: 'party' as const,
    matchedViaAlias: false,
    ref: {
      moduleId: 'party.registry',
      resourceId: `30000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
      resourceType: 'party.registry.party',
      tenantId,
    },
  };
  return title === undefined ? row : { ...row, title };
};
const counterparty = () => ({
  currentRoles: ['CUSTOMER'],
  kind: 'counterparty' as const,
  legalEntity: { legalEntityId, tenantId },
  party: { archived: false, matchedViaAlias: false, ref: party(1).ref, title: query },
  ref: { ...party(2).ref, resourceType: counterpartyResourceDescriptor.key },
  title: query,
});
const hit = (
  display: ReturnType<typeof party> | ReturnType<typeof counterparty>,
  reason = 'direct',
  locus = 'title-match',
) => {
  const { ref } = display;
  const revision = 'rev-1';
  return {
    candidate: {
      coherentSubject: display.kind === 'counterparty' ? display.party.ref : ref,
      evidence: [
        {
          basis: {
            field: 'name',
            locale: 'en',
            origin: 'owner-source',
            ref,
            representationId: locus,
            representationRevision: 'text-2',
            revision,
            use: 'internal-search',
          },
          kind: 'lexical',
          locator: { kind: 'text-span', length: 4, offsetUnit: 'utf16-code-units', start: 0 },
          mechanism: reason,
          slots: ['name'],
        },
      ],
      group: ontosRetrievalGroup,
      ref,
      revision,
    },
    display,
    source: { locator: locus, ref, sourceRevision: revision },
  };
};
const consumer = 'ontos-search';
const heldReads = (grants: readonly ReturnType<typeof hit>[], roleStatus?: 'satisfied' | 'not-satisfied') =>
  Object.values(Object.groupBy(grants, ({ candidate }) => candidate.ref.resourceId)).flatMap((rows) => {
    const first = rows?.[0]?.candidate;
    return first === undefined
      ? []
      : [
          {
            coherentSubject: first.coherentSubject,
            evidenceGrants: rows?.flatMap(({ candidate }) => candidate.evidence.map((evidence) => ({ evidence }))),
            group: first.group,
            predicateResults:
              roleStatus === undefined
                ? []
                : [
                    {
                      coherentSubject: first.coherentSubject,
                      predicate: {
                        id: 'role',
                        kind: 'owner-rule',
                        ownerModuleId: 'party.registry',
                        rule: 'role:eq:text:CUSTOMER',
                        ruleRevision: '1',
                      },
                      status: roleStatus,
                    },
                  ],
            ref: first.ref,
            revision: first.revision,
          },
        ];
  });
const makeFixture = Effect.fn('GovernedSearchTest.fixture')(function* fixture(
  respond: GovernedSearchOwnerBinding['read'],
  options: {
    readonly authority?: GovernedSearchOwnerBinding['readCurrentAuthority'];
    readonly grants?: readonly ReturnType<typeof hit>[];
    readonly partyAccess?: 'allowed' | 'denied';
    readonly roleStatus?: 'satisfied' | 'not-satisfied';
    readonly verify?: (
      binding: string,
      evidence: PlanningEvidence,
    ) => Effect.Effect<boolean, ShellProviderUnavailableError>;
  } = {},
) {
  const catalog = yield* makeInstalledModuleCatalogLoader(makeCompositionSnapshot([contract]));
  const calls: GovernedOwnerRequest[] = [];
  const checks: PlanningEvidence[] = [];
  const authorityChecks: Parameters<GovernedSearchOwnerBinding['readCurrentAuthority']>[1][] = [];
  const grants = options.grants ?? [hit(party(1, query))];
  const firstRead = yield* Deferred.make<true>();
  const secondRead = yield* Deferred.make<true>();
  const governed: GovernedSearchOwnerBinding = {
    bindEvidence: (scope, { contributionKey, moduleId, requestBinding }) =>
      bindPlanningReadCall({
        declaration: declaredCall(
          moduleOperation({
            kind: 'read',
            path: '/test-current-source',
            provider: { entrypointKey: contributionKey, moduleId, schemaVersion: '1' },
            request: verifyRequest,
            response: verifyResponse,
          }),
          'ontos-search',
        ),
        invoke: ({ evidence }) =>
          Effect.sync(() => checks.push(evidence)).pipe(
            Effect.flatMap(() => options.verify?.(requestBinding, evidence) ?? Effect.succeed(true)),
            Effect.match({
              onFailure: (error) => ({ _tag: 'Unavailable', reason: error._tag, retryable: false }) as const,
              onSuccess: (allowed) => ({ _tag: 'Ok', value: { allowed } }) as const,
            }),
          ),
        scope,
      }),
    read: (request) =>
      Effect.sync(() => calls.push(request)).pipe(
        Effect.flatMap((count) => Deferred.succeed(count === 1 ? firstRead : secondRead, true)),
        Effect.andThen(respond(request)),
      ),
    readCurrentAuthority: (scope, input) => {
      authorityChecks.push(input);
      if (options.authority !== undefined) {
        return options.authority(scope, input);
      }
      const binding = calls.at(-1)?.requestBinding;
      if (binding === undefined) {
        return Effect.fail({ kind: 'unavailable' });
      }
      return Effect.succeed({
        consumer,
        reads: heldReads(grants, options.roleStatus),
        requestBinding: binding,
        tenantId,
      });
    },
  };
  const gateway: GovernedSearchGateway = { governed, search: () => Effect.succeed([party(1, query)]) };
  const service = makeOntosSearch(
    {
      access: makeShellTestAccessGate({
        answers: { [counterpartyKey]: 'allowed', [partyKey]: options.partyAccess ?? 'allowed' },
      }),
      catalog: Effect.succeed(catalog),
      issueAssertion,
      moduleStates: {
        getTenantModuleStates: (_tenant, modules) =>
          Effect.succeed(modules.map((moduleKey) => ({ moduleKey, state: 'active' }))),
      },
    },
    gateway,
  );
  return { authorityChecks, calls, catalog, checks, firstRead, gateway, issueAssertion, secondRead, service };
});

const run = (
  fixture: { readonly catalog: ShellInstalledCatalog; readonly gateway: GovernedSearchGateway },
  onlyParty = false,
) =>
  runOntosGovernedSearch({
    catalog: fixture.catalog,
    context,
    issueAssertion,
    providers: searchProviders(fixture.catalog).filter(
      ({ descriptor }) => !onlyParty || descriptor.resourceType === partyResourceDescriptor.key,
    ),
    request: { query },
  }).pipe(Effect.provideContext(Context.make(GovernedSearchRegistry, fixture.gateway)));
const isParty = ({ contributionKey }: GovernedOwnerRequest) => contributionKey.endsWith('.parties');
const rejected = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect.pipe(Effect.result, Effect.map(Result.isFailure));

it.effect(
  'preserves the filter-free blank shortcut but rejects blank or unsupported mandatory intent before dispatch',
  () =>
    Effect.gen(function* mandatoryIntent() {
      const both = yield* makeFixture(empty);
      expect(yield* both.service.search(context, { query: '  ' })).toEqual({ partial: false, results: [] });
      expect(yield* rejected(both.service.search(context, { query: '  ', role: 'CUSTOMER' }))).toBe(true);
      expect(yield* rejected(both.service.search(context, { includeArchived: false, query: '  ' }))).toBe(true);
      const request = { query: `role:CUSTOMER ${query}`, role: 'CUSTOMER' } as const;
      expect(yield* rejected(both.service.search(context, request))).toBe(true);
      expect(both.calls).toEqual([]);
      const allowed = yield* makeFixture(() => ok([], ['role']), { partyAccess: 'denied' });
      expect(yield* allowed.service.search(context, request)).toEqual({ partial: false, results: [] });
      expect(allowed.calls.map(({ query: text, resourceType, role }) => ({ query: text, resourceType, role }))).toEqual(
        [{ query, resourceType: counterpartyResourceDescriptor.key, role: 'CUSTOMER' }],
      );
    }),
);

it.effect('merges current authorized match reasons by ref and keeps the exact display DTO and ordering', () =>
  Effect.gen(function* verifiedParity() {
    const first = party(1, query);
    const second = party(2, query);
    const withheld = party(3);
    const earlier = party(4, 'Aardvark');
    const foreign = { ...earlier, ref: { ...earlier.ref, tenantId: '10000000-0000-4000-8000-000000000002' } };
    const otherOwner = { ...earlier, ref: { ...earlier.ref, resourceType: counterpartyResourceDescriptor.key } };
    const fixture = yield* makeFixture(
      (request) =>
        isParty(request)
          ? ok([
              hit(withheld),
              hit(second),
              hit(earlier),
              hit(foreign),
              hit(otherOwner),
              hit(first),
              hit(first, 'synonym', 'alias-match'),
              hit({ ...withheld, title: query }, 'synonym', 'alias-match'),
            ])
          : empty(),
      {
        grants: [
          hit(first),
          hit(first, 'synonym', 'alias-match'),
          hit(second),
          hit(withheld),
          hit(withheld, 'synonym', 'alias-match'),
          hit(earlier),
        ],
      },
    );
    const result = yield* run(fixture);
    const firstHit = result.groups
      .flatMap(({ hits }) => hits)
      .find(({ ref }) => ref.resourceId === first.ref.resourceId);
    expect(firstHit?.evidence).toHaveLength(2);
    expect(firstHit?.evidence).toContainEqual(hit(first).candidate.evidence[0]);
    expect(firstHit?.evidence).toContainEqual(hit(first, 'synonym', 'alias-match').candidate.evidence[0]);
    expect(fixture.checks).toContainEqual({
      ...hit(first, 'synonym', 'alias-match').source,
      fields: [{ key: 'title', value: query }],
    });
    expect(fixture.authorityChecks[0]?.batches).toHaveLength(2);
    expect(fixture.authorityChecks[0]?.batches.flatMap(({ candidates }) => candidates)).toContainEqual(
      hit(first, 'synonym', 'alias-match').candidate,
    );
    const display = { partial: false, results: [earlier, first, second, withheld] };
    expect(result.response).toEqual(display);
    expect(yield* fixture.service.search(context, { query })).toEqual(display);
    expect(result.readiness).toEqual({ lexical: 'ready', semantic: 'unavailable', visual: 'unavailable' });
  }),
);

it.effect('rechecks the combined successful set and never releases a revoked match reason or failed verification', () =>
  Effect.gen(function* revokeGrant() {
    const granted = hit(party(1, query));
    const revoked = hit(party(1), 'synonym');
    const unissuedLocator = hit(party(1), 'direct', 'unissued-locator');
    const fixture = yield* makeFixture(
      (request) => (isParty(request) ? ok([granted, revoked, unissuedLocator]) : empty()),
      {
        grants: [hit(party(1, query))],
      },
    );
    const result = yield* run(fixture);
    expect(result.groups.flatMap(({ hits }) => hits).flatMap(({ evidence }) => evidence)).toEqual(
      granted.candidate.evidence,
    );
    expect(result.response).toEqual({ partial: false, results: [granted.display] });
    const verifierFails = yield* makeFixture((request) => (isParty(request) ? ok([granted]) : empty()), {
      verify: fail,
    });
    expect(yield* verifierFails.service.search(context, { query })).toEqual({ partial: true, results: [] });
    const noVerification = yield* makeFixture((request) => (isParty(request) ? ok([granted]) : fail()), {
      verify: fail,
    });
    expect(yield* rejected(run(noVerification))).toBe(true);
    const finalFails = yield* makeFixture(() => ok([granted]), {
      authority: () => Effect.fail({ kind: 'unavailable' }),
    });
    expect(yield* rejected(run(finalFails))).toBe(true);
  }),
);

/** An owner's bare wire row: the Shell adds `kind` (and a Counterparty's title) when it decodes the row. */
const wire = (row: ReturnType<typeof party>) => Struct.omit(row, ['kind']);
const counterpartyWire = () => Struct.omit(counterparty(), ['kind', 'title']);
const reportedRequestKeys = [
  'appId',
  'authorization',
  'catalog',
  'compositionRevision',
  'contributionKey',
  'correlationId',
  'moduleId',
  'query',
  'release',
  'resourceType',
  'searchKey',
];
const unavailableModes = { lexical: 'unavailable', semantic: 'unavailable', visual: 'unavailable' };
const secondOwner = makeModuleContractFixture({ appId: 'other-registry', moduleId: 'other.registry' });
const secondModuleId = secondOwner.manifest.module.id;
const secondAccessKey = `${secondModuleId}.record.search`;
const secondResourceType = `${secondModuleId}.record`;
const secondContract = {
  ...secondOwner,
  manifest: {
    ...secondOwner.manifest,
    publicSurface: {
      ...secondOwner.manifest.publicSurface,
      resourceTypes: [{ ...partyResourceDescriptor, key: secondResourceType, owningModuleId: secondModuleId }],
      search: [
        {
          accessFiltering: 'resource_permission',
          accessKey: secondAccessKey,
          key: `${secondModuleId}.records`,
          legalEntityScope: 'required',
          owningModuleId: secondModuleId,
          requestFilters: [],
          resourceType: secondResourceType,
        },
      ],
      shellContributions: {
        ...secondOwner.manifest.publicSurface.shellContributions,
        search: [searchContribution('records', secondAccessKey, secondModuleId)],
      },
    },
  },
};
const makeReportedFixture = Effect.fn('GovernedSearchTest.reportedFixture')(function* reportedFixture(
  respond: (request: ShellSearchProviderRequest) => Effect.Effect<readonly unknown[], ShellProviderUnavailableError>,
  partyAccess: 'allowed' | 'denied' = 'allowed',
  contracts: readonly unknown[] = [contract],
) {
  const catalog = yield* makeInstalledModuleCatalogLoader(makeCompositionSnapshot(contracts));
  const calls: ShellSearchProviderRequest[] = [];
  const assertions: {
    authorization: string;
    binding: Parameters<ShellProviderAssertionIssuer['issueAssertion']>[0];
  }[] = [];
  const countedAssertion: ShellProviderAssertionIssuer['issueAssertion'] = (binding) =>
    Effect.sync(() => {
      const authorization = `Bearer reported-${assertions.length}`;
      assertions.push({ authorization, binding });
      return Redacted.make(authorization);
    });
  const gateway: GovernedSearchGateway = {
    search: (request) => Effect.sync(() => calls.push(request)).pipe(Effect.andThen(respond(request))),
  };
  const service = makeOntosSearch(
    {
      access: makeShellTestAccessGate({
        answers: { [counterpartyKey]: 'allowed', [partyKey]: partyAccess, [secondAccessKey]: 'allowed' },
      }),
      catalog: Effect.succeed(catalog),
      issueAssertion: countedAssertion,
      moduleStates: {
        getTenantModuleStates: (_tenant, modules) =>
          Effect.succeed(modules.map((moduleKey) => ({ moduleKey, state: 'active' }))),
      },
    },
    gateway,
  );
  const runReported = (request: OntosSearchRequest, onlyParty = false) =>
    runOntosGovernedSearch({
      catalog,
      context,
      issueAssertion: countedAssertion,
      providers: searchProviders(catalog).filter(
        ({ descriptor }) => !onlyParty || descriptor.resourceType === partyResourceDescriptor.key,
      ),
      request,
    }).pipe(Effect.provideContext(Context.make(GovernedSearchRegistry, gateway)));
  return { assertions, calls, run: runReported, service };
});
const isPartySearch = ({ contributionKey }: ShellSearchProviderRequest) => contributionKey.endsWith('.parties');

it.effect('releases owner-reported rows without Core verification when the gateway carries no governed binding', () =>
  Effect.gen(function* ownerReported() {
    const first = party(1, query);
    const second = party(2, query);
    const withheld = party(3);
    const earlier = party(4, 'Aardvark');
    const foreignTenant = { ...earlier, ref: { ...earlier.ref, tenantId: '10000000-0000-4000-8000-000000000002' } };
    const foreignSurface = { ...earlier, ref: { ...earlier.ref, resourceType: counterpartyResourceDescriptor.key } };
    const fixture = yield* makeReportedFixture((request) =>
      Effect.succeed(
        isPartySearch(request)
          ? [withheld, second, foreignTenant, earlier, foreignSurface, first, first].map(wire)
          : [counterpartyWire()],
      ),
    );
    const result = yield* fixture.run({ query });
    const display = { partial: false, results: [earlier, first, counterparty(), second, withheld] };
    expect(result).toEqual({ groups: [], readiness: unavailableModes, response: display });
    expect(fixture.calls).toHaveLength(2);
    expect(fixture.assertions).toHaveLength(2);
    expect(fixture.calls.map((call) => Object.keys(call).toSorted())).toEqual([
      reportedRequestKeys,
      reportedRequestKeys,
    ]);
    expect(fixture.calls.map((call) => call.query)).toEqual([query, query]);
    expect(new Set(fixture.calls.map(({ correlationId }) => correlationId))).toEqual(new Set([context.correlationId]));
    expect(yield* fixture.service.search(context, { query })).toEqual(display);
  }),
);

it.effect('forwards a fresh assertion bound to each owner and scope across repeated searches', () =>
  Effect.gen(function* reportedAssertionBindings() {
    const fixture = yield* makeReportedFixture(() => Effect.succeed([]), 'denied', [contract, secondContract]);
    const repeatedScope = { ...context, correlationId: 'repeated-search' };
    yield* Effect.forEach([context, repeatedScope], (scope) => fixture.service.search(scope, { query }));
    expect(fixture.calls).toHaveLength(4);
    const expectedApps = [baseContract.deployment.appId, secondOwner.deployment.appId].toSorted();
    expect(
      [context, repeatedScope].map((scope) =>
        fixture.calls
          .filter(({ correlationId }) => correlationId === scope.correlationId)
          .map(({ appId }) => appId)
          .toSorted(),
      ),
    ).toEqual([expectedApps, expectedApps]);
    expect(fixture.assertions).toHaveLength(4);
    const forwarded = fixture.calls.map(({ authorization }) => Redacted.value(authorization));
    expect(new Set(forwarded).size).toBe(4);
    expect(forwarded.toSorted()).toEqual(fixture.assertions.map(({ authorization }) => authorization).toSorted());
    const bindings = fixture.calls.map(({ appId, authorization, compositionRevision, correlationId }) => ({
      expected: {
        appId,
        compositionRevision,
        context: correlationId === context.correlationId ? context : repeatedScope,
      },
      issued: fixture.assertions.find((entry) => entry.authorization === Redacted.value(authorization))?.binding,
    }));
    expect(bindings.map(({ issued }) => issued)).toEqual(bindings.map(({ expected }) => expected));
  }),
);

it.effect('silently drops reported Counterparties with a noncanonical nested Party identity', () =>
  Effect.gen(function* reportedNestedPartyIdentity() {
    const valid = counterpartyWire();
    const { ref } = valid.party;
    yield* Effect.forEach(
      [
        { ...ref, moduleId: 'other.registry' },
        { ...ref, resourceType: counterpartyResourceDescriptor.key },
      ],
      (invalidRef) =>
        Effect.gen(function* checkReportedPair() {
          const invalid = { ...valid, party: { ...valid.party, ref: invalidRef } };
          const fixture = yield* makeReportedFixture(() => Effect.succeed([invalid, valid]), 'denied');
          expect(yield* fixture.service.search(context, { query })).toEqual({
            partial: false,
            results: [counterparty()],
          });
        }),
      { discard: true },
    );
  }),
);

it.effect('forwards and certifies only declared owner-reported filters and refuses an undeclared one unread', () =>
  Effect.gen(function* ownerReportedFilters() {
    const row = party(1, query);
    const archived = yield* makeReportedFixture((request) => Effect.succeed(isPartySearch(request) ? [wire(row)] : []));
    expect(yield* archived.service.search(context, { includeArchived: true, query })).toEqual({
      partial: false,
      results: [row],
    });
    expect(archived.calls.map(({ includeArchived }) => includeArchived)).toEqual([true, true]);
    expect(archived.calls.map((call) => Object.keys(call).toSorted())).toEqual(
      [0, 1].map(() => [...reportedRequestKeys, 'includeArchived'].toSorted()),
    );
    const undeclared = yield* makeReportedFixture(() => Effect.succeed([wire(row)]));
    expect(yield* rejected(undeclared.service.search(context, { query, role: 'CUSTOMER' }))).toBe(true);
    expect(yield* rejected(undeclared.run({ query, role: 'CUSTOMER' }))).toBe(true);
    expect(undeclared.calls).toEqual([]);
    expect(undeclared.assertions).toEqual([]);
    const role = yield* makeReportedFixture(() => Effect.succeed([counterpartyWire()]), 'denied');
    expect(yield* role.service.search(context, { query, role: 'CUSTOMER' })).toEqual({
      partial: false,
      results: [counterparty()],
    });
    expect(role.calls.map(({ resourceType, role: forwarded }) => ({ forwarded, resourceType }))).toEqual([
      { forwarded: 'CUSTOMER', resourceType: counterpartyResourceDescriptor.key },
    ]);
  }),
);

it.effect(
  'fails an owner-reported step over its limit without truncation and counts a failed provider as partial',
  () =>
    Effect.gen(function* ownerReportedBounds() {
      const rows = (count: number) => Array.from({ length: count }, (_, index) => wire(party(index + 1, query)));
      const sole = yield* makeReportedFixture(() => Effect.succeed(rows(64)));
      expect(yield* rejected(sole.run({ query }, true))).toBe(true);
      const bounded = yield* makeReportedFixture(() => Effect.succeed(rows(63)));
      expect((yield* bounded.run({ query }, true)).response.results).toHaveLength(63);
      const overrun = yield* makeReportedFixture((request) =>
        Effect.succeed(isPartySearch(request) ? rows(32) : [counterpartyWire()]),
      );
      expect((yield* overrun.run({ query })).response).toEqual({ partial: true, results: [counterparty()] });
      const failing = yield* makeReportedFixture((request) =>
        isPartySearch(request) ? Effect.succeed([wire(party(1, query))]) : fail(),
      );
      expect(yield* failing.service.search(context, { query })).toEqual({
        partial: true,
        results: [party(1, query)],
      });
      const outage = yield* makeReportedFixture(fail);
      expect(yield* rejected(outage.service.search(context, { query }))).toBe(true);
      expect(outage.calls).toHaveLength(2);
    }),
);

const withBasis = (row: ReturnType<typeof hit>, ref: ReturnType<typeof party>['ref'], revision: string) => ({
  ...row,
  candidate: {
    ...row.candidate,
    evidence: row.candidate.evidence.map((reason) => ({ ...reason, basis: { ...reason.basis, ref, revision } })),
  },
});

it.effect('keeps result planning revision separate from the exact linked Party match revision', () =>
  Effect.gen(function* linkedRevision() {
    const display = counterparty();
    const initial = hit(display);
    const root = withBasis(
      {
        ...initial,
        candidate: { ...initial.candidate, revision: 'C7' },
        source: { ...initial.source, sourceRevision: 'C7' },
      },
      display.ref,
      'C7',
    );
    const linked = withBasis(root, display.party.ref, 'P3');
    const fixtureFor = (row: typeof linked, grant: typeof linked) =>
      makeFixture((request) => (isParty(request) ? empty() : ok([row])), { grants: [grant] });
    const current = yield* fixtureFor(linked, linked);
    const result = yield* run(current);
    const matches = result.groups.flatMap(({ hits }) => hits);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.evidence).toEqual(linked.candidate.evidence);
    expect(current.checks.map(({ sourceRevision }) => sourceRevision)).toEqual(['C7', 'C7']);
    expect(result.response).toEqual({ partial: false, results: [display] });
    expect(yield* current.service.search(context, { query })).toEqual(result.response);

    const changedResult = { ...linked, candidate: { ...linked.candidate, revision: 'C8' } };
    const stalePlan = yield* fixtureFor(changedResult, changedResult);
    expect((yield* run(stalePlan)).response).toEqual({ partial: true, results: [] });
    expect(stalePlan.checks).toEqual([]);
    const staleParty = yield* fixtureFor(linked, withBasis(linked, display.party.ref, 'P4'));
    expect((yield* run(staleParty)).groups.flatMap(({ hits }) => hits)).toEqual([]);

    const currentRoot = yield* fixtureFor(root, root);
    expect((yield* run(currentRoot)).response.results).toEqual([display]);
    const wrongRoot = withBasis(root, display.ref, 'C8');
    const staleRoot = yield* fixtureFor(wrongRoot, wrongRoot);
    expect((yield* run(staleRoot)).response).toEqual({ partial: true, results: [] });
    expect(staleRoot.checks).toEqual([]);
  }),
);

it.effect('requires the published nested Party identity even for a root-based Counterparty match', () =>
  Effect.gen(function* nestedPartyIdentity() {
    const display = counterparty();
    const initial = hit(display);
    const root = { ...initial, candidate: { ...initial.candidate, coherentSubject: display.ref } };
    const fixtureFor = (row: typeof root, sole: boolean) =>
      makeFixture((request) => (isParty(request) ? empty() : ok([row])), {
        grants: [root],
        partyAccess: sole ? 'denied' : 'allowed',
      });
    const valid = yield* fixtureFor(root, false);
    const result = yield* run(valid);
    expect(result.groups.flatMap(({ hits }) => hits)).toHaveLength(1);
    expect(yield* valid.service.search(context, { query })).toEqual({ partial: false, results: [display] });
    yield* Effect.forEach(
      [
        { ...display.party.ref, moduleId: 'other.module' },
        { ...display.party.ref, resourceType: counterpartyResourceDescriptor.key },
      ],
      (ref) =>
        Effect.gen(function* invalidIdentity() {
          const invalid = { ...root, display: { ...display, party: { ...display.party, ref } } };
          const mixed = yield* fixtureFor(invalid, false);
          const search = yield* run(mixed);
          expect(search.groups.flatMap(({ hits }) => hits)).toEqual([]);
          expect(search.response).toEqual({ partial: true, results: [] });
          expect(yield* mixed.service.search(context, { query })).toEqual(search.response);
          const sole = yield* fixtureFor(invalid, true);
          expect(yield* rejected(sole.service.search(context, { query }))).toBe(true);
        }),
    );
  }),
);

it.effect('requires a current owner predicate proof even when the owner read certified it', () =>
  Effect.gen(function* recheckRole() {
    const row = hit(counterparty());
    const request = { query, role: 'CUSTOMER' } as const;
    const read = () => ok([row], ['role']);
    const grants = [hit(counterparty())];
    const current = yield* makeFixture(read, { grants, partyAccess: 'denied', roleStatus: 'satisfied' });
    expect(yield* current.service.search(context, request)).toEqual({ partial: false, results: [row.display] });
    const revoked = yield* makeFixture(read, { grants, partyAccess: 'denied', roleStatus: 'not-satisfied' });
    expect(yield* rejected(revoked.service.search(context, request))).toBe(true);
    expect(revoked.authorityChecks[0]?.batches[0]?.candidates).toEqual([row.candidate]);
  }),
);

it.effect('counts only executed and certified successes and keeps error and log payloads free of query text', () =>
  Effect.gen(function* truthfulPartial() {
    const row = hit(party(1, query));
    const partial = yield* makeFixture((request) => (isParty(request) ? ok([row]) : fail()));
    expect(yield* partial.service.search(context, { query })).toEqual({ partial: true, results: [row.display] });
    const uncertified = yield* makeFixture((request) => (isParty(request) ? ok([row]) : ok([], ['includeArchived'])));
    expect(yield* uncertified.service.search(context, { includeArchived: false, query })).toEqual({
      partial: true,
      results: [],
    });
    expect(uncertified.checks).toEqual([]);
    const logs: unknown[] = [];
    const outage = yield* makeFixture(fail);
    const result = yield* outage.service
      .search(context, { query: sentinel })
      .pipe(
        Effect.result,
        Effect.provide(Logger.layer([Logger.make((options) => logs.push(Logger.formatStructured.log(options)))])),
      );
    expect(outage.calls).toHaveLength(2);
    expect(Result.isFailure(result)).toBe(true);
    expect(Inspectable.toStringUnknown(result)).not.toContain(sentinel);
    expect(Inspectable.toStringUnknown(logs)).not.toContain(sentinel);
  }),
);

it.effect('passes the allocated limit and rejects an overrun before any row can be discarded', () =>
  Effect.gen(function* enforceBound() {
    const rows = Array.from({ length: 64 }, (_, index) => hit(party(index + 1, query)));
    const tooMany = yield* makeFixture(() => ok(rows));
    expect(yield* rejected(run(tooMany, true))).toBe(true);
    expect(tooMany.calls.map(({ limit }) => limit)).toEqual([63]);
    expect(tooMany.checks).toEqual([]);
    const row = hit(party(1, query));
    const bounded = yield* makeFixture((request) => (isParty(request) ? ok([row]) : empty()));
    expect((yield* run(bounded)).response.results).toEqual([row.display]);
  }),
);

const verifyDelay = Effect.fn('GovernedSearchTest.deadline')(function* delayedSearch(
  delay: Duration.Duration,
  solo: boolean,
) {
  const row = hit(party(1, query));
  const fixture = yield* makeFixture((request) => (isParty(request) ? ok([row]) : empty()).pipe(Effect.delay(delay)));
  const fiber = yield* Effect.forkChild(run(fixture, solo));
  yield* Deferred.await(solo ? fixture.firstRead : fixture.secondRead);
  yield* TestClock.adjust(delay);
  expect((yield* Fiber.join(fiber)).response).toEqual({ partial: false, results: [row.display] });
});

const verifyReleaseDeadline = Effect.fn('GovernedSearchTest.releaseDeadline')(function* releaseDeadline() {
  const entered = yield* Deferred.make<true>();
  const fixture = yield* makeFixture(empty, {
    authority: (_scope, { request }) =>
      Deferred.succeed(entered, true).pipe(
        Effect.andThen(
          Effect.succeed({ consumer, reads: [], requestBinding: request.requestBinding, tenantId }).pipe(
            Effect.delay('40 seconds'),
          ),
        ),
      ),
  });
  const fiber = yield* Effect.forkChild(rejected(run(fixture)));
  yield* Deferred.await(entered);
  yield* TestClock.adjust('40 seconds');
  expect(yield* Fiber.join(fiber)).toBe(true);
});

const verifyAggregateDeadline = Effect.fn('GovernedSearchTest.aggregateDeadline')(function* releaseDeadline() {
  const entered = yield* Deferred.make<true>();
  const row = hit(party(1, query));
  const fixture = yield* makeFixture(() => ok([row]).pipe(Effect.delay('29 seconds')), {
    authority: () => Deferred.succeed(entered, true).pipe(Effect.andThen(Effect.never)),
    verify: () => Effect.succeed(true).pipe(Effect.delay('5 seconds')),
  });
  const fiber = yield* Effect.forkChild(rejected(run(fixture, true)));
  yield* Deferred.await(fixture.firstRead);
  yield* TestClock.adjust('40 seconds');
  yield* Deferred.await(entered);
  yield* TestClock.adjust('20 seconds');
  expect(yield* Fiber.join(fiber)).toBe(true);
});

const verifyEvidenceDeadline = Effect.fn('GovernedSearchTest.evidenceDeadline')(function* evidenceDeadline(
  delayedCheck: number,
) {
  const entered = yield* Deferred.make<true>();
  const survivor = hit(party(1, query));
  const slow = hit(counterparty());
  let checks = 0;
  const fixture = yield* makeFixture((request) => ok([isParty(request) ? survivor : slow]), {
    grants: [survivor, slow],
    verify: (_binding, evidence) => {
      if (evidence.ref.resourceType === slow.display.ref.resourceType) {
        checks += 1;
        if (checks === delayedCheck) {
          return Deferred.succeed(entered, true).pipe(Effect.andThen(Effect.sleep('31 seconds')), Effect.as(true));
        }
      }
      return Effect.succeed(true);
    },
  });
  const fiber = yield* Effect.forkChild(run(fixture));
  yield* Deferred.await(entered);
  yield* TestClock.adjust('31 seconds');
  const result = yield* Fiber.join(fiber);
  expect(checks).toBe(delayedCheck);
  expect(result.response).toEqual({ partial: true, results: [survivor.display] });
  expect(fixture.authorityChecks.flatMap(({ batches }) => batches.flatMap(({ candidates }) => candidates))).toEqual([
    survivor.candidate,
  ]);
});

it.layer(Layer.empty)('governed deadline', (suite) => {
  suite.effect('caps either evidence check without discarding the other provider receipt', () =>
    Effect.forEach([1, 2], verifyEvidenceDeadline, { discard: true }),
  );
  suite.effect('uses one bounded deadline without turning a local owner timeout into a global outage', () =>
    Effect.gen(function* deadlines() {
      const row = hit(party(1, query));
      yield* verifyDelay(Duration.millis(1600), false);
      yield* verifyDelay(Duration.seconds(4), true);
      yield* verifyReleaseDeadline();
      yield* verifyAggregateDeadline();
      const local = yield* makeFixture((request) => (isParty(request) ? ok([row]) : Effect.never));
      const localFiber = yield* Effect.forkChild(run(local));
      yield* Deferred.await(local.secondRead);
      yield* TestClock.adjust('30 seconds');
      expect((yield* Fiber.join(localFiber)).response).toEqual({ partial: true, results: [row.display] });
      const total = yield* makeFixture(() => Effect.never);
      const totalFiber = yield* Effect.forkChild(rejected(run(total)));
      yield* Deferred.await(total.secondRead);
      yield* TestClock.adjust('30 seconds');
      expect(yield* Fiber.join(totalFiber)).toBe(true);
      const interrupted = yield* makeFixture(() => Effect.never);
      const interruptedFiber = yield* Effect.forkChild(run(interrupted));
      yield* Deferred.await(interrupted.secondRead);
      yield* Fiber.interrupt(interruptedFiber);
      expect(Exit.isFailure(yield* Fiber.await(interruptedFiber))).toBe(true);
    }),
  );
});
