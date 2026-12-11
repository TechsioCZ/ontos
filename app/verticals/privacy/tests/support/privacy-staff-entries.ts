import { Effect } from 'effect';

import type { PrivacyStaffEntries } from '../../src/persistence/privacy-staff-entries.ts';

/**
 * Privacy staff writes that accept every entry and record it nowhere, for a test that proves an Action's own facts
 * outside a provisioned staff corpus.
 */
export const unrecordedPrivacyStaffEntries: PrivacyStaffEntries = {
  dsrCase: () => Effect.void,
  noticeVersion: () => Effect.void,
  processingPurpose: () => Effect.void,
};
