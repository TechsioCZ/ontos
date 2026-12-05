import { COUNTERPARTY_INVITATION_COMMUNICATION as INVITATION } from '@app/counterparty-invitation-contracts/counterparty-invitation-communication';
import { Effect, Layer } from 'effect';

import { ProtectedRelease } from '../domain/handoff/protected-release.ts';
import { SourceOccurrenceAuthority } from '../domain/intake/source-authority.ts';
import { RecipientCurrentGate } from '../domain/recipient/current-gate.ts';
import {
  invitationProtectedReleaseOver,
  invitationRecipientCurrentGateOver,
  invitationSourceOccurrenceAuthorityOver,
} from './counterparty-invitation-owner.ts';
import type {
  CounterpartyInvitationAssessmentTransport,
  CounterpartyInvitationReleaseTransport,
} from './counterparty-invitation-owner.ts';
import {
  portalAuthProtectedReleaseOver,
  portalAuthRecipientCurrentGateOver,
  portalAuthSourceOccurrenceAuthorityOver,
} from './portal-auth-owner.ts';
import type {
  PortalAuthOwnerSettings,
  PortalAuthOwnerTransport,
  PortalAuthReleaseTransport,
} from './portal-auth-owner.ts';

/**
 * The source owner ports of every approved type. One module can own several types (the Portal Auth e-mails and the
 * Counterparty invitation are both Customer Context's), so the owner is chosen by the request's PURPOSE within its source
 * module, never by the module alone: the wrong owner would be asked and answer that it knows no such occurrence, which
 * the intake stores for good. A request neither owner answers stays an unavailable owner.
 */

const isInvitation = (sourceModule: string, purpose: string) =>
  sourceModule === INVITATION.sourceModule && purpose === INVITATION.purpose;

/** The form of a transport a composition did not supply: the owner could not be asked, never an answer. */
const unsuppliedInvitationAssessment: CounterpartyInvitationAssessmentTransport = () => Effect.fail({ status: 503 });
const unsuppliedInvitationRelease: CounterpartyInvitationReleaseTransport = () => Effect.fail({ status: 503 });

export const sourceOwnerPortsOver = (
  settings: PortalAuthOwnerSettings,
  transports: {
    readonly invitation?: CounterpartyInvitationAssessmentTransport | undefined;
    readonly portalAuth: PortalAuthOwnerTransport;
  },
) => {
  const portalAuth = {
    gate: portalAuthRecipientCurrentGateOver(settings, transports.portalAuth),
    source: portalAuthSourceOccurrenceAuthorityOver(settings, transports.portalAuth),
  };
  const assessment = transports.invitation ?? unsuppliedInvitationAssessment;
  const invitation = {
    gate: invitationRecipientCurrentGateOver(settings, assessment),
    source: invitationSourceOccurrenceAuthorityOver(settings, assessment),
  };
  return Layer.mergeAll(
    Layer.succeed(SourceOccurrenceAuthority, {
      read: (request) =>
        (isInvitation(request.source.moduleKey, request.purpose) ? invitation : portalAuth).source.read(request),
    }),
    Layer.succeed(RecipientCurrentGate, {
      check: (query) => (isInvitation(query.sourceModule, query.purpose) ? invitation : portalAuth).gate.check(query),
      checkTimeout: settings.checkTimeout,
    }),
  );
};

export const sourceProtectedReleaseLayer = (
  settings: PortalAuthOwnerSettings,
  transports: {
    readonly invitation?: CounterpartyInvitationReleaseTransport | undefined;
    readonly portalAuth: PortalAuthReleaseTransport;
  },
) => {
  const portalAuth = portalAuthProtectedReleaseOver(settings, transports.portalAuth);
  const invitation = invitationProtectedReleaseOver(settings, transports.invitation ?? unsuppliedInvitationRelease);
  return Layer.succeed(ProtectedRelease, {
    release: (request) =>
      (isInvitation(request.sourceModule, request.purpose) ? invitation : portalAuth).release(request),
  });
};
