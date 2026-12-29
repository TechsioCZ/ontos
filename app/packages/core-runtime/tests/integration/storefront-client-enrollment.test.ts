import { NodeCrypto } from '@effect/platform-node';
import { and, eq, sql } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { expect, it } from 'effect-rstest';

import { PrincipalIdSchema, TenantIdSchema } from '../../src/access/ids.ts';
import { makeDrizzleAccessWorkloadBindings } from '../../src/access/workloads/bindings.ts';
import { revokeOperatorWorkloads } from '../../src/access/workloads/operator-enrollment-persistence.ts';
import {
  StorefrontClientEnrollmentError,
  changeCommunicationsHandoffRelayEnrollment,
  changeCoreMediaIngestEnrollment,
  changeCoreMediaOwnUploadMetadataEnrollment,
  changeInvitationRelayEnrollment,
  changePortalAuthRelayEnrollment,
  changeStorefrontClientEnrollment,
  changePublicationIntegrationEnrollment,
  previewStorefrontClientRegistration,
} from '../../src/access/workloads/storefront-client-enrollment-store.ts';
import {
  communicationsHandoffRelayDecisions,
  invitationRelayDecisions,
  portalAuthRelayDecisions,
} from '../../src/access/workloads/storefront-client-enrollment.ts';
import type { StorefrontClientEnrollmentCommand } from '../../src/access/workloads/storefront-client-enrollment-store.ts';
import { TrustedPrincipalContextSchema } from '../../src/actions/principal-context.ts';
import { loadDatabaseConnectionPair } from '../../src/db/config.ts';
import {
  accessWorkloadBindings,
  auditEvents,
  coreRelations,
  principalAuthBindings,
  principals,
  tenants,
} from '../../src/db/schema.ts';
import type { PrincipalKind } from '../../src/db/schema.ts';
import { makeTestDatabaseFromClient, makeTestPgClient } from '../support/database.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from '../support/database-identities.ts';

/*
 * The operator's Storefront Client enrollment on the real Core schema: written over the administrative connection and
 * read back by the gate's own workload reader over the runtime connection, so what the command binds is what a request
 * is admitted by. Access intent is append-only (D27), so this run's Tenants and Principals stay behind under random ids.
 */
const CLIENT = 'commerce.storefront-client';
const LOOKUP = 'commerce.storefront-registry.storefront-client';
const IDENTITY = 'core.identity-provider';
const INGEST = 'core.media.ingest';
const OWN_METADATA = 'core.media.own-upload-metadata';
const operator = 'ops@example.test';
const reason = 'A new shop of the Tenant goes live';
const nextUuid = SecureRandom.SecureRandom.use((crypto) => crypto.uuidV4());

const refusalCodes = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  Effect.flip(effect).pipe(
    Effect.map((failure) => (Schema.is(StorefrontClientEnrollmentError)(failure) ? failure.refusals : [failure])),
  );

const fixture = Effect.gen(function* storefrontClientFixture() {
  const connections = yield* loadDatabaseConnectionPair();
  const admin = yield* makeTestDatabaseFromClient(
    yield* makeTestPgClient(connections.admin.connectionString),
    coreRelations,
  );
  const runtime = yield* makeTestDatabaseFromClient(
    yield* makeTestPgClient(connections.runtime.connectionString),
    coreRelations,
  );
  const tenantId = yield* nextUuid;
  const foreignTenantId = yield* nextUuid;
  yield* admin.insert(tenants).values(
    [tenantId, foreignTenantId].map((id) => ({
      defaultLocale: 'en',
      name: 'Storefront client enrollment tenant',
      slug: `storefront-client-enrollment-${id}`,
      status: 'active' as const,
      tenantId: id,
    })),
  );
  const principal = Effect.fn('StorefrontClientEnrollmentTest.principal')(function* seedPrincipal(
    kind: PrincipalKind = 'service',
  ) {
    const principalId = yield* nextUuid;
    yield* admin.insert(principals).values({
      displayName: 'Storefront client',
      kind,
      principalId,
      status: 'active',
      systemWorkloadKey: kind === 'system' ? `core.media.enrollment-test-${principalId}` : null,
      tenantId,
    });
    return principalId;
  });
  const reader = makeDrizzleAccessWorkloadBindings({
    enrollment: FIXTURE_DATABASE_IDENTITY_ENROLLMENT,
    executor: runtime,
  });
  const admitted = Effect.fn('StorefrontClientEnrollmentTest.admitted')(function* admittedKeys(principalId: string) {
    const context = yield* Schema.decodeEffect(TrustedPrincipalContextSchema)({
      authBindingId: yield* nextUuid,
      authContextRef: 'better-auth-api-key:storefront-client-enrollment',
      authMethod: 'api_key',
      principalId,
      tenantId,
    });
    const { workloadKeys: keys } = yield* reader.readWorkloadAuthority({
      principalId: PrincipalIdSchema.make(principalId),
      scope: { ...context, correlationId: 'storefront-client-enrollment' },
      tenantId: TenantIdSchema.make(tenantId),
    });
    return [...keys].toSorted((left, right) => left.localeCompare(right));
  });
  const rows = (principalId: string) =>
    admin
      .select({
        bindingId: accessWorkloadBindings.bindingId,
        incarnation: accessWorkloadBindings.incarnation,
        revokedAt: accessWorkloadBindings.revokedAt,
        status: accessWorkloadBindings.status,
        workloadKey: accessWorkloadBindings.workloadKey,
      })
      .from(accessWorkloadBindings)
      .where(and(eq(accessWorkloadBindings.tenantId, tenantId), eq(accessWorkloadBindings.principalId, principalId)))
      .orderBy(accessWorkloadBindings.bindingId);
  const audited = (principalId: string) =>
    admin
      .select({ eventType: auditEvents.eventType, evidence: auditEvents.evidenceJson })
      .from(auditEvents)
      .where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.targetResourceId, principalId)))
      .orderBy(auditEvents.occurredAt);
  const register = (
    principalId: string,
    options: Partial<{ identityProvider: boolean; rebindRevoked: boolean; tenantId: string }> = {},
  ) =>
    changeStorefrontClientEnrollment(admin, {
      action: 'register',
      identityProvider: false,
      operator,
      principalId,
      reason,
      rebindRevoked: false,
      tenantId,
      ...options,
    } satisfies StorefrontClientEnrollmentCommand);
  const revoke = (principalId: string) =>
    changeStorefrontClientEnrollment(admin, { action: 'revoke', operator, principalId, reason, tenantId });
  const preview = (principalId: string) =>
    previewStorefrontClientRegistration(admin, { identityProvider: false, principalId, tenantId });

  const publicationIntegration = (
    principalId: string,
    command: { readonly action: 'register'; readonly rebindRevoked: boolean } | { readonly action: 'revoke' },
  ) => changePublicationIntegrationEnrollment(admin, { ...command, operator, principalId, reason, tenantId });

  type MachineCommand =
    | { readonly action: 'register'; readonly rebindRevoked: boolean; readonly tenantId?: string }
    | { readonly action: 'revoke'; readonly tenantId?: string };
  const machine = (change: typeof changeCoreMediaIngestEnrollment) => ({
    register: (principalId: string, options: Partial<{ rebindRevoked: boolean; tenantId: string }> = {}) =>
      change(admin, {
        action: 'register',
        operator,
        principalId,
        reason,
        rebindRevoked: false,
        tenantId,
        ...options,
      }),
    revoke: (principalId: string, options: Pick<MachineCommand, 'tenantId'> = {}) =>
      change(admin, { action: 'revoke', operator, principalId, reason, tenantId, ...options }),
  });

  return {
    admin,
    admitted,
    audited,
    foreignTenantId,
    ingest: machine(changeCoreMediaIngestEnrollment),
    ownMetadata: machine(changeCoreMediaOwnUploadMetadataEnrollment),
    preview,
    principal,
    publicationIntegration,
    register,
    relays: {
      handoff: machine(changeCommunicationsHandoffRelayEnrollment),
      invitation: machine(changeInvitationRelayEnrollment),
      portalAuth: machine(changePortalAuthRelayEnrollment),
    },
    revoke,
    rows,
    tenantId,
  };
});

it.layer(NodeCrypto.layer, { excludeTestServices: true })('storefront client enrollment', (suite) => {
  suite.effect('registers, repeats without a write, revokes, and binds again only when told to', () =>
    Effect.gen(function* storefrontClientLifecycle() {
      const world = yield* fixture;
      const client = yield* world.principal();

      expect(yield* world.register(client)).toEqual({
        activeWorkloads: [CLIENT, LOOKUP],
        changedWorkloads: [CLIENT, LOOKUP],
      });
      expect(yield* world.admitted(client)).toEqual([CLIENT, LOOKUP]);
      expect(yield* world.register(client)).toEqual({ activeWorkloads: [CLIENT, LOOKUP], changedWorkloads: [] });
      // Customer sessions are added later to the same client.
      expect(yield* world.register(client, { identityProvider: true })).toEqual({
        activeWorkloads: [CLIENT, LOOKUP, IDENTITY],
        changedWorkloads: [IDENTITY],
      });
      expect(yield* world.admitted(client)).toEqual([CLIENT, LOOKUP, IDENTITY]);
      const first = yield* world.rows(client);
      expect(first).toHaveLength(3);

      expect(yield* world.revoke(client)).toEqual({
        activeWorkloads: [],
        changedWorkloads: [CLIENT, LOOKUP, IDENTITY],
      });
      expect(yield* world.admitted(client)).toEqual([]);
      expect(yield* world.revoke(client)).toEqual({ activeWorkloads: [], changedWorkloads: [] });

      expect(yield* refusalCodes(world.register(client))).toEqual(['revoked_binding_not_confirmed']);
      expect(yield* world.admitted(client)).toEqual([]);
      expect(yield* world.register(client, { rebindRevoked: true })).toEqual({
        activeWorkloads: [CLIENT, LOOKUP],
        changedWorkloads: [CLIENT, LOOKUP],
      });
      // The revoked rows stay as history and the new binding is a new incarnation.
      const after = yield* world.rows(client);
      expect(after.map(({ status }) => status).toSorted((left, right) => left.localeCompare(right))).toEqual([
        'active',
        'active',
        'revoked',
        'revoked',
        'revoked',
      ]);
      expect(new Set(after.map(({ incarnation }) => incarnation)).size).toBe(5);

      // One audit event per run that changed something, none for a repeated or refused run.
      const events = yield* world.audited(client);
      expect(events.map(({ eventType }) => eventType)).toEqual(
        ['registered', 'registered', 'revoked', 'registered'].map(
          (verb) => `core.identity.storefront-client-workloads.${verb}`,
        ),
      );
      for (const { evidence } of events) {
        expect(evidence).toMatchObject({ operator, reason });
        expect(evidence).toHaveProperty('databaseSessionUser');
      }
    }),
  );

  suite.effect('writes nothing for a Principal that may not become a client', () =>
    Effect.gen(function* storefrontClientRefusals() {
      const world = yield* fixture;
      const human = yield* world.principal('human');
      const other = yield* world.principal();
      yield* world.admin.insert(accessWorkloadBindings).values({
        bindingId: yield* nextUuid,
        incarnation: yield* nextUuid,
        principalId: other,
        status: 'active',
        tenantId: world.tenantId,
        workloadKey: 'party.registry.source-read',
      });
      const keyed = yield* world.principal();
      const authBindingId = yield* nextUuid;
      yield* world.admin.insert(principalAuthBindings).values({
        authenticationNamespaceId: 'test.staff.better-auth.v1',
        principalAuthBindingId: authBindingId,
        principalId: keyed,
        provider: 'better_auth',
        providerSubjectId: `storefront-client-enrollment-${authBindingId}`,
        status: 'active',
        subjectType: 'api_key',
        tenantId: world.tenantId,
      });
      const client = yield* world.principal();
      const absent = yield* nextUuid;

      expect(yield* refusalCodes(world.register(human))).toEqual(['principal_not_service']);
      expect(yield* refusalCodes(world.register(other))).toEqual(['conflicting_workload']);
      expect(yield* refusalCodes(world.register(keyed))).toEqual(['principal_has_api_key']);
      expect(yield* refusalCodes(world.register(absent))).toEqual(['principal_unknown']);
      // The Principal of one Tenant is unknown to another.
      expect(yield* refusalCodes(world.register(client, { tenantId: world.foreignTenantId }))).toEqual([
        'principal_unknown',
      ]);
      expect(yield* refusalCodes(world.revoke(client))).toEqual(['not_a_storefront_client']);
      yield* world.admin.update(tenants).set({ status: 'suspended' }).where(eq(tenants.tenantId, world.tenantId));
      expect(yield* refusalCodes(world.register(client))).toEqual(['tenant_not_active']);

      for (const principalId of [human, keyed, client]) {
        expect(yield* world.rows(principalId)).toEqual([]);
        expect(yield* world.audited(principalId)).toEqual([]);
      }
      expect(yield* world.rows(other)).toHaveLength(1);
    }),
  );

  suite.effect('binds a revoked client again only after its key is revoked', () =>
    Effect.gen(function* rebindingWithAKey() {
      const world = yield* fixture;
      const client = yield* world.principal();
      yield* world.register(client);
      const authBindingId = yield* nextUuid;
      yield* world.admin.insert(principalAuthBindings).values({
        authenticationNamespaceId: 'test.staff.better-auth.v1',
        principalAuthBindingId: authBindingId,
        principalId: client,
        provider: 'better_auth',
        providerSubjectId: `storefront-client-enrollment-${authBindingId}`,
        status: 'active',
        subjectType: 'api_key',
        tenantId: world.tenantId,
      });
      yield* world.revoke(client);

      expect(yield* refusalCodes(world.register(client, { rebindRevoked: true }))).toEqual(['principal_has_api_key']);
      expect(yield* world.admitted(client)).toEqual([]);

      yield* world.admin
        .update(principalAuthBindings)
        .set({ revokedAt: sql`now()`, status: 'revoked' })
        .where(eq(principalAuthBindings.principalAuthBindingId, authBindingId));
      expect(yield* world.register(client, { rebindRevoked: true })).toEqual({
        activeWorkloads: [CLIENT, LOOKUP],
        changedWorkloads: [CLIENT, LOOKUP],
      });
    }),
  );

  suite.effect('previews a registration without writing anything, and refuses what a run would refuse', () =>
    Effect.gen(function* previewsRegistration() {
      const world = yield* fixture;
      const client = yield* world.principal();
      const human = yield* world.principal('human');
      expect(yield* world.preview(client)).toEqual([CLIENT, LOOKUP]);
      expect(yield* world.rows(client)).toEqual([]);
      expect(yield* world.audited(client)).toEqual([]);
      expect(yield* refusalCodes(world.preview(human))).toEqual(['principal_not_service']);
      yield* world.register(client);
      expect(yield* world.preview(client)).toEqual([]);
    }),
  );

  suite.effect('binds and ends the publication integration of a Tenant, audited', () =>
    Effect.gen(function* publicationIntegrationLifecycle() {
      const world = yield* fixture;
      const integration = yield* world.principal('integration');
      // The integration reads the owners and asks Privacy which Retention Rule covers a record (#1722, #1734).
      const workloads = [
        'commerce.channel-publication.owner-reads',
        'privacy.core.retention-classification-check',
        'commerce.storefront-registry.address-reader',
      ];
      const register = { action: 'register' as const, rebindRevoked: false };
      expect(yield* world.publicationIntegration(integration, register)).toEqual({
        activeWorkloads: workloads.toSorted(),
        changedWorkloads: workloads,
      });
      expect(yield* world.admitted(integration)).toEqual(workloads.toSorted());
      expect(yield* world.publicationIntegration(integration, { action: 'revoke' })).toEqual({
        activeWorkloads: [],
        changedWorkloads: workloads.toSorted(),
      });
      expect(yield* world.admitted(integration)).toEqual([]);
      expect(yield* refusalCodes(world.publicationIntegration(integration, register))).toEqual([
        'revoked_binding_not_confirmed',
      ]);
      const service = yield* world.principal();
      expect(yield* refusalCodes(world.publicationIntegration(service, register))).toEqual([
        'principal_not_integration',
      ]);
      expect((yield* world.audited(integration)).map(({ eventType }) => eventType)).toEqual([
        'core.identity.channel-publication-integration-workloads.registered',
        'core.identity.channel-publication-integration-workloads.revoked',
      ]);
    }),
  );

  suite.effect('grants and ends each Core Media workload of a machine on its own, audited', () =>
    Effect.gen(function* coreMediaLifecycle() {
      const world = yield* fixture;
      for (const kind of ['integration', 'service'] as const) {
        const machine = yield* world.principal(kind);

        expect(yield* world.ingest.register(machine)).toEqual({
          activeWorkloads: [INGEST],
          changedWorkloads: [INGEST],
        });
        expect(yield* world.admitted(machine)).toEqual([INGEST]);
        expect(yield* world.ownMetadata.register(machine)).toEqual({
          activeWorkloads: [INGEST, OWN_METADATA],
          changedWorkloads: [OWN_METADATA],
        });
        expect((yield* world.ingest.register(machine)).changedWorkloads).toEqual([]);
        expect(yield* world.admitted(machine)).toEqual([INGEST, OWN_METADATA]);

        expect(yield* world.ingest.revoke(machine)).toEqual({
          activeWorkloads: [OWN_METADATA],
          changedWorkloads: [INGEST],
        });
        expect(yield* world.admitted(machine)).toEqual([OWN_METADATA]);
        expect((yield* world.ingest.revoke(machine)).changedWorkloads).toEqual([]);
        expect(yield* refusalCodes(world.ingest.register(machine))).toEqual(['revoked_binding_not_confirmed']);
        expect(yield* world.ingest.register(machine, { rebindRevoked: true })).toEqual({
          activeWorkloads: [INGEST, OWN_METADATA],
          changedWorkloads: [INGEST],
        });
        expect(yield* world.ownMetadata.revoke(machine)).toEqual({
          activeWorkloads: [INGEST],
          changedWorkloads: [OWN_METADATA],
        });
        expect(yield* world.admitted(machine)).toEqual([INGEST]);

        const events = yield* world.audited(machine);
        expect(events.map(({ eventType }) => eventType)).toEqual(
          ['registered', 'registered', 'revoked', 'registered', 'revoked'].map(
            (verb) => `core.identity.core-media-integration-workloads.${verb}`,
          ),
        );
        for (const { evidence } of events) {
          expect(evidence).toMatchObject({ operator, reason });
          expect(evidence).toHaveProperty('databaseSessionUser');
        }
      }
    }),
  );

  suite.effect('binds both Core Media workloads when they are granted at the same time', () =>
    Effect.gen(function* concurrentCoreMedia() {
      const world = yield* fixture;
      const machine = yield* world.principal('integration');

      yield* Effect.all([world.ingest.register(machine), world.ownMetadata.register(machine)], {
        concurrency: 'unbounded',
      });

      expect(yield* world.admitted(machine)).toEqual([INGEST, OWN_METADATA]);
    }),
  );

  suite.effect('grants no Core Media workload to a Principal that may not hold one', () =>
    Effect.gen(function* coreMediaRefusals() {
      const world = yield* fixture;
      const human = yield* world.principal('human');
      const agent = yield* world.principal('agent');
      const system = yield* world.principal('system');
      const disabled = yield* world.principal('integration');
      yield* world.admin.update(principals).set({ status: 'disabled' }).where(eq(principals.principalId, disabled));
      const other = yield* world.principal('integration');
      yield* world.admin.insert(accessWorkloadBindings).values({
        bindingId: yield* nextUuid,
        incarnation: yield* nextUuid,
        principalId: other,
        status: 'active',
        tenantId: world.tenantId,
        workloadKey: 'payment.source-ingress',
      });
      const client = yield* world.principal();
      yield* world.register(client);
      const formerClient = yield* world.principal();
      yield* world.register(formerClient);
      yield* world.revoke(formerClient);
      const machine = yield* world.principal('integration');
      const absent = yield* nextUuid;
      // Both Storefront Clients have a history of their own; a refusal must add nothing to it.
      const stateOf = (principalId: string) => Effect.all([world.rows(principalId), world.audited(principalId)]);
      const clientsBefore = yield* Effect.all([stateOf(client), stateOf(formerClient)]);

      for (const change of [world.ingest, world.ownMetadata]) {
        for (const person of [human, agent, system]) {
          expect(yield* refusalCodes(change.register(person))).toEqual(['principal_not_integration_or_service']);
        }
        expect(yield* refusalCodes(change.register(disabled))).toEqual(['principal_not_active']);
        expect(yield* refusalCodes(change.register(other))).toEqual(['conflicting_workload']);
        expect(yield* refusalCodes(change.register(client))).toEqual([
          'principal_is_storefront_client',
          'conflicting_workload',
        ]);
        expect(yield* refusalCodes(change.register(formerClient))).toEqual(['principal_is_storefront_client']);
        expect(yield* refusalCodes(change.register(absent))).toEqual(['principal_unknown']);
        // The Principal of one Tenant is unknown to another, to grant and to end.
        expect(yield* refusalCodes(change.register(machine, { tenantId: world.foreignTenantId }))).toEqual([
          'principal_unknown',
        ]);
        expect(yield* refusalCodes(change.revoke(machine))).toEqual(['not_a_core_media_integration']);
      }
      yield* world.ingest.register(machine);
      expect(yield* refusalCodes(world.ingest.revoke(machine, { tenantId: world.foreignTenantId }))).toEqual([
        'principal_unknown',
      ]);
      expect(yield* world.admitted(machine)).toEqual([INGEST]);
      yield* world.admin.update(tenants).set({ status: 'suspended' }).where(eq(tenants.tenantId, world.tenantId));
      expect(yield* refusalCodes(world.ownMetadata.register(machine))).toEqual(['tenant_not_active']);

      expect(yield* Effect.all([stateOf(client), stateOf(formerClient)])).toEqual(clientsBefore);
      for (const principalId of [human, agent, system, disabled]) {
        expect(yield* world.rows(principalId)).toEqual([]);
        expect(yield* world.audited(principalId)).toEqual([]);
      }
      expect(yield* world.rows(other)).toHaveLength(1);
      expect(yield* world.rows(machine)).toHaveLength(1);
      expect(yield* world.audited(machine)).toHaveLength(1);
    }),
  );

  suite.effect('binds, repeats, ends and binds again each Communications relay as one exact set, audited', () =>
    Effect.gen(function* relayLifecycle() {
      const world = yield* fixture;
      for (const [relay, { workloadKeys }, subject] of [
        [world.relays.handoff, communicationsHandoffRelayDecisions, 'communications-handoff-relay'],
        [world.relays.portalAuth, portalAuthRelayDecisions, 'portal-auth-communication-relay'],
        [world.relays.invitation, invitationRelayDecisions, 'invitation-communication-relay'],
      ] as const) {
        const principalId = yield* world.principal('integration');
        const keys = workloadKeys.toSorted((left, right) => left.localeCompare(right));

        expect((yield* relay.register(principalId)).changedWorkloads).toEqual(workloadKeys);
        expect(yield* world.admitted(principalId)).toEqual(keys);
        const first = yield* world.rows(principalId);
        // a repeated run finds the relay as asked: no write and no audit event
        expect((yield* relay.register(principalId)).changedWorkloads).toEqual([]);
        expect(yield* world.rows(principalId)).toEqual(first);
        expect(yield* world.audited(principalId)).toHaveLength(1);

        const ended = yield* relay.revoke(principalId);
        expect(ended.activeWorkloads).toEqual([]);
        expect(ended.changedWorkloads.toSorted((left, right) => left.localeCompare(right))).toEqual(keys);
        expect(yield* world.admitted(principalId)).toEqual([]);
        const revoked = yield* world.rows(principalId);
        expect((yield* relay.revoke(principalId)).changedWorkloads).toEqual([]);
        expect(yield* world.rows(principalId)).toEqual(revoked);
        expect(yield* refusalCodes(relay.register(principalId))).toEqual(['revoked_binding_not_confirmed']);
        expect((yield* relay.register(principalId, { rebindRevoked: true })).changedWorkloads).toEqual(workloadKeys);
        expect(yield* world.admitted(principalId)).toEqual(keys);

        const events = yield* world.audited(principalId);
        expect(events.map(({ eventType }) => eventType)).toEqual(
          ['registered', 'revoked', 'registered'].map((verb) => `core.identity.${subject}-workloads.${verb}`),
        );
        const after = yield* world.rows(principalId);
        expect(after.filter(({ status }) => status === 'revoked')).toEqual(revoked);
        expect(new Set(after.map(({ incarnation }) => incarnation)).size).toBe(2 * keys.length);
        const rebound = after.filter(({ status }) => status === 'active');
        for (const [index, { evidence }] of events.entries()) {
          const expected = (index === 2 ? rebound : first).map(({ bindingId, workloadKey }) => ({
            bindingId,
            workloadKey,
          }));
          expect(evidence).toMatchObject({ bindings: expect.arrayContaining(expected), operator, reason });
          expect(evidence).toHaveProperty('databaseSessionUser');
          expect(evidence).toHaveProperty('bindings.length', workloadKeys.length);
        }
      }
    }),
  );

  suite.effect('serializes competing relays and rolls a binding change back with a failed audit', () =>
    Effect.gen(function* relayTransactions() {
      const world = yield* fixture;
      const principalId = yield* world.principal('integration');
      const attempts = yield* Effect.all(
        [
          Effect.option(world.relays.invitation.register(principalId)),
          Effect.option(world.relays.portalAuth.register(principalId)),
        ],
        { concurrency: 2 },
      );
      expect(attempts.filter(Option.isSome)).toHaveLength(1);
      const relay = Option.isSome(attempts[0]) ? world.relays.invitation : world.relays.portalAuth;
      expect((yield* relay.register(principalId)).changedWorkloads).toEqual([]);
      const before = yield* world.rows(principalId);
      const events = yield* world.audited(principalId);
      expect(events).toHaveLength(1);
      // PostgreSQL jsonb refuses a zero byte in the audit reason, after the update.
      const revoke = Option.isSome(attempts[0]) ? changeInvitationRelayEnrollment : changePortalAuthRelayEnrollment;
      expect(
        yield* refusalCodes(
          revoke(world.admin, {
            action: 'revoke',
            operator,
            principalId,
            reason: 'invalid\u0000audit',
            tenantId: world.tenantId,
          }),
        ),
      ).toEqual([]);
      expect(yield* world.rows(principalId)).toEqual(before);
      expect(yield* world.audited(principalId)).toEqual(events);
    }),
  );

  suite.effect('rolls back the entire revoke if another writer has ended one of the selected bindings', () =>
    Effect.gen(function* staleSelection() {
      const world = yield* fixture;
      const principalId = yield* world.principal('integration');
      const target = { principalId, tenantId: world.tenantId };
      yield* world.relays.portalAuth.register(principalId);
      const selected = yield* world.rows(principalId);
      // Reproduce an independent write between the operator's read and UPDATE without scheduling a race.
      yield* world.admin
        .update(accessWorkloadBindings)
        .set({ revokedAt: sql`now()`, status: 'revoked' })
        .where(
          and(
            eq(accessWorkloadBindings.principalId, principalId),
            eq(accessWorkloadBindings.workloadKey, 'communications.core.request-source'),
          ),
        );
      const before = yield* world.rows(principalId);
      expect(before.filter(({ status }) => status === 'revoked')).toHaveLength(1);
      const result = yield* world.admin
        .transaction((transaction) => revokeOperatorWorkloads(transaction, target, selected))
        .pipe(Effect.match({ onFailure: (error) => error._tag, onSuccess: () => 'committed' }));
      expect(result).toBe('EnrollmentBindingsChanged');
      expect(yield* world.rows(principalId)).toEqual(before);
    }),
  );

  suite.effect('preserves every binding and audit event on a stale or ambiguous relay revoke', () =>
    Effect.gen(function* mixedRelayHistory() {
      const world = yield* fixture;
      for (const status of ['revoked', 'active'] as const) {
        const principalId = yield* world.principal('integration');
        yield* world.relays.invitation.register(principalId);
        // Pre-existing primary from a different writer, beside the live invitation relay.
        yield* world.admin.insert(accessWorkloadBindings).values({
          bindingId: yield* nextUuid,
          incarnation: yield* nextUuid,
          principalId,
          revokedAt: status === 'revoked' ? sql`now()` : null,
          status,
          tenantId: world.tenantId,
          workloadKey: 'commerce.customer-context.portal-auth-communication-relay',
        });
        const before = yield* world.rows(principalId);
        const events = yield* world.audited(principalId);
        expect(yield* refusalCodes(world.relays.portalAuth.revoke(principalId))).toContain(
          'principal_is_another_relay',
        );
        expect(yield* world.rows(principalId)).toEqual(before);
        expect(yield* world.audited(principalId)).toEqual(events);
      }
    }),
  );

  suite.effect('changes no Communications relay for a wrong Principal, Tenant or profile', () =>
    Effect.gen(function* relayRefusals() {
      const world = yield* fixture;
      const human = yield* world.principal('human');
      const service = yield* world.principal();
      const receipt = yield* world.principal('system');
      const portalAuth = yield* world.principal('integration');
      const fresh = yield* world.principal('integration');
      yield* world.admin.insert(accessWorkloadBindings).values({
        bindingId: yield* nextUuid,
        incarnation: yield* nextUuid,
        principalId: receipt,
        status: 'active',
        tenantId: world.tenantId,
        workloadKey: 'communications.core.messaging-adapter',
      });
      yield* world.relays.portalAuth.register(portalAuth);
      const stateOf = (principalId: string) => Effect.all([world.rows(principalId), world.audited(principalId)]);
      const everyone = [human, service, receipt, portalAuth, fresh];
      const before = yield* Effect.forEach(everyone, (principalId) => stateOf(principalId), { concurrency: 1 });

      for (const relay of Object.values(world.relays)) {
        for (const principalId of [human, service, receipt]) {
          expect(yield* refusalCodes(relay.register(principalId))).toContain('principal_not_integration');
          expect(yield* refusalCodes(relay.revoke(principalId))).toEqual(['principal_not_integration']);
        }
        const foreign = { tenantId: world.foreignTenantId };
        expect(yield* refusalCodes(relay.register(fresh, foreign))).toEqual(['principal_unknown']);
        expect(yield* refusalCodes(relay.revoke(portalAuth, foreign))).toEqual(['principal_unknown']);
        expect(yield* refusalCodes(relay.revoke(fresh))).toEqual(['not_a_communications_relay']);
      }
      // the sets share keys, so a wrong profile must not touch another relay
      for (const relay of [world.relays.handoff, world.relays.invitation]) {
        expect(yield* refusalCodes(relay.register(portalAuth))).toContain('principal_is_another_relay');
        expect(yield* refusalCodes(relay.revoke(portalAuth))).toEqual(['not_a_communications_relay']);
      }

      expect(yield* Effect.forEach(everyone, (principalId) => stateOf(principalId), { concurrency: 1 })).toEqual(
        before,
      );
      expect(yield* world.admitted(portalAuth)).toHaveLength(portalAuthRelayDecisions.workloadKeys.length);
    }),
  );

  suite.effect('binds once when two operators register the same client at the same time', () =>
    Effect.gen(function* concurrentRegistration() {
      const world = yield* fixture;
      const client = yield* world.principal();

      const receipts = yield* Effect.all([world.register(client), world.register(client)], {
        concurrency: 'unbounded',
      });

      expect(
        receipts.map(({ changedWorkloads }) => changedWorkloads.length).toSorted((left, right) => left - right),
      ).toEqual([0, 2]);
      expect(yield* world.rows(client)).toHaveLength(2);
      expect(yield* world.audited(client)).toHaveLength(1);
    }),
  );
});
