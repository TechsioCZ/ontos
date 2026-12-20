import { getTableConfig } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'effect-rstest';

import { COMMERCE_CUSTOMER_CONTEXT_TABLES } from '../../src/database/schema.ts';
import { SEALED_PROOF_RETENTION_OBLIGATION } from '../../src/database/sealed-proof-retention.ts';

describe('The retention handoff of sealed invitation proof material (AD-12)', () => {
  it('reports the obligation open, owned by this module and handed to the Privacy owner', () => {
    expect(SEALED_PROOF_RETENTION_OBLIGATION).toMatchObject({
      category: 'SEALED_INVITATION_PROOF_MATERIAL',
      handedTo: 'PRIVACY_OWNER',
      owner: 'commerce.customer-context',
      statusAuthority: 'PRIVACY_EXTERNAL_OBLIGATION_LEDGER',
    });
    // every input is still pending: nothing is defaulted, so no period, purpose or disposition owner is chosen here
    expect(new Set(SEALED_PROOF_RETENTION_OBLIGATION.pendingInputs)).toEqual(
      new Set([
        'PROCESSING_PURPOSE_VERSION',
        'PROCESSING_SCOPE',
        'DATA_CATEGORIES',
        'CONTROLLER_AND_ROLE',
        'RETENTION_RULE_IDENTITY_VERSION',
        'BUSINESS_START_EVENT_CONFIRMATION',
        'LEGAL_HOLD_APPLICABILITY',
        'HUMAN_DISPOSITION_OWNER',
      ]),
    );
    expect(Object.keys(SEALED_PROOF_RETENTION_OBLIGATION)).not.toContain('retentionPeriod');
    // it states no status of its own: the ledger owns it
    expect(Object.keys(SEALED_PROOF_RETENTION_OBLIGATION)).not.toContain('state');
  });

  it('allows no automatic destruction, even of material that can no longer be released', () => {
    expect(SEALED_PROOF_RETENTION_OBLIGATION.disposition).toBe('NO_AUTOMATIC_DESTRUCTION');
    expect(SEALED_PROOF_RETENTION_OBLIGATION.unusableWhen).toStrictEqual([
      'EXPIRED',
      'REVOKED',
      'CLAIMED',
      'SUPERSEDED',
    ]);
  });

  it('names the table and column that really hold the material', () => {
    const table = COMMERCE_CUSTOMER_CONTEXT_TABLES.map((candidate) => getTableConfig(candidate)).find(
      ({ name }) => name === SEALED_PROOF_RETENTION_OBLIGATION.stored.table,
    );
    const columns = new Set(table?.columns.map(({ name }) => name));
    for (const column of SEALED_PROOF_RETENTION_OBLIGATION.stored.columns) {
      expect(columns.has(column)).toBe(true);
    }
  });
});
