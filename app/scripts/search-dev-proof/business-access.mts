import type { StorefrontCounterpartyAccessGrant } from '../../packages/commerce-storefront-api-contracts/src/counterparty-access-grant.ts';
import { randomUUID } from 'node:crypto';
import type { FileSystem } from 'effect';
import { Clock, Effect, Exit, Option, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { StorefrontCounterpartyAccessListResponseSchema } from '../../packages/commerce-storefront-api-contracts/src/counterparty-access.ts';
import { StorefrontCounterpartyAccessChangeGrantResponseSchema } from '../../packages/commerce-storefront-api-contracts/src/counterparty-access-change.ts';
import { StorefrontMeReadResponseSchema } from '../../packages/commerce-storefront-api-contracts/src/me.ts';
import { GatewayContextV2ClaimsSchema } from '../../packages/shared-contracts/src/gateway-context.ts';
import {
  CounterpartyRefSchema,
  PrincipalRefSchema,
} from '../../verticals/commerce-customer-context/shared/domain/access-contract.ts';
import type {
  CounterpartyRef,
  PrincipalRef,
} from '../../verticals/commerce-customer-context/shared/domain/access-contract.ts';
import { stepFailed } from '../search-local/outcomes.mts';
import type { StorefrontClient } from './config.mts';
import type { PortalEndpoint, PortalPerson } from './customers.mts';
import { resolveBusinessBinding } from './business-binding.mts';
import { matchesBinding, matchesMarket } from './business-pair.mts';
import { decodeAnswer, exchange } from './http.mts';
import type { Exchange } from './http.mts';
import { askEdge, signedOut, signInPerson, signOutPerson } from './portal.mts';
import type { EdgeCaller } from './portal.mts';

interface Binding {
  readonly counterpartyRef: CounterpartyRef;
  readonly recipient: PrincipalRef;
  readonly sellingLegalEntityId: string;
  readonly subject: Redacted.Redacted;
}
interface Access {
  readonly administrator: PortalPerson;
  readonly administratorSubject: Redacted.Redacted;
  readonly apiKey: Redacted.Redacted;
  readonly client: StorefrontClient;
  readonly compositionRevision: string;
  readonly issueBearer: Effect.Effect<Option.Option<Redacted.Redacted>, never, HttpClient.HttpClient>;
  readonly pair: readonly [Binding, Binding];
  readonly portal: PortalEndpoint;
  readonly runId: string;
  readonly shellOrigin: string;
  readonly storefrontApi: string;
  readonly tenantId: string;
}
const failure = (step: string) =>
  stepFailed('storefront', step, 'owner-confirmed buyer access in this storefront', 'access not confirmed');
const unresolved = 'buyer access cleanup unresolved';
const permission = 'counterparty.profile.read';
const required = ['counterparty.access.read', 'counterparty.access.manage'] as const;
const path = (b: Binding) => `/storefront/v1/counterparties/${b.counterpartyRef.resourceId}/access-grants`;
const privateAnswer = (a: Exchange) =>
  a.headers?.some(([name, value]) => name === 'cache-control' && value === 'no-store') === true;
const uuid = Schema.is(Schema.String.check(Schema.isUUID()));
const valid = (
  { administrator, administratorSubject, client, compositionRevision, pair, runId, tenantId }: Access,
  bearer: Redacted.Redacted,
  now: number,
) => {
  const token = Redacted.value(bearer);
  const [, payload] = token.split('.');
  if (payload === undefined || !matchesBinding(token, client, tenantId)) {
    return false;
  }
  const claims = Schema.decodeUnknownOption(Schema.fromJsonString(GatewayContextV2ClaimsSchema))(
    Buffer.from(payload, 'base64url').toString(),
  );
  return (
    Option.exists(
      claims,
      (c) =>
        c.iat <= now &&
        now < c.exp &&
        c.aud === 'commerce-storefront-api' &&
        c.compositionRevision === compositionRevision &&
        c.principal.authMethod === 'api_key' &&
        c.principal.impersonatedByPrincipalId === undefined &&
        c.routeScope === undefined &&
        c.operation === undefined,
    ) &&
    uuid(runId) &&
    uuid(client.sellingLegalEntityId) &&
    !!client.storefrontAppId.trim() &&
    client.storefrontAppId.length <= 200 &&
    uuid(administrator.principalId) &&
    new Set([administrator.principalId, ...pair.map((b) => b.recipient.principalId)].map((id) => id.toLowerCase()))
      .size === 3 &&
    new Set([administratorSubject, ...pair.map((b) => b.subject)].map((s) => Redacted.value(s))).size === 3 &&
    new Set(pair.map((b) => b.counterpartyRef.resourceId.toLowerCase())).size === 2 &&
    pair.every(
      (b) =>
        b.sellingLegalEntityId === client.sellingLegalEntityId &&
        Schema.is(CounterpartyRefSchema)(b.counterpartyRef) &&
        Schema.is(PrincipalRefSchema)(b.recipient) &&
        b.counterpartyRef.tenantId === tenantId &&
        b.recipient.tenantId === tenantId,
    )
  );
};
interface Owned {
  readonly binding: Binding;
  readonly grantId: string;
}
interface Lease {
  readonly created: Owned[];
  pending: Binding | null;
}
const matches = (row: StorefrontCounterpartyAccessGrant, binding: Binding, created: readonly Owned[]) =>
  row.state === 'ACTIVE' &&
  row.permission === permission &&
  row.scope === 'STOREFRONT' &&
  row.principalId === binding.recipient.principalId &&
  uuid(row.grantId) &&
  !created.some((o) => o.grantId === row.grantId);
const hasAdmin = (rows: readonly StorefrontCounterpartyAccessGrant[], id: string) =>
  required.every((p) => rows.some((g) => g.principalId === id && g.permission === p && g.state === 'ACTIVE'));
const operations = (
  { administrator, client, pair, runId }: Access,
  caller: EdgeCaller,
  session: Redacted.Redacted,
  lease: Lease,
) => {
  const { created } = lease;
  const verify = Effect.gen(function* verifyAdministrator() {
    const query = new URLSearchParams({ marketId: client.marketId, sellingLegalEntityId: client.sellingLegalEntityId });
    const context = yield* askEdge({ ...caller, session: Option.none() }, `/storefront/v1/context?${query}`);
    if (!matchesMarket(context, client)) {
      return yield* failure('administrator market');
    }
    const answer = yield* askEdge(caller, '/storefront/v1/me');
    const me = Option.getOrUndefined(decodeAnswer(StorefrontMeReadResponseSchema, answer));
    if (
      answer.status !== 200 ||
      !privateAnswer(answer) ||
      !me ||
      !('counterparties' in me) ||
      !pair.every((b) =>
        me.counterparties.some(
          (c) =>
            c.counterpartyId === b.counterpartyRef.resourceId &&
            (c.state === undefined || c.state === 'ACTIVE') &&
            c.permissions.includes(required[0]) &&
            c.permissions.includes(required[1]),
        ),
      )
    ) {
      return yield* failure('administrator memberships');
    }
    return yield* Effect.void;
  });
  // The admitted list covers this storefront and enclosing COUNTERPARTY grants, not other storefronts.
  const inspect = (active: 'both' | 'B' | 'none') =>
    Effect.gen(function* inspectPair() {
      const byCompany = new Map(created.map((row) => [row.binding, row] as const));
      for (const company of pair) {
        const answer = yield* askEdge(caller, path(company));
        const list = Option.getOrUndefined(decodeAnswer(StorefrontCounterpartyAccessListResponseSchema, answer));
        if (
          answer.status !== 200 ||
          !privateAnswer(answer) ||
          !list ||
          !hasAdmin(list.grants, administrator.principalId)
        ) {
          return yield* failure('read buyer access');
        }
        for (const buyer of pair) {
          const rows = list.grants.filter(
            (g) => g.state === 'ACTIVE' && g.principalId.toLowerCase() === buyer.recipient.principalId.toLowerCase(),
          );
          const owned = byCompany.get(company);
          if (
            (active === 'both' || (active === 'B' && company === pair[1])) && buyer === company
              ? rows.length !== 1 ||
                !rows.some(
                  (g) => g.grantId === owned?.grantId && g.scope === 'STOREFRONT' && g.permission === permission,
                )
              : rows.length !== 0
          ) {
            return yield* failure('buyer isolation');
          }
        }
      }
      return yield* Effect.void;
    });
  const change = (binding: Binding, grantId?: string) =>
    Effect.gen(function* mutate() {
      const http = yield* HttpClient.HttpClient;
      const url = caller.storefrontApi + path(binding);
      const request = (
        grantId === undefined
          ? HttpClientRequest.post(url).pipe(
              HttpClientRequest.bodyJsonUnsafe({
                permission,
                principalId: binding.recipient.principalId,
                scope: 'STOREFRONT',
              }),
            )
          : HttpClientRequest.delete(`${url}/${grantId}`)
      ).pipe(
        HttpClientRequest.bearerToken(caller.bearer),
        HttpClientRequest.setHeaders({
          'idempotency-key': `search-dev.${grantId === undefined ? 'grant' : 'revoke'}.${runId}.${binding.counterpartyRef.resourceId}`,
          'ontos-channel': 'B2B',
          'ontos-customer-session': Redacted.value(session),
          'x-correlation-id': randomUUID(),
        }),
      );
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const answer = yield* exchange(http, request);
        if (answer.status !== null && answer.status >= 400 && answer.status < 500 && answer.status !== 408) {
          if (grantId === undefined && attempt === 0) {
            lease.pending = null;
          }
          return yield* failure('access change refused');
        }
        if (privateAnswer(answer) && grantId !== undefined && answer.status === 204 && answer.body === '') {
          return yield* Effect.void;
        }
        if (grantId === undefined && answer.status === 201 && privateAnswer(answer)) {
          const receipt = Option.getOrUndefined(
            decodeAnswer(StorefrontCounterpartyAccessChangeGrantResponseSchema, answer),
          );
          if (!receipt) {
            continue;
          }
          if (receipt.outcome !== 'APPLIED') {
            lease.pending = null;
            return yield* failure('grant not applied');
          }
          if (matches(receipt.grant, binding, created)) {
            lease.pending = null;
            created.push({ binding, grantId: receipt.grant.grantId });
            return yield* Effect.void;
          }
        }
      }
      return yield* failure(unresolved);
    });
  return { change, inspect, verify };
};
const withAdministrator = (
  access: Access,
  lease: Lease,
  act: (ops: ReturnType<typeof operations>) => ReturnType<ReturnType<typeof operations>['inspect']>,
) =>
  Effect.gen(function* authenticate() {
    const issued = yield* access.issueBearer;
    if (Option.isNone(issued) || !valid(access, issued.value, Math.floor((yield* Clock.currentTimeMillis) / 1000))) {
      return yield* failure('buyer bindings');
    }
    const { administrator, administratorSubject, portal, storefrontApi } = access;
    const accessPortal = { ...portal, bearer: issued.value, channel: 'B2B', tenantId: access.tenantId } as const;
    const login = yield* signInPerson(accessPortal, administrator);
    if (Option.isNone(login.session)) {
      return yield* failure('administrator sign-in');
    }
    const session = login.session.value;
    const result = yield* Effect.exit(
      Effect.gen(function* authorized() {
        const binding = yield* resolveBusinessBinding(access, login);
        if (
          String(binding.recipient.principalId) !== administrator.principalId ||
          Redacted.value(binding.subject) !== Redacted.value(administratorSubject)
        ) {
          return yield* failure('administrator subject');
        }
        const ops = operations(
          access,
          { bearer: issued.value, channel: 'B2B', session: login.session, storefrontApi },
          session,
          lease,
        );
        yield* ops.verify;
        return yield* act(ops);
      }),
    );
    if (!signedOut(yield* signOutPerson(accessPortal, session))) {
      return yield* failure('administrator sign-out');
    }
    return yield* result;
  });

const leaseOperations = (access: Access) => {
  const lease: Lease = { created: [], pending: null };
  let started = false;
  const install = ({ change, inspect }: ReturnType<typeof operations>) =>
    Effect.gen(function* installPair() {
      yield* inspect('none');
      started = true;
      for (const binding of access.pair) {
        lease.pending = binding;
        yield* change(binding);
      }
      return yield* inspect('both');
    });
  const revokeA = ({ change, inspect }: ReturnType<typeof operations>) =>
    Effect.gen(function* removeOwnedA() {
      const owned = lease.created.find((row) => row.binding === access.pair[0]);
      if (!owned) {
        return yield* failure('missing owned buyer A grant');
      }
      yield* inspect('both');
      yield* change(owned.binding, owned.grantId);
      lease.created.splice(lease.created.indexOf(owned), 1);
      return yield* inspect('B');
    });
  const cleanup = ({ change, inspect }: ReturnType<typeof operations>) =>
    Effect.gen(function* revokePair() {
      // Only a matching APPLIED receipt for the original key establishes ownership, never the list.
      let failed = lease.pending !== null && Exit.isFailure(yield* Effect.exit(change(lease.pending)));
      for (const row of lease.created.toReversed()) {
        if (Exit.isFailure(yield* Effect.exit(change(row.binding, row.grantId)))) {
          failed = true;
        }
      }
      yield* inspect('none');
      if (failed) {
        return yield* failure(unresolved);
      }
      return yield* Effect.void;
    });
  return { cleanup, install, lease, revokeA, started: () => started };
};
export type RevokeBuyerA = Effect.Effect<boolean, never, HttpClient.HttpClient | FileSystem.FileSystem>;
export const withBusinessAccess = <A, E, R>(access: Access, use: (revoke: RevokeBuyerA) => Effect.Effect<A, E, R>) =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* runWithPair() {
      const { cleanup, install, lease, revokeA, started } = leaseOperations(access);
      const removeA = withAdministrator(access, lease, revokeA).pipe(
        Effect.uninterruptible,
        Effect.match({ onFailure: () => false, onSuccess: () => true }),
      );
      const result = yield* Effect.exit(
        withAdministrator(access, lease, install).pipe(Effect.andThen(() => restore(use(removeA)))),
      );
      if (started() && Exit.isFailure(yield* Effect.exit(withAdministrator(access, lease, cleanup)))) {
        return yield* failure(unresolved);
      }
      return yield* result;
    }),
  ).pipe(Effect.withTracerEnabled(false));
