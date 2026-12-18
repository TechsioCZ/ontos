import { Schema } from 'effect';

import { decodedStringBrand, nonEmptyString } from './string-schemas.ts';

const uuid = Schema.String.check(Schema.isUUID());
const AuthBindingIdSchema = decodedStringBrand(uuid, 'AuthBindingId');
const AuthenticationNamespaceIdSchema = decodedStringBrand(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200), Schema.isTrimmed()),
  'AuthenticationNamespaceId',
);
const ImpersonatedByPrincipalIdSchema = decodedStringBrand(uuid, 'ImpersonatedByPrincipalId');
const DelegatedByPrincipalIdSchema = decodedStringBrand(uuid, 'DelegatedByPrincipalId');
const LegalEntityIdSchema = decodedStringBrand(uuid, 'LegalEntityId');
const PrincipalIdSchema = decodedStringBrand(uuid, 'PrincipalId');
const TenantIdSchema = decodedStringBrand(uuid, 'TenantId');
const TrustedStorefrontIdSchema = decodedStringBrand(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  'TrustedStorefrontId',
);
/** Storefront Registry's own identity of the registration a Storefront id named when the client was verified. */
const TrustedStorefrontResourceIdSchema = decodedStringBrand(uuid, 'TrustedStorefrontResourceId');

const ConnectionModuleGrantSchema = Schema.Struct({
  access: Schema.Literals(['read', 'write']),
  moduleId: nonEmptyString.check(Schema.isMaxLength(120)),
});

/**
 * The credential-bound v2 access connection an agent's OAuth grant was consented with: the exact connection row and
 * the consent revision the gate decides against. Present only when an agent acts (with `delegatedByPrincipalId`); it is
 * read from the connection row bound to the authenticated grant, never from a request.
 */
export const OAuthAgentConnectionSchema = Schema.Struct({
  connectionId: decodedStringBrand(uuid, 'OAuthAgentConnectionId'),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type OAuthAgentConnection = typeof OAuthAgentConnectionSchema.Type;

/** What an MCP OAuth connection may do (ONTOS-MCP-AUTH-DESIGN.md §4.3); only with authMethod 'oauth_connection'. */
export const OAuthConnectionContextSchema = Schema.Struct({
  agentConnection: Schema.optionalKey(OAuthAgentConnectionSchema),
  clientId: nonEmptyString.check(Schema.isMaxLength(500)),
  clientName: nonEmptyString.check(Schema.isMaxLength(200)),
  grantId: decodedStringBrand(uuid, 'OAuthGrantId'),
  modules: Schema.Union([
    Schema.Literal('all'),
    Schema.Array(ConnectionModuleGrantSchema).check(Schema.isMaxLength(100)),
  ]),
  writePolicy: Schema.Literals(['read_only', 'approval', 'direct']),
});
export type OAuthConnectionContext = typeof OAuthConnectionContextSchema.Type;

const TrustedPrincipalContextFieldsSchema = Schema.Struct({
  authBindingId: Schema.optionalKey(AuthBindingIdSchema),
  authContextRef: Schema.optionalKey(nonEmptyString.check(Schema.isMaxLength(500))),
  authenticationNamespaceId: Schema.optionalKey(AuthenticationNamespaceIdSchema),
  authMethod: Schema.Literals(['session', 'api_key', 'system', 'support_impersonation', 'oauth_connection']),
  connection: Schema.optionalKey(OAuthConnectionContextSchema),
  delegatedByPrincipalId: Schema.optionalKey(DelegatedByPrincipalIdSchema),
  impersonatedByPrincipalId: Schema.optionalKey(ImpersonatedByPrincipalIdSchema),
  legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
  principalId: PrincipalIdSchema,
  /**
   * Set by the Shell with `tenantContextOnly` for a session assertion issued for one named company-free Action:
   * Core then runs that Action and no other operation under it.
   */
  tenantActionKey: Schema.optionalKey(nonEmptyString.check(Schema.isMaxLength(300))),
  /** Set by the Shell: this assertion runs only operations that refuse a Legal Entity. */
  tenantContextOnly: Schema.optionalKey(Schema.Literal(true)),
  tenantId: TenantIdSchema,
  trustedStorefrontId: Schema.optionalKey(TrustedStorefrontIdSchema),
  trustedStorefrontResourceId: Schema.optionalKey(TrustedStorefrontResourceIdSchema),
});

type TrustedPrincipalContextFields = typeof TrustedPrincipalContextFieldsSchema.Type;
type PrincipalContextValidator = (context: TrustedPrincipalContextFields) => readonly Schema.FilterIssue[];

const issue = (message: string): readonly Schema.FilterIssue[] => [{ issue: message, path: ['authMethod'] }];

const validateApiKeyContext: PrincipalContextValidator = (context) =>
  context.authBindingId === undefined ||
  context.authContextRef === undefined ||
  context.impersonatedByPrincipalId !== undefined
    ? issue('api_key context requires a binding and safe key reference')
    : [];

const validateSessionContext: PrincipalContextValidator = (context) =>
  context.authBindingId === undefined ||
  context.authContextRef === undefined ||
  context.impersonatedByPrincipalId !== undefined
    ? issue('session context requires a binding and safe session reference')
    : [];

const validateSupportImpersonationContext: PrincipalContextValidator = (context) =>
  context.authBindingId === undefined ||
  context.authContextRef === undefined ||
  context.impersonatedByPrincipalId === undefined ||
  context.impersonatedByPrincipalId === context.principalId
    ? issue('support impersonation requires distinct effective and original principals')
    : [];

const validateSystemContext: PrincipalContextValidator = (context) =>
  context.authBindingId !== undefined ||
  context.authenticationNamespaceId !== undefined ||
  context.impersonatedByPrincipalId !== undefined ||
  context.legalEntityId !== undefined ||
  context.trustedStorefrontId !== undefined ||
  !/^job:[^:]{1,100}:run:[^:]{1,200}$/u.test(context.authContextRef ?? '')
    ? issue('system context requires only a safe job/run reference')
    : [];

const validateOAuthConnectionContext: PrincipalContextValidator = (context) =>
  context.authBindingId === undefined ||
  context.connection === undefined ||
  context.legalEntityId === undefined ||
  context.impersonatedByPrincipalId !== undefined ||
  context.authContextRef !== `oauth-grant:${context.connection.grantId}` ||
  context.delegatedByPrincipalId === context.principalId ||
  (context.connection.agentConnection !== undefined && context.delegatedByPrincipalId === undefined)
    ? issue(
        'oauth_connection context requires a binding, its grant reference, a legal entity and a distinct delegating principal; only an agent carries an agent connection',
      )
    : [];

const principalContextValidators = {
  api_key: validateApiKeyContext,
  oauth_connection: validateOAuthConnectionContext,
  session: validateSessionContext,
  support_impersonation: validateSupportImpersonationContext,
  system: validateSystemContext,
} satisfies Record<TrustedPrincipalContextFields['authMethod'], PrincipalContextValidator>;

export const TrustedPrincipalContextSchema = TrustedPrincipalContextFieldsSchema.check(
  Schema.makeFilter((context) => [
    ...principalContextValidators[context.authMethod](context),
    ...(context.authMethod !== 'oauth_connection' &&
    (context.connection !== undefined || context.delegatedByPrincipalId !== undefined)
      ? [{ issue: 'only oauth_connection contexts carry connection data', path: ['connection'] }]
      : []),
    ...(context.trustedStorefrontId !== undefined && context.legalEntityId === undefined
      ? [
          {
            issue: 'trusted Storefront context requires a legal entity',
            path: ['trustedStorefrontId'],
          },
        ]
      : []),
    ...(context.tenantContextOnly === true && context.legalEntityId !== undefined
      ? [{ issue: 'a Tenant-context-only principal carries no legal entity', path: ['tenantContextOnly'] }]
      : []),
    ...(context.tenantActionKey !== undefined && context.tenantContextOnly !== true
      ? [{ issue: 'a principal bound to an Action is Tenant-context-only', path: ['tenantActionKey'] }]
      : []),
    ...(context.trustedStorefrontResourceId !== undefined && context.trustedStorefrontId === undefined
      ? [
          {
            issue: 'a trusted Storefront registration requires its trusted Storefront',
            path: ['trustedStorefrontResourceId'],
          },
        ]
      : []),
  ]),
);

export type TrustedPrincipalContext = Schema.Schema.Type<typeof TrustedPrincipalContextSchema>;

/** Validates company scope without replacing the original admitted carrier. */
export const TrustedCompanyPrincipalContextSchema = Schema.Struct({
  ...TrustedPrincipalContextSchema.fields,
  legalEntityId: LegalEntityIdSchema.check(Schema.isUUID()),
}).check(
  Schema.makeFilter((context) =>
    Schema.is(TrustedPrincipalContextSchema)(context) ? undefined : 'A valid trusted company principal is required',
  ),
);
