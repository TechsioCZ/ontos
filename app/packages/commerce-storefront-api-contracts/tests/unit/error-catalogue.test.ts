import { describe, expect, it } from 'effect-rstest';

import {
  STOREFRONT_ERROR_CATALOGUE_VERSION,
  storefrontNoticeCatalogue,
  storefrontProblemCatalogue,
  storefrontProposalAcceptance,
} from '../../src/index.ts';

const specifiedProblemCodes = [
  'ASSORTMENT_VERIFICATION_UNAVAILABLE',
  'CUSTOMER_DATA_UNAVAILABLE',
  'PRODUCT_DATA_UNAVAILABLE',
  'PRODUCT_NOT_FOUND_OR_VISIBLE',
  'PROFILE_ACCESS_DENIED',
  'PROFILE_RECONCILIATION_REQUIRED',
  'ACTION_ALREADY_COMMITTED',
  'ACTION_APPROVAL_REQUIRED',
  'ACTION_AUTHENTICATION_REQUIRED',
  'ACTION_COMMIT_UNCONFIRMED',
  'ACTION_IDEMPOTENCY_CONFLICT',
  'ACTION_INVALID_INPUT',
  'ACTION_PERMISSION_DENIED',
  'ACTION_RATE_LIMITED',
  'ACTION_REVISION_CONFLICT',
  'ACTION_SERVICE_UNAVAILABLE',
  'CONSENT_UPDATE_REJECTED',
  'INVITATION_EXPIRED',
  'INVITATION_NOT_AUTHORIZED',
  'SAVED_ADDRESS_RECONCILIATION_REQUIRED',
  'AUTHORIZATION_UNAVAILABLE',
  'CUSTOMER_SESSION_EXPIRED',
  'INTERNAL_ERROR',
  'MARKET_SELECTION_REQUIRED',
  'OWNER_SERVICE_TIMEOUT',
  'REQUEST_INVALID',
  'REQUEST_LIMIT_EXCEEDED',
  'REQUEST_TOO_LARGE',
  'STOREFRONT_AUTHENTICATION_FAILED',
  'ACTION_REVISION_REQUIRED',
  'CONTENT_CHANGES_RESTART_REQUIRED',
  'CONTENT_LANGUAGE_MISSING',
  'CONTENT_NOT_FOUND',
  'CONTENT_UNAVAILABLE',
  'CONSENT_NOT_FOUND',
  'CONSENT_NOTICE_INVALID',
  'INVITATION_EMAIL_UNVERIFIED',
  'INVITATION_NOT_FOUND',
  'INVITATION_RECIPIENT_MISMATCH',
];

const specifiedNoticeCodes = [
  'AVAILABILITY_INDETERMINATE',
  'INVITATION_DELIVERY_UNCONFIRMED',
  'OPTIONAL_CONTENT_UNAVAILABLE',
  'PRICE_CONFIGURATION_ERROR',
  'PRICE_CONTEXT_CONFLICT',
  'PRICE_NOT_APPLICABLE',
  'PRICE_STALE',
  'PRICE_TEMPORARILY_UNAVAILABLE',
  'PRODUCT_NOT_AVAILABLE',
  'PRODUCT_TRANSLATION_MISSING',
];

const rule = (code: keyof typeof storefrontProblemCatalogue) => {
  const { recovery, retry, statuses } = storefrontProblemCatalogue[code];
  return { recovery, retry, statuses };
};

describe('Commerce Storefront public error catalogue', () => {
  it('is versioned', () => {
    expect(STOREFRONT_ERROR_CATALOGUE_VERSION).toBe('1');
  });

  it('covers the specified problems and exactly the supported notices', () => {
    expect(Object.keys(storefrontProblemCatalogue)).toEqual(expect.arrayContaining(specifiedProblemCodes));
    expect(Object.keys(storefrontNoticeCatalogue).toSorted()).toEqual(specifiedNoticeCodes.toSorted());
  });

  it('marks every code neither the three issues nor the product owner specified as proposed wording', () => {
    const proposed = Object.entries(storefrontProblemCatalogue)
      .filter(([, entry]) => entry.wording === 'proposed')
      .map(([code]) => code)
      .toSorted();
    const unspecified = Object.keys(storefrontProblemCatalogue)
      .filter((code) => !specifiedProblemCodes.includes(code))
      .toSorted();
    expect(proposed).toEqual(unspecified);
  });

  it('gives every code a unique stable message key', () => {
    const keys = [
      ...Object.values(storefrontProblemCatalogue),
      ...Object.values(storefrontNoticeCatalogue),
      storefrontProposalAcceptance,
    ].map((entry) => entry.messageKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.every((key) => /^storefront\.[a-z]+(?:\.[a-zA-Z]+)?$/u.test(key))).toBe(true);
  });

  it('keeps the specified statuses and recovery rules', () => {
    expect(rule('ACTION_ALREADY_COMMITTED')).toEqual({
      recovery: 'REFRESH_GOVERNED_READS',
      retry: 'no',
      statuses: [409],
    });
    expect(rule('ACTION_COMMIT_UNCONFIRMED')).toEqual({ recovery: 'RETRY_READ', retry: 'yes', statuses: [503] });
    expect(rule('ACTION_INVALID_INPUT').statuses).toEqual([400, 422]);
    expect(rule('ACTION_SERVICE_UNAVAILABLE')).toMatchObject({ retry: 'owner', statuses: [503, 504] });
    expect(rule('STOREFRONT_AUTHENTICATION_FAILED')).toMatchObject({
      recovery: 'REFRESH_APPLICATION_CREDENTIAL',
      statuses: [401],
    });
    expect(rule('CUSTOMER_SESSION_EXPIRED')).toMatchObject({ recovery: 'SIGN_IN', statuses: [401] });
    expect(rule('ACTION_PERMISSION_DENIED')).toMatchObject({ retry: 'no', statuses: [403] });
    expect(rule('REQUEST_TOO_LARGE').statuses).toEqual([413]);
    expect(rule('OWNER_SERVICE_TIMEOUT')).toMatchObject({ retry: 'yes', statuses: [504] });
    expect(rule('STOREFRONT_CONFIGURATION_UNAVAILABLE')).toEqual({
      recovery: 'RETRY_READ',
      retry: 'yes',
      statuses: [503],
    });
    // ADR-0037: the REST answers of a change; the earlier 409s stay for the routes not reshaped yet.
    expect(rule('ACTION_IDEMPOTENCY_CONFLICT')).toEqual({ recovery: 'NONE', retry: 'no', statuses: [409, 422] });
    expect(rule('ACTION_REVISION_CONFLICT')).toMatchObject({ retry: 'no', statuses: [409, 412] });
    expect(rule('ACTION_REVISION_REQUIRED')).toEqual({
      recovery: 'REFRESH_GOVERNED_READS',
      retry: 'no',
      statuses: [428],
    });
    expect(storefrontNoticeCatalogue.PRICE_NOT_APPLICABLE).toMatchObject({
      recovery: 'NONE',
      retryable: false,
      severity: 'info',
    });
    expect(storefrontNoticeCatalogue.PRICE_TEMPORARILY_UNAVAILABLE).toMatchObject({
      recovery: 'RETRY_READ',
      retryable: true,
      severity: 'warning',
    });
  });
});
