import { describe, expect, it } from 'effect-rstest';

import {
  consentChangePayload,
  projectConsent,
  projectConsentChange,
} from '../../api/ingress/retail-consent-projection.ts';
import { mapOwnerChangeFailure, restChangeCause } from '../../api/ingress/owner-outcome-mapping.ts';

/*
 * The storefront's view of the customer's own Consent (#332, #1412): only the allowlisted facts leave the
 * edge, a change states exactly what the customer chose, and Privacy's refusals keep their meaning.
 */

const profileId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const noticeId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

describe('Retail Consent projection', () => {
  it('publishes only the opaque id, channel, purpose meaning, state, decision, time, revision and Notice', () => {
    // Privacy's answer as decoded; anything more an owner might send is dropped as well.
    const owner = {
      channel: 'EMAIL',
      consentId: 'consent-email-abc',
      decisionId: 'consent-self-service:1',
      effectiveAt: '2026-12-08T10:00:00.000Z',
      notice: { language: 'cs-CZ', noticeId, wording: 'Souhlasím.' },
      noticeEvidenceRefs: ['evidence:secret'],
      privacySubjectRef: { resourceId: 'subject:secret' },
      purposeMeaning: 'Obchodní sdělení',
      revision: 2,
      scopeRef: 'scope:secret',
      state: 'GIVEN',
    } as const;
    const projected = projectConsent(owner);
    expect(projected).toStrictEqual({
      channel: 'EMAIL',
      consentId: 'consent-email-abc',
      decisionId: 'consent-self-service:1',
      effectiveAt: '2026-12-08T10:00:00.000Z',
      notice: { language: 'cs-CZ', noticeId, wording: 'Souhlasím.' },
      purposeMeaning: 'Obchodní sdělení',
      revision: 2,
      state: 'GIVEN',
    });
    expect(JSON.stringify(projected)).not.toContain('secret');
  });

  it('leaves out what Privacy has not decided', () => {
    expect(
      projectConsent({
        channel: 'SMS',
        consentId: 'consent-sms-abc',
        purposeMeaning: 'Obchodní sdělení',
        revision: 0,
        state: 'NOT_GIVEN',
      }),
    ).toStrictEqual({
      channel: 'SMS',
      consentId: 'consent-sms-abc',
      purposeMeaning: 'Obchodní sdělení',
      revision: 0,
      state: 'NOT_GIVEN',
    });
  });

  it('publishes an own Consent that is not marketing without a channel or Notice', () => {
    expect(
      projectConsent({
        consentId: 'consent-profiling-abc',
        decisionId: 'consent-self-service:3',
        effectiveAt: '2026-12-08T10:00:00.000Z',
        purposeMeaning: 'Profilování',
        revision: 1,
        state: 'GIVEN',
      }),
    ).toStrictEqual({
      consentId: 'consent-profiling-abc',
      decisionId: 'consent-self-service:3',
      effectiveAt: '2026-12-08T10:00:00.000Z',
      purposeMeaning: 'Profilování',
      revision: 1,
      state: 'GIVEN',
    });
  });

  it('answers the recorded decision in the customer’s terms', () => {
    const decision = {
      decision: 'WITHDRAWN',
      decisionId: 'consent-self-service:2',
      effectiveAt: '2026-12-08T11:00:00.000Z',
    } as const;
    expect(projectConsentChange('marketing-email-abc', { decision })).toStrictEqual({
      consentId: 'marketing-email-abc',
      decisionId: 'consent-self-service:2',
      effectiveAt: '2026-12-08T11:00:00.000Z',
      state: 'WITHDRAWN',
    });
  });
});

const failure = (suffix: string, code: string) => ({ _tag: `ConsentSelfServiceAction${suffix}`, code });
const versioned = (cause: ReturnType<typeof mapOwnerChangeFailure>) =>
  restChangeCause(cause, { record: 'UNRECORDED', versioned: true });

describe('Retail Consent change', () => {
  it('gives with the Notice shown and withdraws without one, at the revision of If-Match', () => {
    const params = { consentId: 'marketing-email-abc', profileId };
    expect(consentChangePayload(params, { noticeId, state: 'GIVEN' }, 0)).toStrictEqual({
      consentId: 'marketing-email-abc',
      decision: 'GRANTED',
      expectedRevision: 0,
      kind: 'OWN_RETAIL_PROFILE',
      noticeId,
      retailProfileId: profileId,
    });
    expect(consentChangePayload(params, { state: 'WITHDRAWN' }, 3)).toStrictEqual({
      consentId: 'marketing-email-abc',
      decision: 'WITHDRAWN',
      expectedRevision: 3,
      kind: 'OWN_RETAIL_PROFILE',
      retailProfileId: profileId,
    });
  });

  it('keeps the meaning of each Privacy refusal of an own Consent change', () => {
    expect(versioned(mapOwnerChangeFailure(failure('ForbiddenProblem', 'privacy_own_consent_denied')))).toStrictEqual({
      code: 'ACTION_PERMISSION_DENIED',
    });
    expect(versioned(mapOwnerChangeFailure(failure('NotFoundProblem', 'privacy_own_consent_not_found')))).toStrictEqual(
      { code: 'CONSENT_NOT_FOUND' },
    );
    expect(versioned(mapOwnerChangeFailure(failure('ConflictProblem', 'privacy_own_consent_stale')))).toStrictEqual({
      code: 'ACTION_REVISION_CONFLICT',
      status: 412,
    });
    expect(
      versioned(mapOwnerChangeFailure(failure('IneligibleProblem', 'privacy_own_consent_notice_invalid'))),
    ).toStrictEqual({ code: 'CONSENT_NOTICE_INVALID' });
    expect(
      versioned(
        mapOwnerChangeFailure({ ...failure('UnavailableProblem', 'privacy_own_consent_unavailable'), retryable: true }),
      ),
    ).toStrictEqual({ code: 'ACTION_SERVICE_UNAVAILABLE', retryable: true, status: 503 });
    expect(versioned(mapOwnerChangeFailure(failure('IneligibleProblem', 'privacy_action_rejected')))).toStrictEqual({
      code: 'CONSENT_UPDATE_REJECTED',
    });
  });
});
