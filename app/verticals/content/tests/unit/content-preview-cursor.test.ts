import { FIRST_CONTENT_REVISION_SEQUENCE } from '@app/content-contracts/content-revision-preview';
import {
  ReadPermissionDenied,
  TrustedPrincipalContextSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { contentRevisionPreviewRead } from '../../src/api/content-revision-preview.read.ts';
import { contentRegistration } from '../../vertical.registration.ts';

const id = (value: string) => `00000000-0000-4000-8000-00000000000${value}`;
const compositionRevision = 'a'.repeat(64);
const correlationId = 'preview-cursor-test';
const principal = trustVerifiedGatewayPrincipalContext(
  Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: id('1'),
    authContextRef: 'session:preview-cursor-test',
    authMethod: 'session',
    principalId: id('2'),
    tenantId: id('3'),
  }),
  compositionRevision,
);
const contentId = id('4');
const variantId = id('5');
const revisionId = id('6');
const storedDate = '2026-10-05 12:00:00+00';
const revisionSummary = [principal.principalId, storedDate, revisionId, FIRST_CONTENT_REVISION_SEQUENCE] as const;

const fixture = (access: 'allowed' | 'denied') =>
  makeReadTestHarness({
    access,
    compositionRevision,
    executeOwnerQuery: ({ sql }) => {
      if (sql.includes('"content"."content_variant"')) {
        return Effect.succeed([[revisionId, 'PAGE', 'cs', 'NEVER_PUBLISHED', 0, null, null, null, 'TENANT', null]]);
      }
      if (sql.includes('order by')) {
        return Effect.succeed([revisionSummary]);
      }
      return Effect.succeed([[...revisionSummary, null, { blocks: [], title: 'Editorial title' }, 1, null]]);
    },
    operationTime: new Date('2026-10-05T12:00:00.000Z'),
    ownerAuthorizationDecision: access,
    ownerRegistration: contentRegistration,
    scope: { ...principal, correlationId },
  });

const request = { contentId, revisionId, variantId };

it.layer(NodeCrypto.layer, { excludeTestServices: true })((suite) => {
  suite.effect('skips the empty revision-list query while retaining the exact preview and ordinary history', () =>
    Effect.gen(function* previewCursor() {
      const harness = yield* fixture('allowed');
      const read = (input: typeof request & { readonly revisionsBeforeSequence?: number }) =>
        harness.runtime.runRead({
          input,
          principal,
          registration: contentRevisionPreviewRead,
          transport: { correlationId },
        });
      const full = yield* read(request);
      const fullQueries = harness.snapshot().ownerQueries;
      const compact = yield* read({ ...request, revisionsBeforeSequence: FIRST_CONTENT_REVISION_SEQUENCE });
      expect(full.revisions).toHaveLength(1);
      expect(compact).toEqual({ ...full, revisions: [] });
      const compactQueries = harness.snapshot().ownerQueries.slice(fullQueries.length);
      expect(compactQueries).toEqual(fullQueries.filter(({ sql }) => !sql.includes('order by')));
      expect(compactQueries).toHaveLength(fullQueries.length - 1);
    }),
  );

  suite.effect('checks the same variant permission before any owner query', () =>
    Effect.gen(function* refusedCompactPreview() {
      const harness = yield* fixture('denied');
      const failure = yield* harness.runtime
        .runRead({
          input: { ...request, revisionsBeforeSequence: FIRST_CONTENT_REVISION_SEQUENCE },
          principal,
          registration: contentRevisionPreviewRead,
          transport: { correlationId },
        })
        .pipe(Effect.flip);
      expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
      expect(harness.snapshot().ownerQueries).toEqual([]);
    }),
  );
});
