import { Effect, Layer } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { productionCatalogLayer } from '../domain/intake/message-type-catalog.ts';
import { notEstablishedRecipientLanguageLayer } from '../domain/intake/recipient-language.ts';
import { sourceDeclaredProcessingScopeLayer } from '../domain/intake/scope-declaration.ts';
import { unavailableAntiResurrectionProtectionsLayer } from '../domain/retention/anti-resurrection-protections.ts';
import { unavailableDocumentLinkOwnerLayer } from '../domain/documents/document-owner.ts';
import {
  catalogDocumentOwnerLayer,
  catalogDocumentOwnerTransportLive,
} from '../integrations/catalog-document-owner.ts';
import type { CatalogDocumentOwnerTransport } from '../integrations/catalog-document-owner.ts';
import {
  invitationAssessmentTransportLive,
  invitationReleaseTransportLive,
} from '../integrations/counterparty-invitation-owner.ts';
import type {
  CounterpartyInvitationAssessmentTransport,
  CounterpartyInvitationReleaseTransport,
} from '../integrations/counterparty-invitation-owner.ts';
import { counterpartySourceScopeVisibilityLive } from '../integrations/counterparty-history-visibility.ts';
import { messageHandoffRequesterLive } from '../integrations/handoff-relay.ts';
import { portalAuthOwnerTransportLive, portalAuthReleaseTransportLive } from '../integrations/portal-auth-owner.ts';
import type { PortalAuthOwnerTransport, PortalAuthReleaseTransport } from '../integrations/portal-auth-owner.ts';
import {
  privacyOwnerTransportLive,
  privacyProcessingEligibilityGateOver,
} from '../integrations/privacy-eligibility-gate.ts';
import type { PrivacyOwnerTransport } from '../integrations/privacy-eligibility-gate.ts';
import { resendMessageHandoffLayerFrom } from '../integrations/resend/resend-submission.service.ts';
import { sourceOwnerPortsOver, sourceProtectedReleaseLayer } from '../integrations/source-owner-ports.ts';

/**
 * Deadline of one Current-gate check. The domain has no default on purpose: a check that cannot be bounded cannot be wired, and
 * a check past this deadline fails closed as an unavailable owner. The number is a platform guard so that a hung owner call
 * cannot hang a decision; no owner approved it (open question for the Core owner).
 */
const GATE_CHECK_TIMEOUT = '10 seconds';

/** How each owner is reached; the only thing a composition replaces, never what is asked or how an answer is read. */
export interface CommunicationsOwnerTransports {
  /** Catalog, the one document owner that publishes its decision (#1791); without it that owner is unavailable. */
  readonly catalogDocument?: CatalogDocumentOwnerTransport | undefined;
  /** The invitation owner's assessment (#1405); without it that owner is unavailable. */
  readonly invitation?: CounterpartyInvitationAssessmentTransport | undefined;
  readonly portalAuth: PortalAuthOwnerTransport;
  readonly privacy: PrivacyOwnerTransport;
}

/**
 * Every owner port of the decision, over given transports to the owners. The ports are real: the catalog approves the three
 * Portal Auth types and the Counterparty invitation, each ask of Auth, the invitation owner and Privacy is made again with
 * fresh authority (never remembered), and every port no owner has published yet stays the EXPLICIT fail-closed form, so
 * nothing is ever decided or allowed by default or by a missing adapter:
 * - no owner publishes a trusted recipient language, so none is established and the default `cs` applies;
 * - Portal Auth and the invitation owner state the current occurrence and recipient endpoint of their own types through
 *   their published Reads, chosen by the request's purpose; a source with no adapter is an unavailable owner;
 * - a Privacy scope is only what the source published on the recipient (#1752: intended use and subject locator); without
 *   it a recipient has no scope and is stopped as an unresolved Privacy context;
 * - Catalog alone publishes the decision about its documents, with the link the recipient opens (#1791); a document of any
 *   other module has no owner adapter and is unavailable;
 * - Privacy publishes no protection store for Communications yet, so every Anti-Resurrection question is unavailable and the
 *   guard refuses (a path that re-materializes removed content must ask it; none exists today).
 */
export const communicationsOwnerPortsOver = (transports: CommunicationsOwnerTransports) =>
  Layer.mergeAll(
    productionCatalogLayer,
    notEstablishedRecipientLanguageLayer,
    sourceOwnerPortsOver(
      { checkTimeout: GATE_CHECK_TIMEOUT },
      { invitation: transports.invitation, portalAuth: transports.portalAuth },
    ),
    sourceDeclaredProcessingScopeLayer,
    privacyProcessingEligibilityGateOver({ checkTimeout: GATE_CHECK_TIMEOUT }, transports.privacy),
    transports.catalogDocument === undefined
      ? unavailableDocumentLinkOwnerLayer
      : catalogDocumentOwnerLayer({ checkTimeout: GATE_CHECK_TIMEOUT }, transports.catalogDocument),
    unavailableAntiResurrectionProtectionsLayer,
  );

/** The production composition: both owners are reached through their published Reads with a fresh delegated assertion per ask. */
export const communicationsProductionOwnerPortsLive = Layer.unwrap(
  Effect.gen(function* productionOwnerPorts() {
    const crypto = yield* SecureRandom.SecureRandom;
    return communicationsOwnerPortsOver({
      catalogDocument: catalogDocumentOwnerTransportLive(crypto),
      invitation: invitationAssessmentTransportLive(crypto),
      portalAuth: portalAuthOwnerTransportLive(crypto),
      privacy: privacyOwnerTransportLive(crypto),
    });
  }),
);

/**
 * The protected release over given transports, bounded by the same deadline as every owner check. Portal Auth and the
 * invitation owner release through their published Reads, chosen by the request's purpose; any other source cannot.
 */
export const communicationsProtectedReleaseOver = (
  portalAuth: PortalAuthReleaseTransport,
  invitation?: CounterpartyInvitationReleaseTransport,
) => sourceProtectedReleaseLayer({ checkTimeout: GATE_CHECK_TIMEOUT }, { invitation, portalAuth });

const productionProtectedReleaseLive = Layer.unwrap(
  Effect.gen(function* productionProtectedRelease() {
    const crypto = yield* SecureRandom.SecureRandom;
    return communicationsProtectedReleaseOver(
      portalAuthReleaseTransportLive(crypto),
      invitationReleaseTransportLive(crypto),
    );
  }),
);

/**
 * The ports of the worker host: the same decision ports (each asked again, never remembered) plus the protected release,
 * the Messaging Adapter (#1619) and the handoff relay's transport (#1618). The adapter reads the deployment's provider
 * variables over the host's HTTP client: without them every handoff is a proven non-submission
 * (`NOT_ATTEMPTED/NO_ADAPTER_CONFIGURED`), and a broken value stops no host and sends nothing.
 */
export const communicationsWorkerOwnerPortsFrom = (providerEnvironment?: Readonly<Record<string, string>>) =>
  Layer.mergeAll(
    communicationsProductionOwnerPortsLive,
    productionProtectedReleaseLive,
    resendMessageHandoffLayerFrom(providerEnvironment),
    messageHandoffRequesterLive,
  );

/** The deployed worker: the adapter reads the process environment. */
export const communicationsWorkerOwnerPortsLive = communicationsWorkerOwnerPortsFrom();

/**
 * The owner port of the public history Reads (#1405 AC-09, HR-42). Customer Context publishes whether the reading person may
 * see a Counterparty scope, the scope of a company-scoped invitation message; it is asked as that person at every Read and
 * bounded by the same deadline as every owner check. Any other source-owned scope (a profile, a foreign Storefront) has no
 * owner Read and stays refused as not composed instead of being shown on a guess; a Tenant or Legal Entity history needs no
 * source owner.
 */
export const communicationsHistoryReadPortsLive = counterpartySourceScopeVisibilityLive({
  checkTimeout: GATE_CHECK_TIMEOUT,
});
