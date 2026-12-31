import { outboxTopic as applicationChangedTopic } from '@app/storefront-registry-contracts/outbox/commerce-storefront-registry-storefront-application-changed-v1';
import type { OutboxPayload as ApplicationChangedPayload } from '@app/storefront-registry-contracts/outbox/commerce-storefront-registry-storefront-application-changed-v1';
import type { ActionHandlerContext, OutboxMessage, PersistenceFailure } from '@app/core-runtime';
import { trustedNow } from '@app/core-runtime';
import {
  STOREFRONT_HOST_NORMALIZER_VERSION,
  StorefrontHostSchema,
  normalizeStorefrontHost,
} from '@app/storefront-registry-contracts/storefront-host';
import { DateTime, Effect, Result, Schema } from 'effect';
import { StorefrontPublicPublicationChannelsSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import type { StorefrontApplicationCommandRejected } from '../../shared/action-contracts.ts';
import { StorefrontApplicationCommandRejected as CommandRejected } from '../../shared/action-contracts.ts';
import type { StorefrontClientBindingCommandRejected } from '../../shared/actions/storefront-client-binding.ts';
import { StorefrontClientBindingCommandRejected as BindingCommandRejected } from '../../shared/actions/storefront-client-binding.ts';
import type { StorefrontHostCommandRejected } from '../../shared/actions/storefront-host.ts';
import { StorefrontHostCommandRejected as HostCommandRejected } from '../../shared/actions/storefront-host.ts';
import { StorefrontApplicationResourceIdSchema } from '../../shared/resources/storefront-application.ts';
import type { StorefrontDispatchTimeCommandRejected } from '../../shared/actions/set-storefront-dispatch-time.ts';
import {
  SetStorefrontDispatchTimeResultSchema,
  StorefrontDispatchTimeCommandRejected as DispatchTimeCommandRejected,
} from '../../shared/actions/set-storefront-dispatch-time.ts';
import type { StorefrontApplicationRef } from '../../shared/resources/storefront-application.ts';
import { StorefrontAdministrationPersistenceUnavailable } from './storefront-administration-persistence-unavailable.ts';

export { StorefrontAdministrationPersistenceUnavailable } from './storefront-administration-persistence-unavailable.ts';

const applicationResourceType = 'commerce.storefront-registry.storefront-application';
export const MODULE_KEY = 'commerce.storefront-registry' as const;

export const StorefrontAdministrationAuditEvidenceSchema = Schema.Struct({
  changed: Schema.Boolean,
  enabledLanguageCount: Schema.optionalKey(Schema.Int),
  generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  languageCount: Schema.optionalKey(Schema.Int),
  operation: Schema.Literals(['REGISTER', 'REVISE']),
  /** The channels the requested revision publishes to anyone; empty publishes none. */
  publicPublicationChannels: StorefrontPublicPublicationChannelsSchema,
  reason: Schema.String,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});

export const StorefrontClientBindingAuditEvidenceSchema = Schema.Struct({
  changed: Schema.Boolean,
  operation: Schema.Literals(['BIND_CLIENT', 'REVOKE_CLIENT']),
  reason: Schema.String,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});

/** What a host command leaves in the audit trail: the host itself is business data, never a credential. */
export const StorefrontHostAuditEvidenceSchema = Schema.Struct({
  changed: Schema.Boolean,
  host: Schema.String,
  operation: Schema.Literals(['CLAIM_HOST', 'RELEASE_HOST', 'TRANSFER_HOST']),
  reason: Schema.String,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export const storefrontRecordedAt = trustedNow.pipe(Effect.orDie, Effect.map(DateTime.formatIso));

export const storefrontApplicationRef = (tenantId: string, resourceId: string): StorefrontApplicationRef => ({
  moduleId: MODULE_KEY,
  resourceId,
  resourceType: applicationResourceType,
  tenantId,
});

export const rejectStorefrontCommand = (
  code: StorefrontApplicationCommandRejected['code'],
  reason: string,
): Effect.Effect<never, StorefrontApplicationCommandRejected> => Effect.fail(new CommandRejected({ code, reason }));

export const rejectStorefrontClientBindingCommand = (
  code: StorefrontClientBindingCommandRejected['code'],
  reason: string,
): Effect.Effect<never, StorefrontClientBindingCommandRejected> =>
  Effect.fail(new BindingCommandRejected({ code, reason }));

export const rejectStorefrontHostCommand = (
  code: StorefrontHostCommandRejected['code'],
  reason: string,
): Effect.Effect<never, StorefrontHostCommandRejected> => Effect.fail(new HostCommandRejected({ code, reason }));

/**
 * The one spelling of a stated host, by the normalizer a request resolution uses. A host that is no public hostname is
 * refused by its rule, never by echoing the input.
 */
export const normalizedStorefrontHost = (stated: string) =>
  Result.match(normalizeStorefrontHost(stated), {
    onFailure: ({ reason }) =>
      rejectStorefrontHostCommand('host_invalid', `The host is not a public hostname (${reason})`),
    onSuccess: (host) => Effect.succeed({ host, hostNormalizerVersion: STOREFRONT_HOST_NORMALIZER_VERSION }),
  });

/** What a dispatch-time command leaves in the audit trail; `null` days is a withdrawn statement. */
export const StorefrontDispatchTimeAuditEvidenceSchema = Schema.Struct({
  changed: Schema.Boolean,
  dispatchDays: SetStorefrontDispatchTimeResultSchema.fields.dispatchDays,
  operation: Schema.Literal('SET_DISPATCH_TIME'),
  reason: Schema.String,
  variantId: SetStorefrontDispatchTimeResultSchema.fields.variantId,
});

export const rejectStorefrontDispatchTimeCommand = (
  code: StorefrontDispatchTimeCommandRejected['code'],
  reason: string,
): Effect.Effect<never, StorefrontDispatchTimeCommandRejected> =>
  Effect.fail(new DispatchTimeCommandRejected({ code, reason }));
/** Handler-boundary translation: the persistence cause stays on the PersistenceFailure, never on the contract error. */
export const administrationPersistenceUnavailable = ({
  reason,
}: PersistenceFailure): Effect.Effect<never, StorefrontAdministrationPersistenceUnavailable> =>
  Effect.fail(
    new StorefrontAdministrationPersistenceUnavailable({
      code: 'storefront_administration_persistence_unavailable',
      reason,
    }),
  );

export const storefrontDataAccessEvidence = (operation: string, resourceId: string) => ({
  accessKind: 'read' as const,
  queryHash: `storefront-administration:${operation}:${resourceId}`,
  resultCount: 1,
  servingModuleKey: MODULE_KEY,
  targetModuleKey: MODULE_KEY,
  targetResourceId: resourceId,
  targetResourceType: applicationResourceType,
});

export const storefrontOutboxMessage = (topic: string, payloadJson: OutboxMessage['payloadJson']): OutboxMessage => ({
  payloadJson,
  producerModuleKey: MODULE_KEY,
  topic,
});

const applicationChanged: ApplicationChangedPayload = { changed: true };
/** The keyless notice Commerce Search observes to re-read slice plans that rest on a storefront application. */
export const storefrontApplicationChangedMessage = storefrontOutboxMessage(applicationChangedTopic, applicationChanged);

const hostChanged = 'commerce.storefront-registry.storefront-host-changed.v1';
export const hostDomainEvents = {
  [hostChanged]: Schema.Struct({
    host: StorefrontHostSchema,
    revision: Schema.Int,
    state: Schema.Literals(['CURRENT', 'RELEASED']),
    storefrontApplicationId: StorefrontApplicationResourceIdSchema,
  }),
} as const;

export const notifyHostChange = Effect.fn('StorefrontHost.notify')(function* notify(
  context: Pick<ActionHandlerContext<typeof hostDomainEvents, unknown>, 'addDomainEvent' | 'addOutboxMessage'>,
  payloadJson: (typeof hostDomainEvents)[typeof hostChanged]['Type'],
) {
  const event = yield* context.addDomainEvent({
    eventType: hostChanged,
    payloadJson,
    producerModuleKey: MODULE_KEY,
    subjectModuleKey: MODULE_KEY,
    subjectResourceId: payloadJson.storefrontApplicationId,
    subjectResourceType: applicationResourceType,
  });
  yield* context.addOutboxMessage(event, storefrontOutboxMessage(hostChanged, payloadJson));
});
