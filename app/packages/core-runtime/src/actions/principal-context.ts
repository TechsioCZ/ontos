import { Schema } from 'effect';

import { decodedStringBrand, nonEmptyString } from './string-schemas.ts';

const uuid = Schema.String.check(Schema.isUUID());
const AuthBindingIdSchema = decodedStringBrand(uuid, 'AuthBindingId');
const AuthenticationNamespaceIdSchema = decodedStringBrand(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200), Schema.isTrimmed()),
  'AuthenticationNamespaceId',
);
const ImpersonatedByPrincipalIdSchema = decodedStringBrand(uuid, 'ImpersonatedByPrincipalId');
const LegalEntityIdSchema = decodedStringBrand(uuid, 'LegalEntityId');
const PrincipalIdSchema = decodedStringBrand(uuid, 'PrincipalId');
const TenantIdSchema = decodedStringBrand(uuid, 'TenantId');
const TrustedStorefrontIdSchema = decodedStringBrand(
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
  'TrustedStorefrontId',
);

const TrustedPrincipalContextFieldsSchema = Schema.Struct({
  authBindingId: Schema.optionalKey(AuthBindingIdSchema),
  authContextRef: Schema.optionalKey(nonEmptyString.check(Schema.isMaxLength(500))),
  authenticationNamespaceId: Schema.optionalKey(AuthenticationNamespaceIdSchema),
  authMethod: Schema.Literals(['session', 'api_key', 'system', 'support_impersonation', 'oauth_client']),
  impersonatedByPrincipalId: Schema.optionalKey(ImpersonatedByPrincipalIdSchema),
  legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
  principalId: PrincipalIdSchema,
  tenantId: TenantIdSchema,
  trustedStorefrontChannel: Schema.optionalKey(Schema.Literals(['B2B', 'B2C'])),
  trustedStorefrontId: Schema.optionalKey(TrustedStorefrontIdSchema),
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

const principalContextValidators = {
  api_key: validateApiKeyContext,
  oauth_client: (context) =>
    context.authBindingId === undefined ||
    context.authContextRef === undefined ||
    context.authenticationNamespaceId === undefined ||
    context.impersonatedByPrincipalId !== undefined
      ? issue('OAuth client context requires a non-human binding and safe client reference')
      : [],
  session: validateSessionContext,
  support_impersonation: validateSupportImpersonationContext,
  system: validateSystemContext,
} satisfies Record<TrustedPrincipalContextFields['authMethod'], PrincipalContextValidator>;

export const TrustedPrincipalContextSchema = TrustedPrincipalContextFieldsSchema.check(
  Schema.makeFilter((context) => [
    ...principalContextValidators[context.authMethod](context),
    ...(context.trustedStorefrontChannel !== undefined &&
    (context.authMethod !== 'oauth_client' || context.trustedStorefrontId === undefined)
      ? [
          {
            issue: 'trusted Storefront Channel requires an OAuth client and Storefront',
            path: ['trustedStorefrontChannel'],
          },
        ]
      : []),
    ...(context.authMethod === 'oauth_client' &&
    context.trustedStorefrontId !== undefined &&
    context.trustedStorefrontChannel === undefined
      ? [{ issue: 'OAuth client Storefront scope requires a Channel', path: ['trustedStorefrontChannel'] }]
      : []),
    ...(context.trustedStorefrontId !== undefined && context.legalEntityId === undefined
      ? [
          {
            issue: 'trusted Storefront context requires a legal entity',
            path: ['trustedStorefrontId'],
          },
        ]
      : []),
  ]),
);

export type TrustedPrincipalContext = Schema.Schema.Type<typeof TrustedPrincipalContextSchema>;
