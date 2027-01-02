// Narrow registered Actions supply authority. This guard keeps the existing human-only protocol.
import { Config, Effect, Predicate, Schema } from 'effect';
import type { TrustedPrincipalContext } from '@app/core-runtime';
import type { AccessDecision } from '@app/core-runtime/access/decision/contract';
import { MerchandisePermissionDenied } from '../errors/merchandise-permission-denied.ts';

export const PrincipalKindSchema = Schema.Literals(['human', 'non_human']);
export type PrincipalKind = typeof PrincipalKindSchema.Type;

/** Approving or reverting AI changes stays with people in the app: a connected MCP client never runs these. */
const AI_DECISION_COMMANDS: ReadonlySet<string> = new Set(['AiDecideChanges', 'AiRevertBatch']);

/**
 * Interactive sessions, support impersonation and an MCP connection acting as the person itself are human. A
 * connection acting for an AI agent (`delegatedByPrincipalId` set), API keys and system jobs are not.
 */
export const principalKindOf = (
  authMethod: TrustedPrincipalContext['authMethod'],
  delegatedByPrincipalId?: string,
  commandTag?: string,
): PrincipalKind =>
  authMethod === 'session' ||
  authMethod === 'support_impersonation' ||
  (authMethod === 'oauth_connection' &&
    delegatedByPrincipalId === undefined &&
    !AI_DECISION_COMMANDS.has(commandTag ?? ''))
    ? 'human'
    : 'non_human';

/** Commands reserved for human users; non-human principals (API keys, system jobs) are rejected. */
export const nonHumanForbiddenCommands: ReadonlySet<string> = new Set([
  'BulkUpdateProducts',
  'ChangePrice',
  // Product photos are chosen and arranged by people.
  'ChangeProductImages',
  'EditOrder',
  'LinkOrderCustomer',
  'RemoveDemoOrder',
  'ResetDemoData',
  'ArchiveProduct',
  'RestoreProduct',
  // Undoing a Symmy link is a person's decision in the product editor; no key, job or agent sends it.
  'SetSymmyLink',
  'CreateCategory',
  'UpdateCategory',
  'DeleteCategory',
  'ConfigureFeed',
  'ConfigureFeedSettings',
  'RequestFeedRun',
  'ConfigureStorefrontCatalog',
  // Market price lists and bulk market assortment change money and the whole offer of a market.
  'ConfigureMarket',
  'RemoveMarket',
  'SetMarketProductOffers',
  // AI level C: an agent may only propose; a person approves or reverts in the app.
  'AiDecideChanges',
  'AiRevertBatch',
]);
/**
 * Commands only the storefront relay sends (its BFF through the edge, a non-human principal): settling a storefront
 * submission fences an id a shopper's browser holds, and opening a payment answers an order to the shopper who proves
 * it, so no staff session may send them. Only the storefront that built a feed knows how the run ended.
 */
const storefrontRelayCommands: ReadonlySet<string> = new Set([
  'SaveCustomerCarts',
  'AbandonStorefrontSubmission',
  'StartStorefrontPayment',
  'ChangeStorefrontPayment',
  'SubmitStorefrontWithdrawal',
  'RecordFeedRun',
]);

/** Commands only the source-catalog import Action runs; they write server-owned provenance, so no person sends them. */
const forbidsCommand = (commandTag: string): boolean => nonHumanForbiddenCommands.has(commandTag);

export const assertCommandAllowed = (
  principalKind: PrincipalKind,
  commandTag: string,
): Effect.Effect<void, MerchandisePermissionDenied> => {
  if (principalKind === 'human' && storefrontRelayCommands.has(commandTag)) {
    return Effect.fail(
      new MerchandisePermissionDenied({
        code: 'merchandise_permission_denied',
        reason: `Merchandise command ${commandTag} is reserved for the storefront relay`,
      }),
    );
  }
  return principalKind === 'human' || !forbidsCommand(commandTag)
    ? Effect.void
    : Effect.fail(
        new MerchandisePermissionDenied({
          code: 'merchandise_permission_denied',
          reason: `Merchandise command ${commandTag} is reserved for human users`,
        }),
      );
};

/** The e-shop demo company (Kavárna Doma). Its non-human principal is the storefront BFF key. */
export const AKROS_LEGAL_ENTITY_ID = '71000000-0000-4000-8000-000000000024';
export const AKROS_PLAYGROUND_LEGAL_ENTITY_ID = 'c0c78a3e-6e2a-57e0-9d0d-86253499fee7';
export const ESHOP_LEGAL_ENTITY_ID = '71000000-0000-4000-8000-000000000023';
export const akrosCutAvailability = Effect.fn('Merchandise.akrosCutAvailability')(function* akrosCutAvailability(
  legalEntityId: string,
) {
  const environment = yield* Config.String('ULTRAMODERN_DEPLOYMENT_ENVIRONMENT').pipe(Effect.orElseSucceed(() => ''));
  const enabled = (yield* Config.String('ONTOS_AKROS_CUT_TO_LENGTH').pipe(Effect.orElseSucceed(() => ''))) === 'true';
  const configuredCompany = enabled
    ? (yield* Config.String('ONTOS_AKROS_CUT_TO_LENGTH_LEGAL_ENTITY_ID').pipe(Effect.orElseSucceed(() => ''))).trim()
    : '';
  const canConfirmWholeBars =
    legalEntityId === AKROS_PLAYGROUND_LEGAL_ENTITY_ID ||
    (legalEntityId === AKROS_LEGAL_ENTITY_ID && environment === 'development') ||
    (configuredCompany !== '' && legalEntityId === configuredCompany);
  return { canConfirmWholeBars, cutToLengthEnabled: canConfirmWholeBars && enabled, environment };
});

export const isAkrosCompany = (id: string | undefined) =>
  id === AKROS_LEGAL_ENTITY_ID || id === AKROS_PLAYGROUND_LEGAL_ENTITY_ID;

/**
 * Whether Core admitted this caller as the registered Storefront BFF: through the edge actor or through its existing
 * workload binding, registered for this company. Pass the decision of a carrier whose one workload is the
 * storefront's (`recordsCarrier`, `placeStorefrontOrderCarrier`). People, MCP connections, agents and every other key
 * are admitted by their own grants instead, so neither the credential kind nor the company ever decides it.
 */
export const isStorefrontAdmission = (decision: Pick<AccessDecision, 'outcome' | 'reasons'>): boolean =>
  decision.outcome === 'ALLOWED' &&
  decision.reasons.some(({ code }) => code === 'allow.workload' || code === 'allow.actor_identity');

/**
 * Wraps the apply-command handler: the guard runs before any state is loaded. The Storefront BFF needs no command
 * guard of its own: Core admits its workload only on `place-storefront-order`, whose payload is the storefront order
 * lifecycle (placing an order or recording a confirmed hosted payment outcome).
 */
export const withCommandGuard =
  <
    Payload extends { readonly command: { readonly _tag: string } },
    Context extends {
      readonly scope: Pick<TrustedPrincipalContext, 'authMethod' | 'delegatedByPrincipalId'>;
    },
    Success,
    Failure,
    Requirements,
  >(
    handler: (payload: Payload, context: Context) => Effect.Effect<Success, Failure, Requirements>,
  ) =>
  (payload: Payload, context: Context): Effect.Effect<Success, Failure | MerchandisePermissionDenied, Requirements> =>
    (Predicate.isTagged(payload.command, 'UpsertSourceProduct') ||
    Predicate.isTagged(payload.command, 'UpsertSourceProducts') ||
    Predicate.isTagged(payload.command, 'ImportNativeRows') ||
    Predicate.isTagged(payload.command, 'UpdateNativeProduct')
      ? Effect.fail(
          new MerchandisePermissionDenied({
            code: 'merchandise_permission_denied',
            reason: `Merchandise command ${payload.command._tag} is reserved for the source-catalog import`,
          }),
        )
      : assertCommandAllowed(
          principalKindOf(context.scope.authMethod, context.scope.delegatedByPrincipalId, payload.command._tag),
          payload.command._tag,
        )
    ).pipe(Effect.flatMap(() => handler(payload, context)));
