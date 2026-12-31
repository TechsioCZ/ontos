import {
  PRIVACY_RETENTION_PENDING_INPUTS,
  privacyRetentionObligationsOperation,
} from '@app/commerce-customer-context/api/privacy-retention-obligations';
import type { PrivacyRetentionObligationsResponse } from '@app/commerce-customer-context/api/privacy-retention-obligations';
import { scopePartRefs } from '@app/communications-contracts/privacy-owner/inventory';
import { TenantIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import type { CallOutcome } from '@app/core-runtime/sdk';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ownerInventoryCalls, runOwnerInventory } from '../../src/api/owner-inventory.read.ts';
import { privacyManifest } from '../../vertical.manifest.ts';
import {
  activityWith,
  capabilitiesOf,
  coverageEntry,
  fixtureTenantId as tenantId,
  lookupRequestOf,
  plainRequestOf,
} from '../support/owner-inventory-communications.fixture.ts';
import type { CustomerContextRetentionAnswer } from '../support/owner-inventory-communications.fixture.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

/**
 * [AD-12, T3-32; #1661, #1664] commerce-customer-context owns the sealed invitation proof material and hands its retention
 * obligation to the Privacy owner. Privacy's owner inventory asks the owner's tenant-level retention obligations Read through
 * Core's governed call and shows the obligation on the owner's entry as a configuration gap. Nothing in the answer is a
 * per-subject coverage outcome, so the entry is INDETERMINATE, never complete and never NO_DATA. The owner is a labelled double
 * of the SDK call. Every value is FICTIONAL.
 */

const OWNER = 'commerce.customer-context';
const foreignTenant = '00000000-0000-4000-8000-0000000000ff';

const ownerActivity = activityWith(tenantId, [
  coverageEntry(tenantId, 'party.registry', 'party-record'),
  coverageEntry(tenantId, OWNER, 'profile'),
]);

const obligationsFor = (answerTenantId: string): PrivacyRetentionObligationsResponse => ({
  obligations: [
    {
      category: 'SEALED_INVITATION_PROOF_MATERIAL',
      disposition: 'NO_AUTOMATIC_DESTRUCTION',
      handoff: {
        handedTo: 'PRIVACY_OWNER',
        nextStep: 'PRIVACY_OWNER_SUPPLIES_THE_PENDING_INPUTS_UNDER_A_PRIVACY_RULE_WITH_HUMAN_CONFIRMATION',
        processOwner: 'privacy.core',
        responsibleOwner: OWNER,
        statusAuthority: 'PRIVACY_EXTERNAL_OBLIGATION_LEDGER',
      },
      pendingInputs: [...PRIVACY_RETENTION_PENDING_INPUTS],
      stored: { columns: ['sealed_delivery_material'], table: 'counterparty_invitation_claim_proofs' },
      unusableWhen: ['EXPIRED', 'REVOKED', 'CLAIMED', 'SUPERSEDED'],
    },
  ],
  ownerCapability: OWNER,
  ownerMutationBoundary: 'NO_AUTOMATIC_OR_DESTRUCTIVE_OWNER_OPERATION',
  tenantId: Schema.decodeSync(TenantIdSchema)(answerTenantId),
});

const answered =
  (value: PrivacyRetentionObligationsResponse): CustomerContextRetentionAnswer =>
  () =>
    Effect.succeed({ _tag: 'Ok', value });
const failed =
  (outcome: CallOutcome<PrivacyRetentionObligationsResponse>): CustomerContextRetentionAnswer =>
  () =>
    Effect.succeed(outcome);
const communicationsNotAsked = () =>
  Effect.succeed({ _tag: 'Unavailable' as const, reason: 'must not be asked', retryable: true });

const inventoryWith = (
  customerContext: CustomerContextRetentionAnswer,
  request = plainRequestOf(tenantId),
  activity = ownerActivity,
) =>
  Effect.gen(function* inventory() {
    const fixture = capabilitiesOf(activity, tenantId, communicationsNotAsked, undefined, customerContext);
    const answer = yield* runOwnerInventory(request, fixture.capabilities);
    return {
      answer,
      askedCustomerContext: fixture.askedCustomerContext,
      entry: answer.result.entries.find(({ moduleId }) => moduleId === OWNER),
      party: answer.result.entries.find(({ moduleId }) => moduleId === 'party.registry'),
    };
  });

describe('Privacy owner inventory with the commerce-customer-context retention obligation (AD-12)', () => {
  it.effect('shows the sealed proof retention obligation as a configuration gap on an INDETERMINATE entry', () =>
    Effect.gen(function* shown() {
      const { answer, askedCustomerContext, entry } = yield* inventoryWith(answered(obligationsFor(tenantId)));
      expect(entry?.status).toBe('INDETERMINATE');
      expect(entry?.status).not.toBe('UNCHECKED');
      expect(entry?.configuration).toEqual([
        {
          category: 'SEALED_INVITATION_PROOF_MATERIAL',
          gapInputs: PRIVACY_RETENTION_PENDING_INPUTS.map((input) => ({ input, owner: 'PRIVACY_OWNER' })),
          state: 'CONFIGURATION_GAP',
        },
      ]);
      expect(entry?.reason).toContain('OWNER_RETENTION_INPUTS_PENDING');
      // no per-subject coverage outcome: nothing found, nothing counted, and the inventory is not complete
      expect(entry?.resourceRefs).toEqual([]);
      expect(entry?.observedAt).not.toBeNull();
      expect(answer.result.complete).toBe(false);
      // a tenant-level question: nothing about any subject is sent, the request is empty
      expect(askedCustomerContext).toEqual([{}]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('asks the same tenant-level question with a subject lookup and passes no subject to the owner', () =>
    Effect.gen(function* withLookup() {
      const { askedCustomerContext, entry } = yield* inventoryWith(
        answered(obligationsFor(tenantId)),
        lookupRequestOf(tenantId, 'customer-1'),
      );
      expect(entry?.status).toBe('INDETERMINATE');
      expect(askedCustomerContext).toEqual([{}]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('never shows the entry complete when the owner Read is unavailable, refused, not found or rejected', () =>
    Effect.gen(function* unavailable() {
      const outcomes: readonly CallOutcome<PrivacyRetentionObligationsResponse>[] = [
        { _tag: 'Unavailable', reason: 'owner down', retryable: true },
        { _tag: 'Forbidden', reason: 'refused' },
        { _tag: 'NotFound', reason: 'no route' },
        { _tag: 'Rejected', code: 'invalid_request', reason: 'bad request' },
      ];
      for (const outcome of outcomes) {
        const { answer, entry } = yield* inventoryWith(failed(outcome));
        expect(entry?.status).toBe('UNAVAILABLE');
        expect(entry?.configuration).toBeUndefined();
        expect(answer.result.complete).toBe(false);
      }
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('does not accept an answer for another Tenant as the owner obligation', () =>
    Effect.gen(function* foreign() {
      const { answer, entry } = yield* inventoryWith(answered(obligationsFor(foreignTenant)));
      expect(entry?.status).toBe('UNAVAILABLE');
      expect(entry?.reason).toContain('OWNER_ANSWER_IS_FOR_ANOTHER_TENANT');
      expect(entry?.configuration).toBeUndefined();
      expect(answer.result.complete).toBe(false);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('leaves the entry UNCHECKED when the owner states no retention obligation: nothing is invented', () =>
    Effect.gen(function* none() {
      const { entry } = yield* inventoryWith(answered({ ...obligationsFor(tenantId), obligations: [] }));
      expect(entry?.status).toBe('UNCHECKED');
      expect(entry?.configuration).toBeUndefined();
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('asks nobody for an activity that declares commerce-customer-context as no system of record', () =>
    Effect.gen(function* notOwner() {
      const { askedCustomerContext, entry, party } = yield* inventoryWith(
        answered(obligationsFor(tenantId)),
        plainRequestOf(tenantId),
        activityWith(tenantId, [coverageEntry(tenantId, 'party.registry', 'party-record')]),
      );
      expect(entry).toBeUndefined();
      expect(party?.status).toBe('UNCHECKED');
      expect(askedCustomerContext).toEqual([]);
    }),
  );

  it.effect('keeps Communications and the other owners as they were beside the obligation', () =>
    Effect.gen(function* others() {
      const both = activityWith(tenantId, [
        ...scopePartRefs.map((scope) => coverageEntry(tenantId, 'communications.core', scope)),
        coverageEntry(tenantId, OWNER, 'profile'),
      ]);
      const { answer, entry } = yield* inventoryWith(
        answered(obligationsFor(tenantId)),
        plainRequestOf(tenantId),
        both,
      );
      expect(entry?.status).toBe('INDETERMINATE');
      // no subject lookup: Communications is still not asked and stays UNCHECKED
      expect(answer.result.entries.find(({ moduleId }) => moduleId === 'communications.core')?.status).toBe(
        'UNCHECKED',
      );
    }).pipe(withStandInDatabaseClock),
  );
});

describe('the commerce-customer-context retention obligations Read Privacy requires', () => {
  const required = (privacyManifest.requirements?.operations ?? []).filter(
    ({ provider }) => provider.entrypointKey === 'commerce.customer-context.api.privacy-retention-obligations',
  );

  it('is declared once, for the verified requester relayed as itself, at the version the owner publishes', () => {
    expect(required).toHaveLength(1);
    expect(required[0]).toMatchObject({
      callers: [{ kind: 'person', legalEntityScope: 'subject' }],
      entrypointKey: 'privacy.core.api.owner-inventory',
      key: 'privacy.core.requirement.customer-context-retention-obligations',
      provider: { moduleId: OWNER, schemaVersion: privacyRetentionObligationsOperation.provider.schemaVersion },
    });
    expect(ownerInventoryCalls.customerContextRetention).toMatchObject({
      operation: privacyRetentionObligationsOperation,
      requirementKey: 'privacy.core.requirement.customer-context-retention-obligations',
    });
  });
});
