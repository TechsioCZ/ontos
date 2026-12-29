import { Effect, Schema } from 'effect';

import { GatewayContextResponseSchema } from '../../../../packages/shared-contracts/src/gateway-context.ts';
import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';
import type { AccessAdminCase } from './access-admin-real-gate-fixture.ts';
import { verifyStorefrontExchange } from './storefront-operation.ts';

/*
 * The owner-Action kit of the composed world (E29 #1906, lane B): the world's facts are written by calling the owners' own
 * Actions through the Shell as a staff member of the Tenant, never by a SQL write or an owner's test persistence. One
 * staff Principal holds, per owner, exactly the capabilities of the Actions the world calls (taken from the published
 * authorization catalog, with the field groups of each), once in the Tenant context for the Actions that forbid a Legal
 * Entity and once in the seller company for the ones that require it. Each call asks the Shell for its own gateway
 * context (an assertion is redeemed once) and posts the body to `/<module>/actions/<action>`.
 */

const { apiPrefix } = shellAuthenticationApiContract;
const GatewayContextSchema = Schema.fromJsonString(GatewayContextResponseSchema);
const correlationId = 'owner-actions-seed';
const ActionResultSchema = Schema.fromJsonString(Schema.JsonObject);

export class OwnerActionFailure extends Schema.TaggedError<OwnerActionFailure>()('OwnerActionFailure', {
  reason: Schema.String,
}) {}

/** What a seed needs of the running world: where the Shell is, which composition it serves, and the staff credential. */
export interface OwnerActionStaff {
  readonly compositionRevision: string;
  readonly secret: string;
  /** The staff member's signed-in Shell session, for the Actions whose owner accepts only a session (`via: 'session'`). */
  readonly session?: OwnerActionSession | undefined;
  readonly shellOrigin: string;
}

/** A staff session the Shell's own sign-in answered: its cookie and the origin it signed in from. */
export interface OwnerActionSession {
  readonly cookie: string;
  readonly origin: string;
}

const uuid = () => globalThis.crypto.randomUUID();

const post = (url: string, init: RequestInit) =>
  Effect.promise(async () => {
    const request = new Request(url, init);
    const response = await fetch(request);
    const text = await response.text();
    verifyStorefrontExchange(request, response, text);
    return { status: response.status, text };
  });

/** An Action by its owner's module key and slug, `commerce.catalog/create-product`: slugs repeat between owners. */
type QualifiedAction = `${string}/${string}`;

/** The access keys an Action's role needs: its own declaration and the field groups it writes. */
export const capabilitiesOf = (accessCase: Pick<AccessAdminCase, 'catalog'>, actions: readonly QualifiedAction[]) => {
  const keys = new Set<string>();
  const wanted = new Set<string>(actions);
  for (const module of accessCase.catalog) {
    for (const { accessDeclaration, accessFieldGroups = [], entrypoint } of module.descriptors) {
      const slug = entrypoint.entrypointKey.split('.').at(-1) ?? '';
      if (
        entrypoint.role === 'action' &&
        accessDeclaration !== undefined &&
        wanted.has(`${entrypoint.moduleKey}/${slug}`)
      ) {
        keys.add(accessDeclaration.key);
        for (const group of accessFieldGroups) {
          keys.add(group.key);
        }
      }
    }
  }
  return [...keys];
};

const catalogActions: readonly QualifiedAction[] = [
  'commerce.catalog/add-product-category-assignment',
  'commerce.catalog/confirm-variant-combination',
  'commerce.catalog/create-attribute-definition',
  'commerce.catalog/create-product',
  'commerce.catalog/create-product-category',
  'commerce.catalog/create-product-type',
  'commerce.catalog/create-product-unit',
  'commerce.catalog/govern-product-attribute-applicability',
  'commerce.catalog/govern-variant-allowed-values',
  'commerce.catalog/govern-variant-axes',
  'commerce.catalog/set-product-localized-facts',
  'commerce.catalog/set-product-supplementary-facts',
  'commerce.catalog/set-product-type',
  'commerce.catalog/set-product-unit-target-divisibility',
  'commerce.catalog/set-variant-attribute-override',
  'commerce.catalog/update-product',
];

/**
 * Every Action the composed world's seeds call that runs in the Tenant context (the owner forbids a Legal Entity;
 * Registry's accept either and are called in the Tenant context).
 */
export const tenantContextActions: readonly QualifiedAction[] = [
  'commerce.cart/initialize-population-authority',
  'commerce.promotion/provision-voucher',
  'commerce.promotion/publish-promotion',
  'commerce.promotion/set-cart-ranking',
  ...catalogActions,
  'commerce.assortment/create-rule',
  'commerce.pricing/set-supported-currencies',
  'commerce.storefront-registry/register-storefront-application',
  'commerce.storefront-registry/register-storefront-client-binding',
];
/** The Actions that require the seller company. */
export const sellerCompanyActions: readonly QualifiedAction[] = [
  'commerce.assortment/create-applicability-binding',
  'commerce.promotion/create-promotion-draft',
  'commerce.customer-context/administer-commerce-quantity-rule',
  'commerce.customer-context/administer-purchase-currency-policy',
  'commerce.market-catalog/associate-storefront',
  'commerce.market-catalog/create-market',
  'commerce.pricing/define-price',
  'commerce.pricing/manage-external-price-source-policy',
  'commerce.tax/create-tax-rule',
  'commerce.tax/declare-seller-vat-regime',
];

/** The staff Principal's two roles: the Tenant context and the seller company. Idempotent per staff persona and company. */
export const assignStaffRoles = Effect.fn('OwnerActions.assignStaffRoles')(function* assignStaffRoles(
  accessCase: AccessAdminCase,
  sellerCompanyIds: readonly string[],
) {
  yield* accessCase.assignRole({
    capabilityKeys: capabilitiesOf(accessCase, tenantContextActions),
    persona: 'member',
  });
  for (const legalEntityId of sellerCompanyIds) {
    yield* accessCase.assignRole({
      capabilityKeys: capabilitiesOf(accessCase, sellerCompanyActions),
      legalEntityId,
      persona: 'member',
    });
  }
});

export interface OwnerActionCall {
  readonly action: string;
  readonly body: object;
  readonly idempotencyKey?: string | undefined;
  /** The seller company of an Action that requires one. */
  readonly legalEntityId?: string | undefined;
  readonly module: string;
  /**
   * The Action runs as the staff member's signed-in session, in the seller company, instead of the API key: its gateway
   * context is the Shell's session one. (A session's Tenant-context assertion is bound to its one Action and the Shell never
   * delegates it, so an Action whose owner proves the Product Current for the staff member runs by the API key.)
   */
  readonly via?: 'session' | undefined;
}

/** The gateway context of one call: the session's or the API key's. */
const gatewayContextOf = (staff: OwnerActionStaff, call: OwnerActionCall) => {
  const body = {
    audience: call.module,
    compositionRevision: staff.compositionRevision,
    legalEntityId: call.legalEntityId,
  };
  if (call.via !== 'session') {
    return post(`${staff.shellOrigin}${apiPrefix}/auth/api-key/gateway-context`, {
      // `JSON.stringify` leaves an absent company out.
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json', 'x-api-key': staff.secret },
      method: 'POST',
    });
  }
  const { session } = staff;
  if (session === undefined || call.legalEntityId === undefined) {
    return Effect.fail(new OwnerActionFailure({ reason: `${call.module}/${call.action} needs the staff session` }));
  }
  return post(`${staff.shellOrigin}${apiPrefix}/auth/gateway-context`, {
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', cookie: session.cookie, origin: session.origin },
    method: 'POST',
  });
};

/** One owner Action as the staff member; the raw answer, whatever its status. */
export const ownerActionRaw = Effect.fn('OwnerActions.raw')(function* ownerActionRaw(
  staff: OwnerActionStaff,
  call: OwnerActionCall,
) {
  const context = yield* gatewayContextOf(staff, call);
  if (context.status !== 200) {
    return yield* new OwnerActionFailure({
      reason: `gateway context of ${call.module}/${call.action} answered ${context.status}: ${context.text.slice(0, 400)}`,
    });
  }
  const { apiBaseUrl, token } = yield* Schema.decodeUnknownEffect(GatewayContextSchema)(context.text).pipe(
    Effect.mapError((failure) => new OwnerActionFailure({ reason: `gateway context unreadable: ${String(failure)}` })),
  );
  return yield* post(`${staff.shellOrigin}${apiBaseUrl}/${call.module}/actions/${call.action}`, {
    body: JSON.stringify(call.body),
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      'idempotency-key': call.idempotencyKey ?? uuid(),
      'x-correlation-id': correlationId,
      'x-ontos-composition-revision': staff.compositionRevision,
    },
    method: 'POST',
  });
});

/** One owner Action that must be accepted: its result parsed, or a failure naming the owner's own answer. */
export const ownerAction = Effect.fn('OwnerActions.call')(function* ownerAction(
  staff: OwnerActionStaff,
  call: OwnerActionCall,
) {
  const answer = yield* ownerActionRaw(staff, call);
  if (answer.status !== 200) {
    return yield* new OwnerActionFailure({
      reason: `${call.module}/${call.action} answered ${answer.status}: ${answer.text.slice(0, 1500)}`,
    });
  }
  return yield* Schema.decodeUnknownEffect(ActionResultSchema)(answer.text).pipe(
    Effect.mapError(() => new OwnerActionFailure({ reason: `${call.module}/${call.action} answered unreadable text` })),
  );
});

const ResourceRefSchema = Schema.Struct({ resourceId: Schema.String.pipe(Schema.brand('SeedResourceId')) });

/** The id in a resource reference of an Action result, or a failure when it names none. */
export const resourceIdOf = (value: Schema.Json | undefined, label: string) =>
  Schema.decodeUnknownEffect(ResourceRefSchema)(value).pipe(
    Effect.map(({ resourceId }) => resourceId),
    Effect.mapError(() => new OwnerActionFailure({ reason: `${label} states no resource id` })),
  );
