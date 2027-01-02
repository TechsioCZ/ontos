import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { Effect, Option } from 'effect';

import { agentConnectionIdOfGrant, endAgentConnection } from '../access/intent/agent-connections.ts';
import type { CoreTransaction } from '../db/types.ts';
import { oauthConnectionGrants as grants } from '../db/schema.ts';
import type { RequestEvidence } from '../http/request-evidence.ts';
import { recordOAuthObservation } from './oauth-authentication-audit.ts';
import { transitionOAuthGrant } from './oauth-grant-registry-live.ts';

/**
 * Ends every connection a person authorised, on the transaction that replaces their password: an active grant is
 * revoked with its binding, and an agent's connection before it, as the product's own revocation does; a draft is
 * denied. Each revoked one leaves the product's `oauth.connection.revoked` event, with the evidence of the request that
 * set the password. Nobody is named: whoever holds an invitation link is not signed in.
 *
 * The caller owns the person's credential row, which an approval shares, so no grant can become active behind this.
 */
export const endOAuthGrantsForPasswordChange = Effect.fn('OAuthGrantRegistry.endForPasswordChange')(
  function* endForPasswordChange(
    transaction: Pick<CoreTransaction, 'execute' | 'insert' | 'select' | 'update'>,
    input: { readonly requestEvidence: RequestEvidence | null; readonly userId: string },
  ) {
    const live = yield* transaction
      .select({
        actingKind: grants.actingKind,
        grantId: grants.grantId,
        status: grants.status,
        tenantId: grants.tenantId,
      })
      .from(grants)
      .where(and(eq(grants.userId, input.userId), inArray(grants.status, ['active', 'draft'])))
      .orderBy(asc(grants.grantId));
    yield* Effect.forEach(
      live,
      Effect.fn(function* endGrant({ actingKind, grantId, status, tenantId }) {
        const revoked = status === 'active';
        // Agent connections and audit rows are visible only in their own tenant.
        yield* transaction.execute(sql`select set_config('ontos.tenant_id', ${tenantId}, true)`);
        if (actingKind === 'agent') {
          yield* endAgentConnection(transaction, tenantId, agentConnectionIdOfGrant(grantId));
        }
        const ended = yield* transitionOAuthGrant(transaction, {
          grantId,
          revokedByPrincipalId: null,
          revokeReason: revoked ? 'password_changed' : null,
          status: revoked ? 'revoked' : 'denied',
        });
        if (revoked && Option.isSome(ended)) {
          yield* recordOAuthObservation(
            transaction,
            {
              authBindingId: null,
              authMethod: 'system',
              eventType: 'oauth.connection.revoked',
              evidence: { note: null, reason: 'password_changed', revokedByPrincipalId: null },
              grant: ended.value,
              outcome: 'succeeded',
              outcomeCode: 'password_changed',
              principalId: null,
            },
            input.requestEvidence,
          );
        }
      }),
      { concurrency: 1, discard: true },
    );
  },
);
