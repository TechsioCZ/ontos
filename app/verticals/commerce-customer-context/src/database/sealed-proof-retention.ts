/**
 * The retention handoff of sealed invitation proof material (AD-12; #1661, #1664). It is a declaration in code, not a
 * store, in the shape of Privacy's own personal-data inventory.
 *
 * commerce-customer-context, the #326 invitation owner, owns the material: it seals it, stores it, and alone may open it
 * for a Current proof. Once a proof is no longer usable (expired, revoked, claimed or rotated) its material can no longer
 * be released, but it stays stored and decryptable with the deployment key. How long it may stay is NOT this module's
 * decision. It is an OPEN retention obligation handed to the Privacy owner, who decides it under a Privacy rule with human
 * confirmation.
 *
 * NOTHING in this file is a legal value: no period, legal basis, purpose, controller or disposition owner is chosen. The
 * open obligation is never RETAIN-forever, never DELETE-done and never a default period. Nothing destroys the material
 * automatically: no state transition, trigger or sweep clears it (#1606 addendum §5, #1598 R1-R9 §3).
 */

import {
  PRIVACY_RETENTION_PENDING_INPUTS,
  SEALED_PROOF_UNUSABLE_STATES,
} from '../../shared/apis/privacy-retention-obligations.ts';

/** The facts the material cannot be retained or disposed of without, as published to Privacy. Never defaulted. */
export const SEALED_PROOF_RETENTION_PENDING_INPUTS = PRIVACY_RETENTION_PENDING_INPUTS;

export interface SealedProofRetentionObligation {
  readonly category: 'SEALED_INVITATION_PROOF_MATERIAL';
  /** Destruction needs a human decision under the Privacy rule; no code path may clear the material by itself. */
  readonly disposition: 'NO_AUTOMATIC_DESTRUCTION';
  /** The party the open obligation is handed to. */
  readonly handedTo: 'PRIVACY_OWNER';
  readonly owner: 'commerce.customer-context';
  readonly pendingInputs: typeof SEALED_PROOF_RETENTION_PENDING_INPUTS;
  /** No status lives here: Privacy's External Obligation ledger is the only authority over it (AD-11, AD-12). */
  readonly statusAuthority: 'PRIVACY_EXTERNAL_OBLIGATION_LEDGER';
  /** Where the material is persisted. */
  readonly stored: {
    readonly columns: readonly ['sealed_delivery_material'];
    readonly table: 'counterparty_invitation_claim_proofs';
  };
  /** The proof states under which the material is no longer released but is still kept. */
  readonly unusableWhen: typeof SEALED_PROOF_UNUSABLE_STATES;
}

export const SEALED_PROOF_RETENTION_OBLIGATION: SealedProofRetentionObligation = Object.freeze({
  category: 'SEALED_INVITATION_PROOF_MATERIAL',
  disposition: 'NO_AUTOMATIC_DESTRUCTION',
  handedTo: 'PRIVACY_OWNER',
  owner: 'commerce.customer-context',
  pendingInputs: SEALED_PROOF_RETENTION_PENDING_INPUTS,
  statusAuthority: 'PRIVACY_EXTERNAL_OBLIGATION_LEDGER',
  stored: Object.freeze({
    columns: ['sealed_delivery_material'] as const,
    table: 'counterparty_invitation_claim_proofs' as const,
  }),
  unusableWhen: SEALED_PROOF_UNUSABLE_STATES,
});
