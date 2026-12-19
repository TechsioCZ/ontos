import { createEffectBffTestHandler } from '@modern-js/bff-effect/effect-edge';
import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { TrustedPrincipalContextSchema } from '@app/core-runtime/actions/principal-context';
import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import {
  ActiveApplicationCompositionSnapshotSchema,
  DatabaseConfig,
  GatewayScopeGrantRegistrarLive,
  ONTOS_SHELL_CONTRIBUTION_ABI,
  applicationCompositionContentRevision,
  makeActiveApplicationCompositionService,
  validateActiveApplicationCompositionSnapshot,
} from '@app/core-runtime';
import { CoreDatabase, CoreDatabaseLive, CoreDatabasePool, DATABASE_POOLS } from '@app/core-runtime/db/client';
import { provisionFixtureStaffSearch } from '@app/core-runtime/testing/actions';
import { Context, Effect, FileSystem, Layer, Option, Order, Redacted, Schema, flow } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SecureRandom } from 'effect/crypto';
import { expect, it, rstest } from 'effect-rstest';
import { exportJWK, generateKeyPair } from 'jose';

import {
  lockApplicationCompositionPublication,
  publishApplicationCompositionAuthority,
} from '../../packages/core-runtime/src/modules/application-composition-authority.ts';
import { GatewayIssuer, GatewayIssuerLive } from '../../apps/shell-super-app/api/auth/gateway-issuer.ts';
import { AuthenticationService } from '../../apps/shell-super-app/api/auth/service.ts';
import type { AuthenticationServiceContract } from '../../apps/shell-super-app/api/auth/service.ts';
import { makeShellAuthenticationApiRuntime } from '../../apps/shell-super-app/api/index.ts';
import { ultramodernDeliveryUnit as shellRelease } from '../../apps/shell-super-app/shared/ultramodern-build.ts';
import {
  makeInstalledModuleCatalogLoader,
  ShellInstalledModuleCatalog,
} from '../../apps/shell-super-app/api/modules/installed-module-catalog.ts';
import {
  ListAccessApprovalsResponseSchema,
  AccessApprovalSchema,
  AccessProposalIdSchema,
} from '../../apps/shell-super-app/shared/access-admin-api.ts';
import {
  templateDatabaseLayer,
  withAccessAdminCase,
} from '../../apps/shell-super-app/tests/support/access-admin-real-gate-fixture.ts';
import type {
  AccessAdminCase,
  Persona,
} from '../../apps/shell-super-app/tests/support/access-admin-real-gate-fixture.ts';
import { makeCompositionSnapshot } from '../../apps/shell-super-app/tests/fixtures/application-composition.ts';
import { startNativeHttpServer } from '../../apps/shell-super-app/tests/support/native-http-server.ts';
import { ultramodernDeliveryUnit as catalogRelease } from '../../verticals/catalog/shared/ultramodern-build.ts';
import {
  grantSharedRuntimeRole,
  grantTrustAuthority,
  legacySharedEntries,
} from '../postgres/runtime-role-bootstrap.mts';

/*
 * One exact approval, executed once, through the shipped compositions (#1778).
 *
 * What is real here:
 *
 * - the Shell API runtime `api/index.ts` builds for production, with its approval inbox, its execution
 *   relay, its module release transport and its gateway issuer;
 * - the catalog's production API composition (the default export of `verticals/catalog/api/index.ts`)
 *   on its own HTTP server: gateway verification and redemption, the Action runtime with the mandate
 *   dispatch it binds, the real access gate over SpiceDB and `createBrand`;
 * - PostgreSQL with the committed Core and catalog migrations and the production grants of the shared
 *   runtime role.
 *
 * What the suite supplies itself: the signed-in person (a request header names a seeded principal), the
 * release composition document that places the catalog on the local server and its published authority, a
 * gateway key pair, and a fault switch in front of the catalog that loses a reply or refuses before the
 * owner is reached. Direct catalog calls carry tenant-context assertions from the Shell's issuer, not a
 * browser session's. One mandate is expired by the administrative identity rather than by waiting.
 */

// Loaded natively, as the build runs it: it must see the same Core instance as the owner modules it reads.
const { deriveOntosModuleDeploymentContract } = await import(
  /* webpackIgnore: true */
  '../generate-ontos-module-contract.mts'
);

class ShellExecutionFixtureFailure extends Schema.TaggedError<ShellExecutionFixtureFailure>()(
  'ShellExecutionFixtureFailure',
  { reason: Schema.String },
) {}

const PERSONA_HEADER = 'x-p14-persona';
const CATALOG_MODULE = 'commerce.catalog';
const BRAND_CAPABILITY = 'commerce.catalog.brand.create';
const CREATE_BRAND = '/catalog/actions/create-brand';
const PERSONAS_ASKED: readonly Persona[] = ['owner', 'companyAdmin', 'member', 'foreignOwner'];

/** What the server in front of the catalog does with the next approved-command request. */
const LOSE_REPLY = 'lose-reply';
const OWNER_DOWN = 'owner-down';
const FaultSchema = Schema.Literals([LOSE_REPLY, 'none', OWNER_DOWN]);

/** The switch in front of the catalog: plain state, because the native server's handler runs outside any fiber. */
interface OwnerFront {
  approvedRequests: number;
  catalog?: Awaited<ReturnType<typeof createEffectBffTestHandler>>;
  fault: typeof FaultSchema.Type;
}

const unsupported = (operation: string) =>
  Effect.fail(new ShellExecutionFixtureFailure({ reason: `${operation} is not part of this suite` })).pipe(
    Effect.orDie,
  );

/** Signs in whichever seeded persona the request header names; every other session method is unused. */
const personaAuthentication = (people: ReadonlyMap<string, TrustedPrincipalContext>) => {
  const service: AuthenticationServiceContract = {
    availableTenants: () => unsupported('availableTenants'),
    createFixtureUser: () => unsupported('createFixtureUser'),
    currentSession: () => unsupported('currentSession'),
    readShellSession: () => unsupported('readShellSession'),
    resolveShellContext: () => unsupported('resolveShellContext'),
    resolveTenantContext: (headers) =>
      Effect.succeed(
        Option.match(Option.fromNullishOr(people.get(headers.get(PERSONA_HEADER) ?? '')), {
          onNone: () => ({ setCookieHeaders: [], state: 'anonymous' as const }),
          onSome: (principal) => ({
            identity: {
              displayName: 'P14 person',
              email: 'p14@example.test',
              principalId: principal.principalId,
              tenantId: principal.tenantId,
            },
            principal,
            setCookieHeaders: [],
            state: 'authenticated' as const,
          }),
        }),
      ),
    signIn: () => unsupported('signIn'),
    signOut: () => unsupported('signOut'),
    switchLegalEntity: () => unsupported('switchLegalEntity'),
    switchTenant: () => unsupported('switchTenant'),
  };
  return Layer.succeed(AuthenticationService, service);
};

const catalogMigrationsDirectory = new URL('../../verticals/catalog/drizzle/', import.meta.url);

/** The committed catalog schema in the case database, then the production grants of the runtime roles. */
const provisionCatalog = Effect.fn('ShellExecution.provisionCatalog')(function* provision(accessCase: AccessAdminCase) {
  const fileSystem = yield* FileSystem.FileSystem;
  const directories = (yield* fileSystem.readDirectory(catalogMigrationsDirectory.pathname)).toSorted(Order.String);
  for (const directory of directories) {
    const path = `${catalogMigrationsDirectory.pathname}${directory}/migration.sql`;
    if (yield* fileSystem.exists(path)) {
      // One transaction per migration file, as the migrator applies it: a statement such as LOCK TABLE needs one.
      const statements = (yield* fileSystem.readFileString(path))
        .split('--> statement-breakpoint')
        .filter((statement) => statement.trim().length > 0);
      yield* Effect.forEach(statements, (statement) => accessCase.admin.unsafe(statement), { discard: true }).pipe(
        accessCase.admin.withTransaction,
      );
    }
  }
  for (const entry of legacySharedEntries) {
    yield* grantSharedRuntimeRole(accessCase.admin, entry);
  }
  yield* grantTrustAuthority(accessCase.admin);
});

/** Sets process configuration for the case and restores it afterwards. */
const withEnvironment = (values: Readonly<Record<string, string>>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      for (const [key, value] of Object.entries(values)) {
        rstest.stubEnv(key, value);
      }
    }),
    () => Effect.sync(() => rstest.unstubAllEnvs()),
  );

/**
 * The catalog's production API module, loaded afresh under the case's configuration: its database layer
 * reads the environment when its module is first evaluated.
 */
const loadCatalogRuntime = Effect.promise(async () => {
  rstest.resetModules();
  const module = await import('../../verticals/catalog/api/index.ts');
  return module.default;
});

const encodeJson = flow(Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown)), Effect.orDie);
const decodeBody = <Value, Encoded>(schema: Schema.Codec<Value, Encoded>, text: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text).pipe(Effect.orDie);

interface Reply {
  readonly status: number;
  readonly text: string;
}

const send = (handle: (request: Request) => PromiseLike<Response>, request: Request) =>
  Effect.promise(async (): Promise<Reply> => {
    const response = await handle(request);
    return { status: response.status, text: await response.text() };
  });

/** The two running releases of one case, and the switch in front of the catalog. */
const startWorld = Effect.fn('ShellExecution.startWorld')(function* world(accessCase: AccessAdminCase) {
  const crypto = yield* SecureRandom.SecureRandom;
  yield* provisionCatalog(accessCase);

  const front: OwnerFront = { approvedRequests: 0, fault: 'none' };
  const catalogServer = yield* startNativeHttpServer(async (request) => {
    const approved = new URL(request.url).pathname.endsWith('/execute-approved');
    const current = approved ? front.fault : 'none';
    if (approved) {
      front.approvedRequests += 1;
      front.fault = 'none';
    }
    if (current === OWNER_DOWN || front.catalog === undefined) {
      return new Response('', { status: 503 });
    }
    const response = await front.catalog.handler(request);
    if (current === LOSE_REPLY) {
      // The owner has answered, and so committed; the Shell never learns what it said.
      await response.arrayBuffer();
      return new Response('', { status: 502 });
    }
    return response;
  });

  // The contract the catalog build publishes, derived from its manifest and registration.
  const contract = yield* deriveOntosModuleDeploymentContract({ vertical: 'catalog' });
  const shellDeployment = { appId: 'shell-super-app' as const, buildMarker: shellRelease.buildMarker };
  const base = yield* makeCompositionSnapshot(
    [{ ...contract, deployment: { appId: 'catalog', buildMarker: catalogRelease.buildMarker } }],
    600_000,
    {
      // This Shell release offers the Core capabilities the catalog contract requires.
      document: yield* encodeJson({
        contributionAbi: ONTOS_SHELL_CONTRIBUTION_ABI,
        coreCapabilities: contract.manifest.requirements?.coreCapabilities ?? [],
        deployment: shellDeployment,
        schemaVersion: '2',
      }),
      receiverDeployment: shellDeployment,
    },
  );
  const composition = {
    ...base.composition,
    modules: base.composition.modules.map((module) => ({
      ...module,
      backend: { baseUrl: `${catalogServer.origin}/`, transport: 'node-http' as const },
    })),
  };
  const snapshot = yield* validateActiveApplicationCompositionSnapshot({
    ...base,
    composition: { ...composition, revision: yield* applicationCompositionContentRevision(composition) },
  });
  // Owner writes are admitted only under the composition authority the database holds.
  const adminDatabase = yield* Layer.build(
    CoreDatabaseLive.pipe(
      Layer.provide(Layer.succeed(DatabaseConfig, accessCase.databases.admin)),
      Layer.provide(Layer.succeed(CoreDatabasePool, DATABASE_POOLS.operator)),
    ),
  );
  yield* Context.get(adminDatabase, CoreDatabase).executor.transaction(
    Effect.fn('ShellExecution.publishComposition')(function* publish(transaction) {
      yield* lockApplicationCompositionPublication(transaction);
      return yield* publishApplicationCompositionAuthority(transaction, snapshot);
    }),
  );
  yield* provisionFixtureStaffSearch({
    adminConnectionString: Redacted.make(accessCase.databases.admin.connectionString),
    principalId: (yield* accessCase.scopeFor('owner')).principalId,
    snapshot,
    tenantId: accessCase.tenantId,
  });
  const snapshotDocument = yield* Schema.encodeEffect(
    Schema.fromJsonString(ActiveApplicationCompositionSnapshotSchema),
  )(snapshot);
  const compositionServer = yield* startNativeHttpServer(async () => new Response(snapshotDocument, { status: 200 }));

  const keys = yield* Effect.promise(async () => await generateKeyPair('Ed25519', { extractable: true }));
  const privateJwk = yield* Effect.promise(async () => await exportJWK(keys.privateKey));
  const publicJwk = yield* Effect.promise(async () => await exportJWK(keys.publicKey));
  const signing = { alg: 'EdDSA', kid: 'shell-execution', use: 'sig' };
  yield* withEnvironment({
    DATABASE_ADMIN_URL: accessCase.databases.admin.connectionString,
    DATABASE_URL: accessCase.databases.runtime.connectionString,
    ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL: `${compositionServer.origin}/active-composition`,
    ONTOS_GATEWAY_ISSUER: 'https://shell-execution.example',
    ONTOS_GATEWAY_PRIVATE_JWK: yield* encodeJson({ ...privateJwk, ...signing }),
    ONTOS_GATEWAY_PUBLIC_JWKS: yield* encodeJson({ keys: [{ ...publicJwk, ...signing }] }),
  });

  const catalogApiRuntime = yield* loadCatalogRuntime;
  const catalog = yield* Effect.acquireRelease(
    Effect.promise(
      async () => await createEffectBffTestHandler({ module: { default: catalogApiRuntime }, prefix: '/catalog-api' }),
    ),
    (handler) => Effect.promise(handler.dispose.bind(handler)),
  );
  front.catalog = catalog;

  const people = new Map<string, TrustedPrincipalContext>();
  for (const persona of PERSONAS_ASKED) {
    const scope = yield* accessCase.scopeFor(persona);
    people.set(persona, yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)(scope).pipe(Effect.orDie));
  }
  const installed = yield* makeInstalledModuleCatalogLoader(Effect.succeed(snapshot));
  const moduleCatalog = Layer.succeed(ShellInstalledModuleCatalog, { load: Effect.succeed(installed) });
  const issuerLive = GatewayIssuerLive.pipe(
    Layer.provide(moduleCatalog),
    Layer.provide(GatewayScopeGrantRegistrarLive.pipe(Layer.provide(Reactivity.layer))),
  );
  const issuer = Context.get(yield* Layer.build(issuerLive), GatewayIssuer);
  const shellRuntime = makeShellAuthenticationApiRuntime(
    personaAuthentication(people),
    issuerLive,
    undefined,
    Effect.succeed(installed),
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    makeActiveApplicationCompositionService(Effect.succeed(snapshot)),
    accessCase.databases,
  );
  const shell = yield* Effect.acquireRelease(
    Effect.sync(() => shellRuntime.createHandler()),
    (handler) => Effect.promise(async () => await handler.dispose()).pipe(Effect.orDie),
  );

  /** One browser POST to the Shell as this person. */
  const post = Effect.fn('ShellExecution.post')(function* postShell(
    persona: Persona,
    path: string,
    payload: Schema.Json,
  ) {
    return yield* send(
      shell.handler,
      new Request(`http://shell.test${path}`, {
        body: yield* encodeJson(payload),
        headers: {
          'content-type': 'application/json',
          'idempotency-key': yield* crypto.uuidV4(),
          [PERSONA_HEADER]: persona,
        },
        method: 'POST',
      }),
    );
  });

  /** A tenant-context assertion of this person for the catalog, from the Shell's own issuer. */
  const assertionOf = Effect.fn('ShellExecution.assertionOf')(function* assertion(persona: Persona) {
    const principal = people.get(persona);
    if (principal === undefined) {
      return yield* Effect.die(new Error(`No session for ${persona}`));
    }
    const issued = yield* issuer.issue({
      audience: 'catalog',
      compositionRevision: snapshot.composition.revision,
      principal,
    });
    return issued.token;
  });

  /** A direct call to the catalog's own operation under this person's assertion. */
  const callCatalog = Effect.fn('ShellExecution.callCatalog')(function* call(
    persona: Persona,
    path: string,
    payload: Schema.Json,
    intent?: 'propose',
  ) {
    const headers = new Headers({
      authorization: `Bearer ${yield* assertionOf(persona)}`,
      'content-type': 'application/json',
      'idempotency-key': yield* crypto.uuidV4(),
      'x-correlation-id': `shell-execution-${yield* crypto.uuidV4()}`,
    });
    if (intent !== undefined) {
      headers.set('x-action-intent', intent);
    }
    return yield* send(
      catalog.handler,
      new Request(`http://catalog.test/catalog-api${path}`, {
        body: yield* encodeJson(payload),
        headers,
        method: 'POST',
      }),
    );
  });

  return { callCatalog, front, post };
});

type World = Effect.Success<ReturnType<typeof startWorld>>;

const brandsOf = (accessCase: AccessAdminCase) =>
  accessCase.admin
    .unsafe<{ readonly brands: number }>(
      `select count(*)::int as brands from catalog.brands where tenant_id = '${accessCase.tenantId}'`,
    )
    .pipe(
      Effect.map((rows) => rows[0]?.brands ?? -1),
      Effect.orDie,
    );

const mandateOf = (accessCase: AccessAdminCase, proposalId: string) =>
  accessCase.admin
    .unsafe<{ readonly mandate_id: string }>(
      `select mandate_id from core.access_mandates where proposal_id = '${proposalId}'`,
    )
    .pipe(
      Effect.map((rows) => rows[0]?.mandate_id ?? ''),
      Effect.orDie,
    );

/** The member, who may only propose, asks the catalog to create one brand; the catalog parks it. */
const propose = Effect.fn('ShellExecution.propose')(function* proposeBrand(world: World, accessCase: AccessAdminCase) {
  const crypto = yield* SecureRandom.SecureRandom;
  const brandId = yield* crypto.uuidV4();
  const payload = {
    brandRef: {
      moduleId: CATALOG_MODULE,
      resourceId: brandId,
      resourceType: 'commerce.catalog.brand',
      tenantId: accessCase.tenantId,
    },
    evidenceRefs: ['evidence:shell-execution'],
    name: `Brand ${brandId.slice(0, 8)}`,
    reason: 'Proves one approved command executes once',
  };
  const reply = yield* world.callCatalog('member', CREATE_BRAND, payload, 'propose');
  expect({ status: reply.status, text: reply.status === 202 ? '' : reply.text }).toEqual({ status: 202, text: '' });
  const accepted = yield* decodeBody(Schema.Struct({ proposalId: AccessProposalIdSchema }), reply.text);
  return { brandId, proposalId: accepted.proposalId };
});

const inboxItem = Effect.fn('ShellExecution.inboxItem')(function* item(
  world: World,
  persona: Persona,
  proposalId: string,
) {
  const reply = yield* world.post(persona, '/shell/access/approvals/list', { limit: 50 });
  expect({ status: reply.status, text: reply.status === 200 ? '' : reply.text }).toEqual({ status: 200, text: '' });
  const page = yield* decodeBody(ListAccessApprovalsResponseSchema, reply.text);
  return page.items.find((candidate) => candidate.proposalId === proposalId);
});

const approve = Effect.fn('ShellExecution.approve')(function* approveProposal(world: World, proposalId: string) {
  const pending = yield* inboxItem(world, 'owner', proposalId);
  const decision = { decision: 'approve', expectedStatus: 'pending', proposalId };
  const reply = yield* world.post(
    'owner',
    '/shell/access/approvals/decide',
    pending === undefined ? decision : { ...decision, revision: pending.revision },
  );
  expect({ status: reply.status, text: reply.status === 200 ? '' : reply.text }).toEqual({ status: 200, text: '' });
  return yield* decodeBody(AccessApprovalSchema, reply.text);
});

const execute = (world: World, persona: Persona, proposalId: string) =>
  world.post(persona, '/shell/access/approvals/execute', { expectedStatus: 'approved', proposalId });

/**
 * The tenant owner approves: only they may decide tenant-context work, and their full access holds the Action. The
 * company administrator is given the same cells, so a refusal of theirs is about the person and nothing else.
 */
const proposerAndApprover = Effect.fn('ShellExecution.roles')(function* roles(accessCase: AccessAdminCase) {
  yield* accessCase.assignRole({ capabilityKeys: [BRAND_CAPABILITY], modes: ['propose'], persona: 'member' });
  yield* accessCase.assignRole({
    capabilityKeys: [BRAND_CAPABILITY],
    modes: ['approve', 'run'],
    persona: 'companyAdmin',
  });
});

const withoutCorrelation = (text: string): string => text.replaceAll(/shell-execution-[0-9a-f-]+/gu, '');

const platform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layerSecureRandom);

it.layer(Layer.mergeAll(templateDatabaseLayer, NodeServices.layer), {
  excludeTestServices: true,
  timeout: '300 seconds',
})('one exact approval executes one catalog Action through the Shell', (suite) => {
  // One world: the process reads its release and key configuration once, so the proof does not start a second.
  suite.effect('only the approving person, only the frozen command, once; a lost authority never returns', () =>
    withAccessAdminCase((accessCase) =>
      Effect.scoped(
        Effect.gen(function* executesOnce() {
          yield* proposerAndApprover(accessCase);
          const world = yield* startWorld(accessCase);
          const { proposalId } = yield* propose(world, accessCase);
          expect(yield* brandsOf(accessCase)).toBe(0);

          // Nothing runs before an approval.
          const early = yield* execute(world, 'owner', proposalId);
          expect(early.status, early.text).toBe(409);
          const approved = yield* approve(world, proposalId);
          expect(approved.status).toBe('approved');
          expect(approved.execution).toEqual({ available: true, reason: 'ready' });
          // The approver sees which brand they approved; the other fields stay redacted.
          expect(approved.command.fields.map(({ label }) => label)).toEqual(['Brand name', 'Brand ID']);
          expect(approved.command.redactedFieldCount).toBe(2);
          const mandateId = yield* mandateOf(accessCase, proposalId);

          // The requester, another fully entitled person and another tenant cannot run it.
          for (const persona of ['member', 'companyAdmin'] as const) {
            const refused = yield* execute(world, persona, proposalId);
            expect(refused.status, `${persona}: ${refused.text}`).toBe(403);
            const direct = yield* world.callCatalog(persona, `${CREATE_BRAND}/execute-approved`, { mandateId });
            expect(direct.status, `${persona}: ${direct.text}`).toBe(403);
          }
          // Another tenant learns nothing: a real mandate and an unknown one are the same answer.
          const crypto = yield* SecureRandom.SecureRandom;
          const foreignReal = yield* world.callCatalog('foreignOwner', `${CREATE_BRAND}/execute-approved`, {
            mandateId,
          });
          const foreignUnknown = yield* world.callCatalog('foreignOwner', `${CREATE_BRAND}/execute-approved`, {
            mandateId: yield* crypto.uuidV4(),
          });
          expect(foreignReal.status).toBe(403);
          expect({ ...foreignReal, text: withoutCorrelation(foreignReal.text) }).toEqual({
            ...foreignUnknown,
            text: withoutCorrelation(foreignUnknown.text),
          });
          const shellForeignReal = yield* execute(world, 'foreignOwner', proposalId);
          const shellForeignUnknown = yield* execute(world, 'foreignOwner', yield* crypto.uuidV4());
          expect(shellForeignReal).toEqual(shellForeignUnknown);
          expect(shellForeignReal.status).toBe(403);

          // The owner operation takes the mandate alone: nothing can change what was frozen.
          const changed = yield* world.callCatalog('owner', `${CREATE_BRAND}/execute-approved`, {
            mandateId,
            name: 'A different brand',
          });
          expect(changed.status, changed.text).toBe(400);
          expect(yield* brandsOf(accessCase)).toBe(0);

          // An unreachable owner changes nothing, and the approval stays usable.
          world.front.fault = OWNER_DOWN;
          const down = yield* execute(world, 'owner', proposalId);
          expect(down.status, down.text).toBe(503);
          expect(yield* brandsOf(accessCase)).toBe(0);

          // The owner commits and the reply is lost: the Shell answers with Core's own receipt.
          world.front.fault = LOSE_REPLY;
          const first = yield* execute(world, 'owner', proposalId);
          expect(first.status, first.text).toBe(200);
          const executed = yield* decodeBody(AccessApprovalSchema, first.text);
          expect(executed.status).toBe('executed');
          expect(executed.receipt).toBeDefined();
          expect(yield* brandsOf(accessCase)).toBe(1);

          // A retry answers the same receipt and asks the owner nothing.
          const asked = world.front.approvedRequests;
          const retried = yield* execute(world, 'owner', proposalId);
          expect(retried.status, retried.text).toBe(200);
          expect((yield* decodeBody(AccessApprovalSchema, retried.text)).receipt).toEqual(executed.receipt);
          expect(world.front.approvedRequests).toBe(asked);

          // A direct retry at the owner replays its saved reply: still one brand.
          const replayed = yield* world.callCatalog('owner', `${CREATE_BRAND}/execute-approved`, { mandateId });
          expect(replayed.status, replayed.text).toBe(200);
          expect(yield* brandsOf(accessCase)).toBe(1);

          // An expired approval runs nothing.
          const expiring = yield* propose(world, accessCase);
          yield* approve(world, expiring.proposalId);
          // The hour is not waited out: the administrative identity ages this one append-only row of the case database.
          yield* accessCase.admin.unsafe('alter table core.access_mandates disable trigger user');
          yield* accessCase.admin.unsafe(
            `update core.access_mandates
             set approval_expires_at = approved_at + interval '1 millisecond'
             where proposal_id = '${expiring.proposalId}'`,
          );
          yield* accessCase.admin.unsafe('alter table core.access_mandates enable trigger user');
          const expired = yield* execute(world, 'owner', expiring.proposalId);
          expect(expired.status, expired.text).toBe(409);
          const expiredDirect = yield* world.callCatalog('owner', `${CREATE_BRAND}/execute-approved`, {
            mandateId: yield* mandateOf(accessCase, expiring.proposalId),
          });
          expect(expiredDirect.status, expiredDirect.text).toBe(403);

          // Executions that race each other run the command once and all answer.
          const raced = yield* propose(world, accessCase);
          yield* approve(world, raced.proposalId);
          const racedMandateId = yield* mandateOf(accessCase, raced.proposalId);
          const direct = () =>
            world.callCatalog('owner', `${CREATE_BRAND}/execute-approved`, { mandateId: racedMandateId });
          const replies = yield* Effect.all(
            [
              execute(world, 'owner', raced.proposalId),
              execute(world, 'owner', raced.proposalId),
              execute(world, 'owner', raced.proposalId),
              direct(),
              direct(),
            ],
            { concurrency: 'unbounded' },
          );
          expect(replies.map(({ status }) => status)).toEqual(replies.map(() => 200));
          expect(yield* brandsOf(accessCase)).toBe(2);

          // Two approvals under one incarnation: one is refused while revoked, the other only meets the reassignment.
          const revoked = yield* propose(world, accessCase);
          yield* approve(world, revoked.proposalId);
          const reassigned = yield* propose(world, accessCase);
          yield* approve(world, reassigned.proposalId);
          const reassignedMandateId = yield* mandateOf(accessCase, reassigned.proposalId);
          const revokedMandateId = yield* mandateOf(accessCase, revoked.proposalId);
          yield* accessCase.admin.unsafe(
            `update core.access_assignments set status = 'revoked'
             where principal_id = '${accessCase.ids.get('owner')?.principalId ?? ''}'
               and role_id in
                 (select role_id from core.access_grant_incarnations where capability_key = '${BRAND_CAPABILITY}')`,
          );
          const afterRevoke = yield* world.callCatalog('owner', `${CREATE_BRAND}/execute-approved`, {
            mandateId: revokedMandateId,
          });
          expect(afterRevoke.status, afterRevoke.text).toBe(403);

          // The same person is assigned the same cells again: a new incarnation, not the one approved under.
          yield* accessCase.assignRole({
            capabilityKeys: [BRAND_CAPABILITY],
            modes: ['approve', 'run'],
            persona: 'owner',
          });
          const afterReassign = yield* execute(world, 'owner', reassigned.proposalId);
          expect(afterReassign.status, afterReassign.text).toBe(403);
          const reassignDirect = yield* world.callCatalog('owner', `${CREATE_BRAND}/execute-approved`, {
            mandateId: reassignedMandateId,
          });
          expect(reassignDirect.status, reassignDirect.text).toBe(403);
          // Still only the two brands the two valid approvals created.
          expect(yield* brandsOf(accessCase)).toBe(2);
        }),
      ).pipe(Effect.provide(platform)),
    ),
  );
});
