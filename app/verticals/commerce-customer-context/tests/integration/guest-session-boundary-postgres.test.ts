import { randomUUID } from 'node:crypto';

import { loadDatabaseConnectionPair, scopedRoutineInvokerFromTransaction } from '@app/core-runtime';
import { NodeCrypto } from '@effect/platform-node';
import { sql } from 'drizzle-orm';
import { Layer, ConfigProvider, DateTime, Duration, Effect, Option, Schema } from 'effect';
import { Base64 } from 'effect/encoding';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';
import { PurchasePurposeContextRequestSchema } from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { guestEvidenceRefOf, guestSessionRefOf } from '../../shared/domain/guest-session.ts';
import { commerceCustomerContextRelations } from '../../src/database/schema.ts';
import { guestSessionPersistenceForTransaction } from '../../src/persistence/guest-session-persistence.ts';
import { verifyPresentedGuestSession } from '../../src/services/guest-session.service.ts';
import {
  PurchasePurposeOwnerUnavailable,
  purchasePurposeContextAuthority,
} from '../../src/services/purchase-purpose-context.service.ts';
import type { PurchasePurposeTrustedScope } from '../../src/services/purchase-purpose-context.service.ts';
import { standInDatabaseClock } from '../support/trusted-clock.ts';

const envPath = new URL('../../../../.env', import.meta.url).pathname;
const SESSION_LIFETIME_SECONDS = 5;
const contextKey = ConfigProvider.fromUnknown({
  ONTOS_PURCHASING_CONTEXT_KEY: Base64.encode(Uint8Array.from({ length: 32 }, () => 5)),
});
const STOREFRONT = '40000000-0000-4000-8000-0000001931b2';
const MARKET = '50000000-0000-4000-8000-0000001931b2';
const DIGEST = 'c'.repeat(64);

type OwnerDatabase = Effect.Success<
  ReturnType<typeof makeTestDatabaseFromClient<typeof commerceCustomerContextRelations>>
>;
type OwnerInvoker = ReturnType<typeof scopedRoutineInvokerFromTransaction>;
interface OwnerScope {
  readonly legalEntityId: string;
  readonly tenantId: string;
}

const installScope = (transaction: Pick<OwnerDatabase, 'execute'>, scope: OwnerScope) =>
  transaction.execute(
    sql`select set_config('ontos.tenant_id', ${scope.tenantId}, true), set_config('ontos.legal_entity_id', ${scope.legalEntityId}, true)`,
    'objects',
  );
const invokerOf = (transaction: Pick<OwnerDatabase, 'execute'>, scope: OwnerScope) =>
  scopedRoutineInvokerFromTransaction((statement) => transaction.execute(statement, 'objects'), scope);

/** One owner transaction on the runtime role, scope installed as a governed operation installs it. */
const ownerRun = <Value, Failure, Requirements>(
  database: OwnerDatabase,
  scope: OwnerScope,
  operation: (invoker: OwnerInvoker) => Effect.Effect<Value, Failure, Requirements>,
) =>
  database
    .transaction((transaction) =>
      installScope(transaction, scope).pipe(Effect.flatMap(() => operation(invokerOf(transaction, scope)))),
    )
    .pipe(Effect.orDie);

const ownerUnavailable = () => new PurchasePurposeOwnerUnavailable({ reason: 'OWNER_UNAVAILABLE' });
const notConsulted = Effect.fail(ownerUnavailable());

/** The owner authority over the owner's own session record, with only the Market verdict supplied. */
const authorityOver = (invoker: OwnerInvoker, trusted: PurchasePurposeTrustedScope) =>
  purchasePurposeContextAuthority(
    {
      market: { verify: () => Effect.succeed('ELIGIBLE') },
      rights: {
        // A Guest context reads only the session record, exactly as production maps it; no other owner fact is consulted.
        counterparty: () => notConsulted,
        guestSession: ({ guestSessionId, storefrontAppId }) =>
          guestSessionPersistenceForTransaction(invoker)
            .read({ guestSessionId, storefrontAppId })
            .pipe(Effect.mapError(ownerUnavailable)),
        retail: () => notConsulted,
      },
    },
    trusted,
  );

const tag = (outcome: { readonly _tag: string }) => outcome._tag;
const code = (outcome: { readonly _tag: string }) =>
  'reason' in outcome ? [outcome._tag, String(outcome.reason)].join(':') : outcome._tag;
const refOf = (outcome: { readonly _tag: string }) => ('contextRef' in outcome ? String(outcome.contextRef) : '');

/**
 * #1931 purchase just before the Guest session ends, on a real PostgreSQL under the runtime role and the real clock.
 * The session is recorded by the owner's own issue routine (the one the issue Action calls) with a short lifetime. The
 * purchase-purpose context a Guest Cart write needs is issued and verified by the owner's own authority over the owner's
 * own session record, with only the Market owner's verdict supplied (it has no production adapter). The session end is
 * decided by Customer Context alone: a context that still has minutes left is refused once the session is no longer
 * Current, and a presented ended session is not continuity (the issue Action replaces it). The Cart's own inactivity
 * clock is not an input of that decision.
 */
it.layer(Layer.merge(NodeCrypto.layer, standInDatabaseClock), { excludeTestServices: true })((suite) => {
  suite.effect(
    'accepts a Guest purchase just before the session ends and refuses it once the session has ended, context still unexpired',
    () =>
      Effect.gen(function* guestPurchaseAtSessionEnd() {
        const connections = yield* loadDatabaseConnectionPair({ envPath });
        const runtime = yield* makeTestPgClient(connections.runtime.connectionString, { maxConnections: 4 });
        const database = yield* makeTestDatabaseFromClient(runtime, commerceCustomerContextRelations);
        const tenantId = randomUUID();
        const legalEntityId = randomUUID();
        const actorPrincipalId = randomUUID();
        const scope = { legalEntityId, tenantId };
        const run = <Value, Failure, Requirements>(
          operation: (invoker: OwnerInvoker) => Effect.Effect<Value, Failure, Requirements>,
        ) => ownerRun(database, scope, operation);
        const issuedAt = yield* DateTime.now;
        const recorded = yield* run((invoker) =>
          guestSessionPersistenceForTransaction(invoker).issue({
            actionInvocationId: randomUUID(),
            actorPrincipalId,
            expiresAt: DateTime.formatIso(DateTime.addDuration(issuedAt, Duration.seconds(SESSION_LIFETIME_SECONDS))),
            issuedAt: DateTime.formatIso(issuedAt),
            storefrontAppId: STOREFRONT,
          }),
        );
        const sessionId = Option.getOrThrow(recorded).guestSessionId;
        const ref = guestSessionRefOf(sessionId);
        const trusted = {
          legalEntityId,
          principalId: actorPrincipalId,
          relayedShopCustomer: false,
          storefrontId: STOREFRONT,
          tenantId,
        };
        const request = yield* Schema.decodeUnknownEffect(PurchasePurposeContextRequestSchema)({
          candidateDigest: DIGEST,
          operation: 'PREPARE',
          purpose: 'PURCHASE',
          scope: {
            channelId: 'B2C',
            holder: {
              continuity: { guestEvidenceRef: guestEvidenceRefOf(sessionId), guestSessionRef: ref },
              kind: 'GUEST',
            },
            marketId: MARKET,
            sellingLegalEntityId: legalEntityId,
            storefrontId: STOREFRONT,
            tenantId,
          },
        });
        const issue = run((invoker) => authorityOver(invoker, trusted).issue(request)).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, contextKey),
        );
        const verify = (contextRef: string) =>
          run((invoker) => authorityOver(invoker, trusted).verify({ contextRef, request })).pipe(
            Effect.provideService(ConfigProvider.ConfigProvider, contextKey),
          );
        const continuity = run((invoker) =>
          verifyPresentedGuestSession({
            presentedGuestSessionRef: ref,
            read: guestSessionPersistenceForTransaction(invoker).read,
            storefrontAppId: STOREFRONT,
          }),
        );

        // Just before the end: the session is Current, so the purchase context is issued and verified.
        const issued = yield* issue;
        expect(tag(issued)).toBe('PURCHASE_CONTEXT_ISSUED');
        expect(tag(yield* verify(refOf(issued)))).toBe('PURCHASE_CONTEXT_VERIFIED');
        expect((yield* continuity).outcome).toBe('CURRENT');

        // The session ends on the clock; the context (five minutes) is still unexpired.
        yield* Effect.sleep(Duration.seconds(SESSION_LIFETIME_SECONDS));
        expect(code(yield* verify(refOf(issued)))).toBe('PURCHASE_CONTEXT_NOT_AUTHORIZED:GUEST_CONTINUITY_NOT_CURRENT');
        expect(tag(yield* issue)).toBe('PURCHASE_CONTEXT_NOT_AUTHORIZED');
        // The ended session is no continuity (the issue Action replaces it), and the record is neither revoked nor revived.
        expect((yield* continuity).outcome).toBe('NOT_CURRENT');
        const record = yield* run((invoker) =>
          guestSessionPersistenceForTransaction(invoker).read({
            guestSessionId: sessionId,
            storefrontAppId: STOREFRONT,
          }),
        );
        expect(Option.getOrThrow(record)).toMatchObject({ revision: 1, revoked: false });
      }),
    { timeout: 60_000 },
  );
});
