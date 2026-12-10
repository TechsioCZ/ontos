import { Exit, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { PrivacyOwnerCoverageResponseSchema } from '../../src/apis/privacy-owner-coverage.ts';
import {
  ExternalCopyRelationshipSchema,
  externalCopyInventoryOf,
  ProviderMeasureCapabilitySchema,
  ProviderSideObligationSchema,
} from '../../src/privacy-owner/outcome.ts';

const at = (iso: string) => Date.parse(iso);
const ACCOUNT_1 = 'resend:fictional-account-1:production';
const ACCOUNT_2 = 'resend:fictional-account-2:production';

const relationships = (holders: ReturnType<typeof externalCopyInventoryOf>) =>
  holders.map(({ holderRef, relationship }) => [holderRef, relationship]);

/** [#1671, T3-39] Another account of the same provider is a changed route to that provider, not a replaced provider. */
describe('External copy holders across accounts of one provider', () => {
  const facts = [
    { observedAtMillis: at('2026-01-01T00:00:00Z'), providerKey: ACCOUNT_1 },
    { observedAtMillis: at('2026-06-01T00:00:00Z'), providerKey: ACCOUNT_2 },
  ];

  it('labels the earlier account of the current provider apart from a replaced provider', () => {
    expect(relationships(externalCopyInventoryOf(facts, ACCOUNT_2))).toEqual([
      [`step-22-provider:${ACCOUNT_1}`, 'PRIOR_ACCOUNT_SAME_PROVIDER'],
      [`step-22-provider:${ACCOUNT_2}`, 'CURRENT_TRANSPORT'],
    ]);
  });

  it('keeps PRIOR_PROVIDER for a provider the deployment replaced with another one', () => {
    expect(relationships(externalCopyInventoryOf(facts, 'other-provider:fictional-account:production'))).toEqual([
      [`step-22-provider:${ACCOUNT_1}`, 'PRIOR_PROVIDER'],
      [`step-22-provider:${ACCOUNT_2}`, 'PRIOR_PROVIDER'],
    ]);
  });

  it('keeps PRIOR_ACCOUNT_SAME_PROVIDER when only the environment of the provider key changes (review #8b)', () => {
    const staging = 'resend:fictional-account-1:staging';
    const production = 'resend:fictional-account-1:production';
    const moved = [
      { observedAtMillis: at('2026-01-01T00:00:00Z'), providerKey: staging },
      { observedAtMillis: at('2026-06-01T00:00:00Z'), providerKey: production },
    ];
    expect(relationships(externalCopyInventoryOf(moved, production))).toEqual([
      [`step-22-provider:${production}`, 'CURRENT_TRANSPORT'],
      [`step-22-provider:${staging}`, 'PRIOR_ACCOUNT_SAME_PROVIDER'],
    ]);
  });

  it('claims neither without a named current transport', () => {
    expect(relationships(externalCopyInventoryOf(facts))).toEqual([
      [`step-22-provider:${ACCOUNT_1}`, 'HISTORICAL_TRANSPORT'],
      [`step-22-provider:${ACCOUNT_2}`, 'HISTORICAL_TRANSPORT'],
    ]);
  });
});

/**
 * [#1677, T2-4, AD-11] Per holder, what the provider documents it can do about a Privacy request on its copies, and the open
 * obligation handed to Privacy with the Communications module as the responsible owner. Nothing here is ever closed by
 * Communications: no provider-side measure can be executed or proven by it.
 */
describe('Provider-side Privacy measure capability and the open obligation per holder', () => {
  const relationshipsOfOwner = [
    { processingRelationshipRef: 'fictional-processing:resend', providerKey: ACCOUNT_1, validFromMillis: 0 },
    {
      processingRelationshipRef: 'fictional-processing:resend-subprocessor',
      providerKey: ACCOUNT_1,
      subprocessor: true,
      validFromMillis: 0,
    },
  ];
  const holders = externalCopyInventoryOf(
    [
      { observedAtMillis: at('2026-01-01T00:00:00Z'), providerKey: ACCOUNT_1 },
      { observedAtMillis: at('2026-01-02T00:00:00Z') },
    ],
    ACCOUNT_1,
    relationshipsOfOwner,
  );

  it('states the documented Resend capability for the provider and none for anyone else', () => {
    expect(
      holders.map(({ processingRelationshipRef, providerMeasureCapability, unresolvedHolder }) => [
        processingRelationshipRef ?? (unresolvedHolder ? 'unresolved' : 'none'),
        providerMeasureCapability,
      ]),
    ).toEqual([
      ['fictional-processing:resend', 'MANUAL_REQUEST_NO_PROOF_DOCUMENTED'],
      // a subprocessor behind the provider documents nothing to Communications
      ['fictional-processing:resend-subprocessor', 'NONE_DOCUMENTED'],
      // a copy whose provider no stored fact names
      ['unresolved', 'NONE_DOCUMENTED'],
    ]);
  });

  it('hands every holder to Privacy as an obligation the Communications module answers for, claiming no status (AD-11)', () => {
    expect(holders.length).toBeGreaterThan(0);
    for (const holder of holders) {
      expect(holder.providerSideObligation).toEqual({
        nextStep:
          holder.providerMeasureCapability === 'MANUAL_REQUEST_NO_PROOF_DOCUMENTED'
            ? 'RESPONSIBLE_OWNER_REQUESTS_THE_PROVIDER_MEASURE_MANUALLY'
            : 'RESPONSIBLE_OWNER_ESTABLISHES_A_PROVIDER_PROCEDURE',
        processOwner: 'privacy.core',
        recordedThrough: 'privacy.core.record-external-obligation',
        requiredResult: 'PROVIDER_SIDE_COPY_MEASURE_EVIDENCED',
        responsibleOwner: 'communications.core',
        statusAuthority: 'PRIVACY_EXTERNAL_OBLIGATION_LEDGER',
      });
      expect(holder.providerSideObligation).not.toHaveProperty('status');
      expect(holder.providerSideDispositionEvidence).toBe('NOT_HELD_BY_COMMUNICATIONS');
    }
  });

  it('the coverage Read reports the capability and the open obligation in closed values only', () => {
    const [holder] = holders;
    expect(holder).toBeDefined();
    const ExternalCopiesSchema = PrivacyOwnerCoverageResponseSchema.fields.externalCopies;
    const encoded = Schema.encodeUnknownSync(ExternalCopiesSchema)([holder]);
    expect(encoded).toMatchObject([
      {
        providerMeasureCapability: 'MANUAL_REQUEST_NO_PROOF_DOCUMENTED',
        providerSideObligation: {
          responsibleOwner: 'communications.core',
          statusAuthority: 'PRIVACY_EXTERNAL_OBLIGATION_LEDGER',
        },
      },
    ]);
    expect(Exit.isSuccess(Schema.decodeUnknownExit(ExternalCopiesSchema)(encoded))).toBe(true);
    // closed values: no capability claims a result, and the Read states no status of the obligation: Privacy's ledger owns it
    expect(Schema.is(ProviderMeasureCapabilitySchema)('DELETED_AT_PROVIDER')).toBe(false);
    for (const status of ['OPEN', 'CLOSED']) {
      expect(
        Exit.isFailure(
          Schema.decodeUnknownExit(ProviderSideObligationSchema, { onExcessProperty: 'error' })({
            ...holder?.providerSideObligation,
            status,
          }),
        ),
      ).toBe(true);
    }
    expect(Schema.is(ExternalCopyRelationshipSchema)('PRIOR_ACCOUNT_SAME_PROVIDER')).toBe(true);
  });
});
