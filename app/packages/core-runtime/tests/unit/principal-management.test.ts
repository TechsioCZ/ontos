import { Effect, Option, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';

import type {
  PrincipalManagementPersistence,
  PrincipalManagementRepositoryService,
} from '../../src/auth/principal-management.ts';
import {
  bindApiKey,
  changePrincipalStatus,
  PrincipalManagementRepository,
  principalManagementRepositoryFromPersistence,
  setApiKeyBindingStatus,
  validateSupportImpersonation,
} from '../../src/auth/principal-management.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const principalId = '20000000-0000-4000-8000-000000000001';
const authBindingId = '30000000-0000-4000-8000-000000000001';

const unconfigured = (operation: string) => Effect.die(`${operation} is not configured in this test`);
const repositoryDefaults: PrincipalManagementPersistence = {
  createPrincipal: () => unconfigured('createPrincipal'),
  insertApiKeyBinding: () => unconfigured('insertApiKeyBinding'),
  loadApiKeyBinding: () => unconfigured('loadApiKeyBinding'),
  loadPrincipal: () => unconfigured('loadPrincipal'),
  loadSupportBindings: () => unconfigured('loadSupportBindings'),
  renamePlatformPrincipal: () => unconfigured('renamePlatformPrincipal'),
  setPlatformPrincipalStatus: () => unconfigured('setPlatformPrincipalStatus'),
  updateApiKeyBindingStatus: () => unconfigured('updateApiKeyBindingStatus'),
  updatePrincipalStatus: () => unconfigured('updatePrincipalStatus'),
};
const repository = (overrides: Partial<PrincipalManagementPersistence>): PrincipalManagementRepositoryService =>
  principalManagementRepositoryFromPersistence({
    ...repositoryDefaults,
    ...overrides,
  });
type OptionValue<Outcome> = Outcome extends Option.Option<infer Value> ? Value : never;
type PrincipalRecord = OptionValue<Effect.Success<ReturnType<PrincipalManagementPersistence['loadPrincipal']>>>;
type ApiKeyBindingRecord = OptionValue<Effect.Success<ReturnType<PrincipalManagementPersistence['loadApiKeyBinding']>>>;
const selectingPrincipal = (record: PrincipalRecord | undefined) =>
  repository({
    loadPrincipal: () => Effect.succeed(Option.fromNullishOr(record)),
  });
const selectingBinding = (record: ApiKeyBindingRecord | undefined) =>
  repository({
    loadApiKeyBinding: () => Effect.succeed(Option.fromNullishOr(record)),
  });
const repositoryForSupportParticipants = (results: readonly (readonly { readonly authBindingId: string }[])[]) => {
  let call = 0;
  return repository({
    loadSupportBindings: () =>
      Effect.sync(() => {
        const result = results[call] ?? [];
        call += 1;
        return result;
      }),
  });
};
const provideRepository = (service: PrincipalManagementRepositoryService) =>
  Effect.provideService(PrincipalManagementRepository, service);
it.effect('never lets a tenant administrator change the status of a platform system principal', () =>
  Effect.gen(function* rejectsSystemPrincipalStatusChange() {
    const updated: string[] = [];
    const transaction = repository({
      loadPrincipal: () =>
        Effect.succeed(
          Option.some({ kind: 'system' as const, platformRole: 'access_release_actor', status: 'active' as const }),
        ),
      updatePrincipalStatus: (input) =>
        Effect.sync(() => {
          updated.push(input.principalId);
          return Option.none();
        }),
    });
    for (const newStatus of ['disabled', 'archived'] as const) {
      const failure = yield* Effect.flip(
        changePrincipalStatus({ expectedStatus: 'active', newStatus, principalId, reason: 'Stop', tenantId }).pipe(
          provideRepository(transaction),
        ),
      );
      expect(Predicate.isTagged(failure, 'IdentityTargetInvalidError')).toBe(true);
    }
    expect(updated).toEqual([]);
  }),
);
it.effect('never lets a tenant administrator change the status of a module internal workload principal', () =>
  Effect.gen(function* rejectsWorkloadPrincipalStatusChange() {
    const updated: string[] = [];
    const transaction = repository({
      loadPrincipal: () =>
        Effect.succeedSome({ kind: 'service' as const, platformRole: 'internal_workload', status: 'active' as const }),
      updatePrincipalStatus: (input) =>
        Effect.sync(() => {
          updated.push(input.principalId);
          return Option.none();
        }),
    });
    for (const newStatus of ['disabled', 'archived'] as const) {
      const failure = yield* Effect.flip(
        changePrincipalStatus({ expectedStatus: 'active', newStatus, principalId, reason: 'Stop', tenantId }).pipe(
          provideRepository(transaction),
        ),
      );
      expect(Predicate.isTagged(failure, 'IdentityTargetInvalidError')).toBe(true);
    }
    expect(updated).toEqual([]);
  }),
);
it.effect('rejects human principal administration and managed keys targeting humans', () =>
  Effect.gen(function* rejectsHumanPrincipalAdministration() {
    const transaction = selectingPrincipal({
      kind: 'human',
      platformRole: null,
      status: 'active',
    });
    const principalError = yield* Effect.flip(
      changePrincipalStatus({
        expectedStatus: 'active',
        newStatus: 'disabled',
        principalId,
        reason: 'Offboarding',
        tenantId,
      }).pipe(provideRepository(transaction)),
    );
    const bindingError = yield* Effect.flip(
      bindApiKey({
        managed: true,
        principalId,
        providerSubjectId: 'provider-key-id',
        tenantId,
      }).pipe(provideRepository(transaction)),
    );

    expect(Predicate.isTagged(principalError, 'IdentityTargetInvalidError')).toBe(true);
    expect(Predicate.isTagged(bindingError, 'IdentityTargetInvalidError')).toBe(true);
  }),
);
it.effect('leaves every status of a system principal to its system workload enrollment', () =>
  Effect.gen(function* refusesSystemPrincipalStatusChanges() {
    // Disabling, reactivating or archiving a system Principal here would let a second one be enrolled beside it.
    for (const [expectedStatus, newStatus] of [
      ['active', 'disabled'],
      ['disabled', 'active'],
      ['active', 'archived'],
    ] as const) {
      const refusal = yield* Effect.flip(
        changePrincipalStatus({ expectedStatus, newStatus, principalId, reason: 'Pause the worker', tenantId }).pipe(
          provideRepository(
            repository({
              loadPrincipal: () => Effect.succeedSome({ kind: 'system', platformRole: null, status: expectedStatus }),
              updatePrincipalStatus: () => unconfigured('updatePrincipalStatus'),
            }),
          ),
        ),
      );
      expect(Predicate.isTagged(refusal, 'IdentityTargetInvalidError')).toBe(true);
      // Every system Principal is the platform's own here, an enrollment's included (without a platform role).
      expect(refusal).toMatchObject({ reason: 'The platform manages its own principals' });
    }
  }),
);
it.effect('enforces expected state, terminal revocation, and revocation reasons', () =>
  Effect.gen(function* enforcesBindingLifecycle() {
    const conflictError = yield* Effect.flip(
      setApiKeyBindingStatus({
        authBindingId,
        expectedStatus: 'active',
        managed: true,
        newStatus: 'revoked',
        principalId,
        reason: 'Rotate',
        tenantId,
      }).pipe(
        provideRepository(
          selectingBinding({
            bindingStatus: 'disabled',
            principalKind: 'service',
            principalStatus: 'active',
          }),
        ),
      ),
    );
    const terminalError = yield* Effect.flip(
      setApiKeyBindingStatus({
        authBindingId,
        expectedStatus: 'revoked',
        managed: true,
        newStatus: 'active',
        principalId,
        tenantId,
      }).pipe(
        provideRepository(
          selectingBinding({
            bindingStatus: 'revoked',
            principalKind: 'service',
            principalStatus: 'active',
          }),
        ),
      ),
    );
    const reasonError = yield* Effect.flip(
      setApiKeyBindingStatus({
        authBindingId,
        expectedStatus: 'active',
        managed: true,
        newStatus: 'revoked',
        principalId,
        reason: '   ',
        tenantId,
      }).pipe(
        provideRepository(
          selectingBinding({
            bindingStatus: 'active',
            principalKind: 'service',
            principalStatus: 'active',
          }),
        ),
      ),
    );

    expect(Predicate.isTagged(conflictError, 'IdentityLifecycleConflictError')).toBe(true);
    expect(Predicate.isTagged(terminalError, 'IdentityLifecycleConflictError')).toBe(true);
    expect(Predicate.isTagged(reasonError, 'IdentityTargetInvalidError')).toBe(true);
  }),
);
it.effect('rejects managed binding transitions for human or inactive targets', () =>
  Effect.gen(function* rejectsIneligibleBindingTargets() {
    const records = [
      {
        bindingStatus: 'active',
        principalKind: 'human',
        principalStatus: 'active',
      },
      {
        bindingStatus: 'active',
        principalKind: 'service',
        principalStatus: 'disabled',
      },
    ] satisfies readonly ApiKeyBindingRecord[];
    yield* Effect.forEach(
      records,
      (record) =>
        Effect.gen(function* rejectsIneligibleBindingTarget() {
          const error = yield* Effect.flip(
            setApiKeyBindingStatus({
              authBindingId,
              expectedStatus: 'active',
              managed: true,
              newStatus: 'disabled',
              principalId,
              tenantId,
            }).pipe(provideRepository(selectingBinding(record))),
          );
          expect(Predicate.isTagged(error, 'IdentityTargetInvalidError')).toBe(true);
        }),
      { concurrency: 1 },
    );
  }),
);
it.effect('binds only eligible active self and managed principal kinds without secret material', () =>
  Effect.gen(function* bindsEligiblePrincipal() {
    let inserted: Parameters<PrincipalManagementPersistence['insertApiKeyBinding']>[0] | undefined;
    const transaction = repository({
      insertApiKeyBinding: (value) =>
        Effect.sync(() => {
          inserted = value;
          return Option.some({ authBindingId });
        }),
      loadPrincipal: () => Effect.succeedSome({ kind: 'service', platformRole: null, status: 'active' }),
    });
    const result = yield* bindApiKey({
      managed: true,
      principalId,
      providerSubjectId: 'provider-key-id',
      tenantId,
    }).pipe(provideRepository(transaction));

    expect(result).toEqual({ authBindingId, status: 'active' });
    expect(inserted?.providerSubjectId).toBe('provider-key-id');
    expect('key' in (inserted ?? {})).toBe(false);
    expect('secret' in (inserted ?? {})).toBe(false);
    expect('hash' in (inserted ?? {})).toBe(false);
  }),
);
it.effect('maps an existing API key binding to a lifecycle conflict', () =>
  Effect.gen(function* mapsExistingBindingToConflict() {
    const transaction = repository({
      insertApiKeyBinding: () => Effect.succeedNone,
      loadPrincipal: () => Effect.succeedSome({ kind: 'service', platformRole: null, status: 'active' }),
    });

    const error = yield* Effect.flip(
      bindApiKey({
        managed: true,
        principalId,
        providerSubjectId: 'duplicate-provider-key-id',
        tenantId,
      }).pipe(provideRepository(transaction)),
    );

    expect(Predicate.isTagged(error, 'IdentityLifecycleConflictError')).toBe(true);
  }),
);
const replacedBindingId = '30000000-0000-4000-8000-000000000009';
it.effect('closes the replaced API key binding in the same write set that installs its replacement', () =>
  Effect.gen(function* replacesBindingAtomically() {
    const writes: string[] = [];
    const transaction = repository({
      insertApiKeyBinding: () =>
        Effect.sync(() => {
          writes.push('insert');
          return Option.some({ authBindingId });
        }),
      loadApiKeyBinding: () =>
        Effect.succeedSome({ bindingStatus: 'active', principalKind: 'service', principalStatus: 'active' }),
      loadPrincipal: () => Effect.succeedSome({ kind: 'service', platformRole: null, status: 'active' }),
      updateApiKeyBindingStatus: (value) =>
        Effect.sync(() => {
          writes.push(`${value.authBindingId}:${value.newStatus}:${value.reason}`);
          return Option.some({ status: value.newStatus });
        }),
    });

    const result = yield* bindApiKey({
      managed: true,
      principalId,
      providerSubjectId: 'replacement-key-id',
      replaces: { authBindingId: replacedBindingId, reason: 'Scheduled rotation' },
      tenantId,
    }).pipe(provideRepository(transaction));

    expect(result).toEqual({ authBindingId, status: 'active' });
    expect(writes).toEqual(['insert', `${replacedBindingId}:revoked:Scheduled rotation`]);
  }),
);
it.effect('refuses a replacement whose old binding already changed, so the caller rolls both writes back', () =>
  Effect.gen(function* refusesStaleReplacement() {
    const transaction = repository({
      insertApiKeyBinding: () => Effect.succeedSome({ authBindingId }),
      loadApiKeyBinding: () =>
        Effect.succeedSome({ bindingStatus: 'revoked', principalKind: 'service', principalStatus: 'active' }),
      loadPrincipal: () => Effect.succeedSome({ kind: 'service', platformRole: null, status: 'active' }),
    });

    const error = yield* Effect.flip(
      bindApiKey({
        managed: true,
        principalId,
        providerSubjectId: 'replacement-key-id',
        replaces: { authBindingId: replacedBindingId, reason: 'Scheduled rotation' },
        tenantId,
      }).pipe(provideRepository(transaction)),
    );

    expect(Predicate.isTagged(error, 'IdentityLifecycleConflictError')).toBe(true);
  }),
);
it.effect('requires exactly one active tenant-local user binding for both impersonation participants', () =>
  Effect.gen(function* validatesSupportParticipants() {
    const original = [{ authBindingId }];
    const target = [{ authBindingId: '30000000-0000-4000-8000-000000000002' }];
    const input: Parameters<typeof validateSupportImpersonation>[0] = {
      checkpoint: 'requested',
      originalAuthBindingId: authBindingId,
      originalPrincipalId: principalId,
      targetPrincipalId: '20000000-0000-4000-8000-000000000002',
      tenantId,
    };

    yield* validateSupportImpersonation(input).pipe(
      provideRepository(repositoryForSupportParticipants([original, target])),
    );
    const error = yield* Effect.flip(
      validateSupportImpersonation(input).pipe(provideRepository(repositoryForSupportParticipants([original, []]))),
    );

    expect(Predicate.isTagged(error, 'IdentityTargetInvalidError')).toBe(true);

    yield* validateSupportImpersonation({
      ...input,
      checkpoint: 'stopped',
    }).pipe(provideRepository(repositoryForSupportParticipants([original, target])));
  }),
);
