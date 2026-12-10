import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { AccessPortalError } from '@app/core-runtime/access/portal';
import type { AccessPortalGrantInput, AccessPortalWrites } from '@app/core-runtime/access/portal';
import { Effect, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { assignConsentSubjectRolePage } from '../../src/persistence/consent-portal-role-persistence.ts';
import type { ActiveRetailBinding } from '../../src/persistence/consent-portal-role-persistence.ts';
import { AssignConsentPortalRolesPayloadSchema } from '../../shared/domain/consent-portal-role-backfill.ts';

const legalEntityId = '10000000-0000-4000-8000-000000000002';
const bindingIds = ['10000000-0000-4000-8000-000000000011', '10000000-0000-4000-8000-000000000012'] as const;
const bindings: readonly ActiveRetailBinding[] = bindingIds.map((bindingId, index) => ({
  bindingId,
  principalId: `10000000-0000-4000-8000-00000000002${String(index)}`,
  revision: index + 1,
}));
const scope: OperationalScope & { readonly legalEntityId: string } = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authBindingId: '10000000-0000-4000-8000-000000000005',
    authContextRef: 'better-auth-session:operator',
    authMethod: 'session',
    legalEntityId,
    principalId: '10000000-0000-4000-8000-000000000003',
    tenantId: '10000000-0000-4000-8000-000000000001',
  }),
  correlationId: 'consent-role-backfill',
  legalEntityId,
};

/** Core's portal writes: one assignment per source, written once. */
const portalWrites = (failure?: AccessPortalError) => {
  const assignments = new Set<string>();
  const inputs: AccessPortalGrantInput[] = [];
  const portal: AccessPortalWrites = {
    grant: (input) => {
      inputs.push(input);
      if (failure !== undefined) {
        return Effect.fail(failure);
      }
      const changed = !assignments.has(input.source);
      assignments.add(input.source);
      return Effect.succeed({ assignmentIncarnationId: input.source, changed });
    },
    revoke: () => Effect.die('The backfill never revokes'),
  };
  return { inputs, portal };
};

const page = (limit: number, portal: AccessPortalWrites, listed: readonly ActiveRetailBinding[] = bindings) =>
  assignConsentSubjectRolePage(
    portal,
    scope,
    Schema.decodeUnknownSync(AssignConsentPortalRolesPayloadSchema)({ limit }),
    listed.slice(0, limit),
  );

/*
 * Operator backfill of Privacy's Consent Subject role (#332, #1412): a Retail Portal binding activated before the role
 * was granted at activation, or while no release carried Privacy, gets it under the source of its current activation.
 */
describe('Consent Subject role backfill', () => {
  it.effect('gives every listed binding the role under the source its activation already has', () =>
    Effect.gen(function* assignsOnce() {
      const { inputs, portal } = portalWrites();

      expect(yield* page(100, portal)).toEqual({ assigned: 2, examined: 2 });
      expect(inputs.map(({ principalId, role, source }) => [role.key, principalId, source])).toEqual(
        bindings.map(({ bindingId, principalId, revision }) => [
          'privacy.core.consent-subject',
          principalId,
          `commerce.customer-context.retail-portal-binding:${bindingId}:${String(revision)}`,
        ]),
      );
      // A repeated page writes nothing again.
      expect(yield* page(100, portal)).toEqual({ assigned: 0, examined: 2 });
    }),
  );

  it.effect('names where the next page starts only while a further page may exist', () =>
    Effect.gen(function* paging() {
      const { portal } = portalWrites();

      expect(yield* page(1, portal)).toEqual({ assigned: 1, examined: 1, nextAfterBindingId: bindingIds[0] });
      expect(yield* page(100, portal, [])).toEqual({ assigned: 0, examined: 0 });
    }),
  );

  it.effect('refuses the whole page where Privacy is unreleased or Core cannot write', () =>
    Effect.gen(function* refusals() {
      const expected = [
        ['access_portal_role_unreleased', 'CONSENT_ROLE_UNRELEASED', false],
        ['access_portal_unavailable', 'PERSISTENCE_UNAVAILABLE', true],
        ['access_portal_principal_unknown', 'PORTAL_ACCESS_REFUSED', false],
      ] as const;
      for (const [code, rejection, retryable] of expected) {
        const result = yield* page(100, portalWrites(new AccessPortalError({ code, reason: code })).portal).pipe(
          Effect.result,
        );

        expect(Result.isFailure(result) ? [result.failure.code, result.failure.retryable] : undefined).toEqual([
          rejection,
          retryable,
        ]);
      }
    }),
  );
});
