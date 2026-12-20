import { Result, Schema } from 'effect';
import { PortalSetCookiesSchema } from '../../packages/commerce-storefront-api-contracts/src/portal-realm.ts';

const timestamp = '1970-01-01T00:00:00.000Z';
export const accountPath = '/commerce-storefront-api-api/storefront/v1/portal-account';
export const loginPath = '/commerce-storefront-api-api/storefront/v1/portal-sessions';
export const logoutPath = `${loginPath}/current`;
export const loginHeaders = (cookie: string) => ({
  'cache-control': 'no-store',
  location: accountPath,
  'ontos-portal-set-cookies': Result.getOrThrow(
    Schema.encodeResult(Schema.fromJsonString(PortalSetCookiesSchema))([cookie]),
  ),
});
export const created = (cookie: string) =>
  Response.json({ outcome: 'SESSION_CREATED' }, { headers: loginHeaders(cookie), status: 201 });
export const account = (id: string, tenantId: string) =>
  Response.json(
    {
      account: { email: 'private@example.invalid', id, name: 'Private', partyId: 'party', tenantId },
      state: 'authenticated',
    },
    { headers: { 'cache-control': 'no-store' } },
  );
export const revoked = () => new Response(null, { headers: { 'cache-control': 'no-store' }, status: 204 });
export const privateReceipt = (providerSubjectId: string, expiresAt = '2099-01-01T00:00:00.000Z') => {
  const authenticationNamespaceId = 'ontos.commerce.portal.better-auth.v1';
  return Response.json({
    account: { email: 'private@example.invalid', name: 'Private' },
    session: {
      authenticatedAt: timestamp,
      authenticationNamespaceId,
      createdAt: timestamp,
      expiresAt,
      policyVersion: '1',
      providerSubjectId,
      sessionRef: `better-auth-session:${authenticationNamespaceId}:${providerSubjectId}`,
      subjectType: 'user',
      updatedAt: timestamp,
    },
    state: 'authenticated',
  });
};
