import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { createDsrCase } from '../../shared/domain/privacy-dsr.ts';
import { PrivacyIsoTimestampSchema } from '../../shared/domain/privacy-subject.ts';
import { PrivacyNoticeVersionSchema } from '../../shared/domain/privacy-notice-version.ts';
import { privacyStaffEntries } from '../../src/persistence/privacy-staff-entries.ts';
import { makePrivacyStaffCorpus, privacyStaffReader } from '../support/privacy-staff-corpus.ts';

/*
 * The Privacy units of the OntOS Search staff corpus, written by the staff writes an Action's service factory binds to
 * its own transaction and searched as the Shell searches them: a Data Subject Request Case by its reference, a
 * Processing Purpose by its business code and a Privacy Notice Version by its wording, each by text and by a typed
 * prefix in its Legal Entity; another company's staff and a caller without the reads find nothing and get no count.
 */

const tenantId = '10000000-0000-4000-8000-000000000101';
const legalEntityId = '10000000-0000-4000-8000-000000000102';
const tenantSession = {
  ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
    authContextRef: 'job:privacy-staff-search:run:1',
    authMethod: 'system',
    principalId: '10000000-0000-4000-8000-000000000103',
    tenantId,
  }),
  correlationId: 'privacy-staff-search',
};
const company = { ...tenantSession, legalEntityId };
const receivedAt = Schema.decodeUnknownSync(PrivacyIsoTimestampSchema)('2026-09-14T10:00:00Z');
const caseRecord = createDsrCase({
  caseRef: 'DSR-2026-0042',
  controllerObligations: [
    {
      caseRef: 'DSR-2026-0042',
      controllerRef: 'controller:acme',
      exactScopeRefs: ['scope:1'],
      obligationRef: 'obligation:1',
      receiptBasisRef: 'receipt:controller-confirmed',
      receivedAt,
      requestedRights: ['ERASURE'],
      status: 'OPEN',
    },
  ],
  receivedAt,
  requestedRights: ['ERASURE'],
  requester: { kind: 'RESOLVED', subjectRef: 'subject:1' },
});
const notice = Schema.decodeUnknownSync(PrivacyNoticeVersionSchema)({
  applicableScope: {
    facts: [{ dimension: 'CONTROLLER_SCOPE', value: 'controller:unit' }],
    operation: 'CONSENT_DECISION',
    processingScopeRef: { scopeId: 'scope:unit', scopeType: 'privacy.processing-scope' },
  },
  contentIdentity: 'notice:newsletter:v1',
  effectiveFrom: '2026-10-20T11:00:00.000Z',
  effectiveTo: null,
  evidenceArtifactRef: null,
  language: 'cs',
  noticeRef: {
    moduleId: 'privacy.core',
    resourceId: 'notice:unit',
    resourceType: 'privacy.core.privacy-notice-version',
    tenantId,
  },
  recordedAt: '2026-10-20T11:00:00.000Z',
  versionId: '10000000-0000-4000-8000-000000000104',
  versionNumber: 1,
  wording: 'Zasíláme obchodní sdělení o novinkách.',
});
const purposeId = '10000000-0000-4000-8000-000000000105';

/** The Action transaction: raising a Case's staff entry revision answers the revision the row now has. */
const transaction = {
  invoke: () => Effect.die('Privacy staff writes invoke no Core routine of their own'),
  scope: { legalEntityId, tenantId },
  update: () => ({ set: () => ({ where: () => ({ returning: () => Effect.succeed([{ revision: 2n }]) }) }) }),
};
const refused = (cause: { readonly _tag: string }) => cause._tag;

describe('Privacy staff search', () => {
  it.effect('finds a Case, a Purpose and a Notice Version written in their Action transaction', () =>
    Effect.gen(function* privacyStaffSearch() {
      const staff = yield* makePrivacyStaffCorpus(tenantSession);
      // @ts-expect-error Only the exercised Drizzle query chain of the Case revision is mocked.
      const writes = yield* privacyStaffEntries(transaction, company).pipe(
        Effect.provideService(CoreSearchStaffWriters, staff.writers),
      );
      yield* writes.dsrCase(caseRecord, legalEntityId, refused);
      yield* writes.processingPurpose(
        { businessCode: 'NEWSLETTER_MARKETING', legalEntityId, lifecycle: 'ACTIVE', purposeId },
        refused,
      );
      yield* writes.noticeVersion(notice, legalEntityId, refused);
      const granted = privacyStaffReader([legalEntityId]);
      expect(yield* staff.search('DSR-2026-0042', granted, company)).toStrictEqual({
        ids: [caseRecord.caseRef],
        total: 1,
      });
      expect((yield* staff.search('dsr-2026', granted, company)).ids).toStrictEqual([caseRecord.caseRef]);
      expect((yield* staff.search('erasure', granted, company)).ids).toStrictEqual([caseRecord.caseRef]);
      expect((yield* staff.search('NEWSLETTER_MARKETING', granted, company)).ids).toStrictEqual([purposeId]);
      expect((yield* staff.search('obchodní', granted, company)).ids).toStrictEqual([notice.versionId]);
      expect((yield* staff.search('novink', granted, company)).ids).toStrictEqual([notice.versionId]);
      for (const reader of [privacyStaffReader(['10000000-0000-4000-8000-000000000199']), privacyStaffReader([])]) {
        for (const query of ['DSR-2026-0042', 'NEWSLETTER_MARKETING', 'obchodní']) {
          expect(yield* staff.search(query, reader, company)).toStrictEqual({ ids: [], total: 0 });
        }
      }
    }),
  );
});
