import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';

/** What the session endpoint knows about the one Action a company-free assertion is asked for. */
export interface TenantActionAssertionRequest {
  /** The `legalEntityScope` the audience's own release declares for the named Action; absent when it names none. */
  readonly declaredLegalEntityScope: string | undefined;
  /** A company named in the request: a company-free assertion has none. */
  readonly legalEntityId?: string | undefined;
  readonly tenantActionKey: string;
}

/**
 * The session person as a Tenant-context principal bound to one named company-free Action: `tenantContextOnly`
 * keeps it out of every company operation and `tenantActionKey` keeps Core from running any other Action under it.
 * Undefined when the request names a company, when the release does not declare the Action company-free, or when
 * the session is a support impersonation: the effective person did not ask for this assertion, so the operator
 * never mints a person's confirmation for them.
 */
export const tenantActionAssertionPrincipal = (
  sessionPrincipal: TrustedPrincipalContext,
  request: TenantActionAssertionRequest,
): TrustedPrincipalContext | undefined => {
  if (
    request.legalEntityId !== undefined ||
    request.declaredLegalEntityScope !== 'forbidden' ||
    sessionPrincipal.authMethod === 'support_impersonation'
  ) {
    return undefined;
  }
  const { legalEntityId: _selected, ...tenantWide } = sessionPrincipal;
  return { ...tenantWide, tenantActionKey: request.tenantActionKey, tenantContextOnly: true };
};
