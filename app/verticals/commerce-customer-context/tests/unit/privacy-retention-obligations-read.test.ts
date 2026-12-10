import type { OperationalScope } from '@app/core-runtime';
import { TenantIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { Effect, Exit, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  PrivacyRetentionObligationsResponseSchema,
  privacyRetentionObligationsOperation,
} from '../../shared/apis/privacy-retention-obligations.ts';
import {
  privacyRetentionObligationsOf,
  privacyRetentionObligationsRead,
  privacyRetentionObligationsServices,
  readPrivacyRetentionObligations,
} from '../../src/api/privacy-retention-obligations.read.ts';
import { SEALED_PROOF_RETENTION_OBLIGATION } from '../../src/database/sealed-proof-retention.ts';
import { commerceCustomerContextManifest } from '../../vertical.manifest.ts';

/**
 * [AD-12, T3-32; #1661, #1664] commerce-customer-context publishes the retention obligation of the sealed invitation proof
 * material it owns to Privacy, as a tenant-level statement of configuration only. Every value is FICTIONAL.
 */

const tenantId = Schema.decodeSync(TenantIdSchema)('00000000-0000-4000-8000-000000000001');
const staffScope = {
  authContextRef: 'retention-obligations-test',
  authMethod: 'session',
  correlationId: 'retention-obligations-test',
  legalEntityId: '00000000-0000-4000-8000-000000000002',
  principalId: '00000000-0000-4000-8000-000000000003',
  tenantId,
} satisfies OperationalScope;

type WireObligation = (typeof PrivacyRetentionObligationsResponseSchema.Encoded)['obligations'][number];
/** What a forged answer changes on the obligation: values the contract forbids, so each must be refused. */
type ObligationChange = Omit<Partial<WireObligation>, 'disposition' | 'handoff'> & {
  readonly disposition?: string;
  readonly handoff?: Partial<WireObligation['handoff']> & { readonly status?: string };
  readonly retentionPeriod?: string;
};

describe('the Privacy retention obligations Read of commerce-customer-context (AD-12)', () => {
  it('states the sealed proof obligation with every retention input pending, handed to Privacy and with no status', () => {
    const answer = privacyRetentionObligationsOf(tenantId);
    expect(answer).toStrictEqual({
      obligations: [
        {
          category: 'SEALED_INVITATION_PROOF_MATERIAL',
          disposition: 'NO_AUTOMATIC_DESTRUCTION',
          handoff: {
            handedTo: 'PRIVACY_OWNER',
            nextStep: 'PRIVACY_OWNER_SUPPLIES_THE_PENDING_INPUTS_UNDER_A_PRIVACY_RULE_WITH_HUMAN_CONFIRMATION',
            processOwner: 'privacy.core',
            responsibleOwner: 'commerce.customer-context',
            statusAuthority: 'PRIVACY_EXTERNAL_OBLIGATION_LEDGER',
          },
          pendingInputs: [...SEALED_PROOF_RETENTION_OBLIGATION.pendingInputs],
          stored: { columns: ['sealed_delivery_material'], table: 'counterparty_invitation_claim_proofs' },
          unusableWhen: ['EXPIRED', 'REVOKED', 'CLAIMED', 'SUPERSEDED'],
        },
      ],
      ownerCapability: 'commerce.customer-context',
      ownerMutationBoundary: 'NO_AUTOMATIC_OR_DESTRUCTIVE_OWNER_OPERATION',
      tenantId,
    });
    // every one of the eight inputs is pending: none is defaulted, so no period, purpose or disposition owner is chosen
    expect(answer.obligations[0]?.pendingInputs).toHaveLength(8);
    // the published answer is exactly what the contract carries over the wire
    const wire = Schema.encodeSync(PrivacyRetentionObligationsResponseSchema)(answer);
    expect(Schema.decodeUnknownSync(PrivacyRetentionObligationsResponseSchema)(wire)).toStrictEqual(answer);
  });

  it('refuses an obligation that claims a status, a period or no pending input: only the ledger states a status', () => {
    const wire = Schema.encodeSync(PrivacyRetentionObligationsResponseSchema)(privacyRetentionObligationsOf(tenantId));
    const [obligation] = wire.obligations;
    const decode = Schema.decodeUnknownExit(PrivacyRetentionObligationsResponseSchema, {
      onExcessProperty: 'error',
    });
    const answerWith = (changed: ObligationChange) => ({
      ...wire,
      obligations: [{ ...obligation, ...changed }],
    });
    expect(Exit.isSuccess(decode(answerWith({})))).toBe(true);
    expect(Exit.isFailure(decode(answerWith({ pendingInputs: [] })))).toBe(true);
    expect(Exit.isFailure(decode(answerWith({ disposition: 'DELETE_AFTER_PERIOD' })))).toBe(true);
    expect(Exit.isFailure(decode(answerWith({ handoff: { ...obligation?.handoff, status: 'OPEN' } })))).toBe(true);
    expect(Exit.isFailure(decode(answerWith({ retentionPeriod: 'P1Y' })))).toBe(true);
  });

  it.effect('answers Privacy only: a direct call without Privacy as the verified calling module is refused', () =>
    Effect.gen(function* refused() {
      const exit = yield* Effect.exit(readPrivacyRetentionObligations({}, { scope: staffScope }));
      expect(Exit.isFailure(exit)).toBe(true);
      expect(JSON.stringify(exit)).toContain('read_permission_denied');
    }),
  );

  it.effect('writes nothing: the Read takes no repository and is given no transaction', () =>
    Effect.gen(function* writesNothing() {
      // the service factory declares no transaction parameter, so Core hands it none it could write through
      expect(privacyRetentionObligationsServices).toHaveLength(0);
      expect(yield* privacyRetentionObligationsServices()).toStrictEqual({});
    }),
  );

  it('publishes the Read as a typed tenant-level operation of this owner, decided for Privacy on the requester grant', () => {
    expect(privacyRetentionObligationsOperation).toMatchObject({
      kind: 'read',
      provider: {
        entrypointKey: 'commerce.customer-context.api.privacy-retention-obligations',
        moduleId: 'commerce.customer-context',
        schemaVersion: '1',
      },
    });
    expect(privacyRetentionObligationsRead.descriptor).toMatchObject({
      accessActor: { callers: ['privacy'], subject: 'rights' },
      accessDeclaration: {
        key: 'commerce.customer-context.privacy-retention-obligations.read',
        kind: 'read',
        selectors: [],
      },
      entrypoint: {
        authorization: { kind: 'protected' },
        entrypointKey: 'commerce.customer-context.api.privacy-retention-obligations',
      },
      legalEntityScope: 'optional',
      schemaVersion: '1',
    });
    expect(commerceCustomerContextManifest.publicSurface.operationContracts).toContainEqual(
      expect.objectContaining({
        apiKey: 'privacy-retention-obligations',
        registration: privacyRetentionObligationsRead,
      }),
    );
  });
});
