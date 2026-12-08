import { Schema } from 'effect';

import { MarketingCommunicationChannelSchema } from './privacy-marketing-consent.ts';
import type { MarketingCommunicationChannel } from './privacy-marketing-consent.ts';
import type { ConsentScope } from './privacy-consent-scope.ts';
import type { PrivacyNoticeVersion } from './privacy-notice-version.ts';

/*
 * A marketing Consent Notice: the one text a shop shows every customer before they give marketing Consent on one
 * channel, for one Purpose Version of one controller (#332, #1412). Unlike a Notice addressed to one Privacy Subject, it
 * names no Subject and no Consent scope; the Notice Provision recorded when a customer gives Consent after seeing it
 * binds it to their Subject and scope.
 *
 * Its applicability is closed: exactly one controller, Purpose, Purpose Version and channel fact, and nothing else. A
 * further condition (a jurisdiction, a site, a recipient) cannot be verified when a customer gives Consent, so a Notice
 * stating one is not a marketing Consent Notice.
 */
export const MARKETING_CONSENT_NOTICE_OPERATION = 'MARKETING_CONSENT_OFFER';

export interface MarketingConsentNoticeFacts {
  readonly channel: MarketingCommunicationChannel;
  readonly controllerRef: string;
  readonly purposeId: string;
  readonly purposeVersionId: string;
}

const closedDimensions = ['CHANNEL', 'CONTROLLER_SCOPE', 'PROCESSING_PURPOSE', 'PROCESSING_PURPOSE_VERSION'] as const;
const isChannel = Schema.is(MarketingCommunicationChannelSchema);

/** The facts of a marketing Consent Notice, or nothing when the Notice is not one. */
export const marketingConsentNoticeFacts = (notice: PrivacyNoticeVersion): MarketingConsentNoticeFacts | undefined => {
  const { facts, operation } = notice.applicableScope;
  if (operation !== MARKETING_CONSENT_NOTICE_OPERATION || facts.length !== closedDimensions.length) {
    return undefined;
  }
  const onlyValue = (dimension: (typeof closedDimensions)[number]) => {
    const matching = facts.filter((fact) => fact.dimension === dimension);
    return matching.length === 1 ? matching[0]?.value : undefined;
  };
  const channel = onlyValue('CHANNEL');
  const controllerRef = onlyValue('CONTROLLER_SCOPE');
  const purposeId = onlyValue('PROCESSING_PURPOSE');
  const purposeVersionId = onlyValue('PROCESSING_PURPOSE_VERSION');
  return channel !== undefined &&
    isChannel(channel) &&
    controllerRef !== undefined &&
    purposeId !== undefined &&
    purposeVersionId !== undefined
    ? { channel, controllerRef, purposeId, purposeVersionId }
    : undefined;
};

/** The one communication channel of a marketing Consent scope, or nothing for any other scope. */
export const marketingScopeChannel = (scope: ConsentScope): MarketingCommunicationChannel | undefined => {
  const [dimension, ...rest] = scope.materialDimensions;
  return dimension?.kind === 'COMMUNICATION_CHANNEL' && rest.length === 0 ? dimension.value : undefined;
};

/** Whether a marketing Consent Notice states exactly the controller, Purpose Version and channel of a scope. */
export const marketingConsentNoticeCoversScope = (notice: PrivacyNoticeVersion, scope: ConsentScope): boolean => {
  const facts = marketingConsentNoticeFacts(notice);
  return (
    facts !== undefined &&
    facts.controllerRef === scope.controllerRef &&
    facts.purposeId === scope.processingPurposeRef.resourceId &&
    facts.purposeVersionId === scope.purposeVersionRef &&
    facts.channel === marketingScopeChannel(scope)
  );
};
