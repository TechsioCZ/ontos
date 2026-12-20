import { randomUUID } from 'node:crypto';
import { Clock, Effect, Option, Redacted, Schema } from 'effect';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '../../packages/core-runtime/src/auth/staff-authentication-namespace.ts';
import { moduleReleaseApiBaseUrl } from '../../packages/core-runtime/src/http/module-release-identity.ts';
import { GatewayContextV2ClaimsSchema } from '../../packages/shared-contracts/src/gateway-context.ts';
import { issueApiKeyGatewayContext } from '../../packages/shared-contracts/src/gateway-context-api-key.ts';
import { BootstrapCounterpartyAccessAdministratorPayloadSchema } from '../../verticals/commerce-customer-context/shared/actions/bootstrap-counterparty-access-administrator.ts';
import { executeBootstrapCounterpartyAccessAdministratorWithAuthorization } from '../../verticals/commerce-customer-context/src/api/bootstrap-counterparty-access-administrator-action-client.ts';
import {
  CounterpartyRefSchema,
  PrincipalRefSchema,
} from '../../verticals/commerce-customer-context/shared/domain/access-contract.ts';
import { stepFailed } from '../search-local/outcomes.mts';
import { governedAction } from '../search-local/owner-call.mts';
import type { StaffSession } from '../search-local/session.mts';
import type { withBusinessAccess } from './business-access.mts';
import type { provisionBusinessCompanies } from './business-companies.mts';
import { SHELL_API } from './http.mts';
import type { PortalAccess, PortalSignIn } from './portal.mts';
import { signedOut, signInPerson, signOutPerson } from './portal.mts';
import { idempotencyKey, reason } from './seed.mts';
import { withOwnerApiKey } from './storefront.mts';

const audience = 'commerce-customer-context';
const failure = () =>
  stepFailed(
    'storefront',
    'administrator setup',
    'two applied administrator setup receipts',
    'setup unconfirmed; replay the same run',
  );
const uuid = Schema.is(Schema.String.check(Schema.isUUID(), Schema.isLowercased()));
type Setup = Pick<
  Parameters<typeof withBusinessAccess>[0],
  'administrator' | 'administratorSubject' | 'pair' | 'runId'
> & {
  readonly companies: Effect.Success<ReturnType<typeof provisionBusinessCompanies>>;
  readonly portal: PortalAccess;
  readonly sellingLegalEntityId: string;
  readonly session: StaffSession;
};
const valid = ({
  administrator,
  administratorSubject,
  companies,
  pair,
  runId,
  sellingLegalEntityId,
  session,
}: Setup) => {
  const { tenantId } = session;
  const ids = [administrator.principalId, session.principalId, ...pair.map((b) => b.recipient.principalId)];
  const subjects = [administratorSubject, ...pair.map((b) => b.subject)].map((s) => Redacted.value(s));
  return (
    [tenantId, sellingLegalEntityId, runId, ...ids].every(uuid) &&
    new Set(ids).size === 4 &&
    subjects.every((s) => s.trim() !== '') &&
    new Set(subjects).size === 3 &&
    pair.length === 2 &&
    pair[0].counterpartyRef.resourceId !== pair[1].counterpartyRef.resourceId &&
    [companies.companyA, companies.companyB].every((company, i) => {
      const b = pair[i];
      return (
        b !== undefined &&
        Schema.is(PrincipalRefSchema)(b.recipient) &&
        b.recipient.tenantId === tenantId &&
        b.sellingLegalEntityId === sellingLegalEntityId &&
        Schema.is(CounterpartyRefSchema)(b.counterpartyRef) &&
        b.counterpartyRef.tenantId === tenantId &&
        uuid(b.counterpartyRef.resourceId) &&
        b.counterpartyRef.resourceId === company.counterpartyRef.resourceId &&
        company.sellingLegalEntityRef.resourceId === sellingLegalEntityId &&
        Object.values(company).every((ref) => ref.tenantId === tenantId)
      );
    })
  );
};
const authority = ({ sellingLegalEntityId, session }: Setup, apiKey: Redacted.Redacted) =>
  Effect.gen(function* issue() {
    const { compositionRevision, shellOrigin } = session;
    const context = yield* issueApiKeyGatewayContext(
      { audience, compositionRevision, legalEntityId: sellingLegalEntityId },
      { apiKey, baseUrl: `${shellOrigin}${SHELL_API}`, requestCorrelation: randomUUID() },
    );
    const parts = context.token.split('.');
    const [, payload] = parts;
    if (parts.length !== 3 || payload === undefined || parts.includes('')) {
      return yield* failure();
    }
    const claims = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GatewayContextV2ClaimsSchema), {
      onExcessProperty: 'error',
    })(Buffer.from(payload, 'base64url').toString());
    const { exp, iat, principal: p } = claims;
    const invalidOwner = () =>
      p.authMethod !== 'api_key' ||
      p.authenticationNamespaceId !== STAFF_AUTHENTICATION_NAMESPACE_ID ||
      p.principalId !== session.principalId ||
      p.tenantId !== session.tenantId ||
      p.legalEntityId !== sellingLegalEntityId ||
      p.impersonatedByPrincipalId !== undefined ||
      p.trustedStorefrontId !== undefined ||
      p.trustedStorefrontResourceId !== undefined ||
      p.tenantActionKey !== undefined ||
      p.tenantContextOnly !== undefined;
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    if (
      claims.aud !== audience ||
      claims.sub !== session.principalId ||
      context.apiBaseUrl !== moduleReleaseApiBaseUrl(audience, claims.targetBuildMarker) ||
      context.compositionRevision !== compositionRevision ||
      claims.compositionRevision !== compositionRevision ||
      iat > now ||
      exp <= now ||
      context.expiresAt !== exp ||
      claims.operation !== undefined ||
      claims.routeScope !== undefined ||
      claims.tokenUse !== undefined ||
      invalidOwner()
    ) {
      return yield* failure();
    }
    return {
      baseUrl: new URL(context.apiBaseUrl, shellOrigin).href,
      compositionRevision,
      credential: Redacted.make(`Bearer ${context.token}`),
    };
  }).pipe(Effect.mapError(failure));

// Portal sign-in identifies a provider subject, not a Core Principal. Require the setup owner's
// authenticated resolution of this very session before making either permanent grant.
export const bootstrapBusinessAdministrator = <E, R>(
  setup: Setup,
  resolve: (login: PortalSignIn) => Effect.Effect<typeof PrincipalRefSchema.Type, E, R>,
) =>
  Effect.gen(function* bootstrap() {
    if (!valid(setup)) {
      return yield* failure();
    }
    const { administrator, administratorSubject, pair, portal, session } = setup;
    const recipient = yield* Effect.uninterruptible(
      Effect.gen(function* authenticate() {
        const login = yield* signInPerson(portal, administrator);
        if (Option.isNone(login.session)) {
          return yield* failure();
        }
        const cookie = login.session.value;
        const result = yield* Effect.exit(
          Effect.gen(function* identify() {
            if (
              Option.isNone(login.subject) ||
              Redacted.value(login.subject.value) !== Redacted.value(administratorSubject)
            ) {
              return yield* failure();
            }
            return yield* resolve(login);
          }),
        );
        if (!signedOut(yield* signOutPerson(portal, cookie))) {
          return yield* failure();
        }
        return yield* result;
      }),
    );
    if (
      !Schema.is(PrincipalRefSchema)(recipient) ||
      recipient.tenantId !== session.tenantId ||
      recipient.principalId !== administrator.principalId
    ) {
      return yield* failure();
    }
    // APPLIED can add just one permission. Only withBusinessAccess proves current read and manage
    // for both companies before buyer writes; these receipts confer no cleanup ownership.
    // The short-lived key is revoked after each attempt. Only the permanent Actions replay.
    return yield* withOwnerApiKey(randomUUID(), session, (key) =>
      Effect.gen(function* install() {
        const grants = new Set<string>();
        for (const { counterpartyRef } of pair) {
          const step = `administrator-${counterpartyRef.resourceId}`;
          const receipt = yield* governedAction({
            audience,
            candidate: { counterpartyRef, reason: reason(setup), recipient },
            context: authority(setup, key),
            execute: executeBootstrapCounterpartyAccessAdministratorWithAuthorization,
            idempotencyKey: idempotencyKey(setup, step),
            phase: 'storefront',
            schema: BootstrapCounterpartyAccessAdministratorPayloadSchema,
            session,
            step,
          });
          const { grant: g } = receipt;
          const grantId = g.grantRef.resourceId;
          if (
            receipt.outcome !== 'APPLIED' ||
            g.permission !== 'counterparty.access.manage' ||
            g.scope.kind !== 'counterparty' ||
            g.state !== 'ACTIVE' ||
            g.revision !== 1 ||
            g.revokedAt !== undefined ||
            g.revokedBy !== undefined ||
            g.reason !== reason(setup) ||
            g.counterpartyRef.tenantId !== session.tenantId ||
            g.counterpartyRef.resourceId !== counterpartyRef.resourceId ||
            g.grantedBy.tenantId !== session.tenantId ||
            g.grantedBy.principalId !== session.principalId ||
            g.recipient.tenantId !== session.tenantId ||
            g.recipient.principalId !== recipient.principalId ||
            g.grantRef.tenantId !== session.tenantId ||
            !uuid(grantId) ||
            grants.has(grantId)
          ) {
            return yield* failure();
          }
          grants.add(grantId);
        }
        return yield* Effect.void;
      }),
    );
  }).pipe(
    Effect.mapError(failure),
    Effect.catchDefect(() => Effect.fail(failure())),
    Effect.withTracerEnabled(false),
  );
