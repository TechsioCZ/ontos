import { Effect, Record, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import { makeContentApiRuntime } from '../../api/index.ts';
import {
  ChangeSelectionResultSchema,
  CreateContentResultSchema,
  CreateVariantResultSchema,
  PublishRevisionResultSchema,
  SaveRevisionResultSchema,
  WithdrawPublicationResultSchema,
} from '../../shared/action-contracts.ts';
import { captureConsoleOutput } from '../support/console-output.fixture.ts';
import { acceptedBody, mountContent, nativeServices } from '../support/production-http.fixture.ts';
import type { ContentResponse, ContentTenant, MountedContent } from '../support/production-http.fixture.ts';
import { CONTENT_CAPABILITIES, grantContentCapabilities } from '../support/roles.fixture.ts';
import { STAFF_ENTRY_TABLE, tablesHolding } from '../support/stored-text.fixture.ts';

/*
 * What Core records about Content operations over the production HTTP assembly: who, in which Tenant, on which record,
 * from which revision to which, with what outcome and under which request correlation; and that no draft text, private
 * note, internal name or signed assertion reaches a table or the console output.
 */

/** Unique per run, so a row an earlier run left in the database is never counted. */
const RUN = randomUUID();
const TITLE = `Sentinel-title-${RUN}`;
const NOTE = `Sentinel-note-${RUN}`;
const NAME = `Sentinel-name-${RUN}`;

type Evidence = Effect.Success<ContentTenant['evidence']>;

const EvidenceRowSchema = Schema.Record(Schema.String, Schema.Json);

/** Core adds the Action key and a hash of the answer to what a succeeded Action stated itself. */
const ownEvidence = ({ evidenceJson, outcome }: Evidence['audits'][number]) => {
  const stated = Schema.decodeUnknownSync(EvidenceRowSchema)(evidenceJson);
  return outcome === 'succeeded' ? Record.remove(Record.remove(stated, 'resultHash'), 'actionKey') : stated;
};

/** The audit facts one request left behind: the Action's own evidence, or Core's refusal of it. */
const auditsOf = (evidence: Evidence, { correlationId }: ContentResponse) => {
  const invocationIds = new Set(
    evidence.invocations
      .filter((invocation) => invocation.correlationId === correlationId)
      .map(({ actionInvocationId }) => actionInvocationId),
  );
  return evidence.audits
    .filter(
      ({ actionInvocationId, eventType }) =>
        invocationIds.has(actionInvocationId ?? '') &&
        (eventType === 'action.executed' || eventType === 'action.rejected'),
    )
    .map((audit) => ({
      evidence: ownEvidence(audit),
      outcome: audit.outcome,
      principalId: audit.principalId,
      targetResourceId: audit.targetResourceId,
      tenantId: audit.tenantId,
    }));
};

/** The access decisions Core recorded under one request's correlation id. */
const decisionsOf = (content: MountedContent, { correlationId }: ContentResponse) =>
  content.administrator<{
    readonly actor: string;
    readonly capability: string;
    readonly outcome: string;
    readonly target: string | null;
    readonly tenant: string;
  }>`select actor_principal_id as actor, capability_key as capability, outcome, target,
      tenant_id as tenant from core.access_decision_logs where correlation_id = ${correlationId}`.pipe(Effect.orDie);

const editor = Effect.fn('ContentTest.editor')(function* editor(content: MountedContent) {
  const { manager, reader } = content.fixture;
  yield* grantContentCapabilities(content.fixture, [
    { capabilityKeys: CONTENT_CAPABILITIES, principalId: manager.principalId },
    // The reader holds one capability, so every other attempt of theirs is a refusal.
    { capabilityKeys: ['commerce.content.content.list'], principalId: reader.principalId },
  ]);
  return { manager, reader };
});

describe('Content audit over the production HTTP assembly', () => {
  it.live(
    '1459-R6 records actor, Tenant, record, source and target revision, outcome and correlation, and no text',
    () =>
      Effect.gen(function* audit() {
        const output = yield* captureConsoleOutput;
        const content = yield* mountContent(makeContentApiRuntime);
        const { fixture, post, read } = content;
        const { manager, reader } = yield* editor(content);
        const { tenantId } = fixture;
        const credentials: string[] = [];
        const keep = <Response extends ContentResponse>(response: Response) => {
          credentials.push(response.credential);
          return response;
        };
        const act = (...request: Parameters<typeof post>) => post(...request).pipe(Effect.map(keep));

        const created = yield* act(manager, 'create-content', { internalName: NAME, kind: 'PAGE' });
        const { contentId } = yield* acceptedBody(CreateContentResultSchema, created);
        const rename = (expectedVersion: number) => ({ contentId, expectedVersion, internalName: `${NAME} renamed` });
        const renamed = yield* act(manager, 'rename-content', rename(1));
        const staleRename = yield* act(manager, 'rename-content', rename(1));
        const refusedRename = yield* act(reader, 'rename-content', rename(2));
        const variant = { contentId, language: 'cs', scope: { kind: 'TENANT' } };
        const added = yield* act(manager, 'create-variant', variant);
        const { variantId } = yield* acceptedBody(CreateVariantResultSchema, added);
        const refusedVariant = yield* act(reader, 'create-variant', { ...variant, language: 'de' });
        // A second variant the same use can be determined to, to see a switch from one variant to another.
        const otherCreated = yield* act(manager, 'create-content', { internalName: NAME, kind: 'PAGE' });
        const { contentId: otherContentId } = yield* acceptedBody(CreateContentResultSchema, otherCreated);
        const otherAdded = yield* act(manager, 'create-variant', { ...variant, contentId: otherContentId });
        const { variantId: otherVariantId } = yield* acceptedBody(CreateVariantResultSchema, otherAdded);
        const draft = (title: string, expectedHeadRevisionId?: string) => {
          const payload = { contentId, document: { blocks: [], title }, editorialNote: NOTE, variantId };
          return expectedHeadRevisionId === undefined ? payload : { ...payload, expectedHeadRevisionId };
        };
        const savedFirst = yield* act(manager, 'save-revision', draft(TITLE));
        const { revisionId: first } = yield* acceptedBody(SaveRevisionResultSchema, savedFirst);
        const savedSecond = yield* act(manager, 'save-revision', draft(`${TITLE} 2`, first));
        const { revisionId: second } = yield* acceptedBody(SaveRevisionResultSchema, savedSecond);
        const staleSave = yield* act(manager, 'save-revision', draft(`${TITLE} lost`, first));
        const refusedSave = yield* act(reader, 'save-revision', draft(`${TITLE} refused`, second));

        const publish = (revisionId: string, expectedPublicationVersion: number) => ({
          contentId,
          expectedPublicationVersion,
          revisionId,
          variantId,
        });
        const published = yield* act(manager, 'publish-revision', publish(first, 0));
        yield* acceptedBody(PublishRevisionResultSchema, published);
        const refusedPublish = yield* act(reader, 'publish-revision', publish(second, 1));
        const replaced = yield* act(manager, 'publish-revision', publish(second, 1));
        yield* acceptedBody(PublishRevisionResultSchema, replaced);
        const stalePublish = yield* act(manager, 'publish-revision', publish(first, 1));
        const withdrawal = (expectedPublicationVersion: number) => ({
          contentId,
          expectedPublicationVersion,
          variantId,
        });
        const refusedWithdrawal = yield* act(reader, 'withdraw-publication', withdrawal(2));
        const staleWithdrawal = yield* act(manager, 'withdraw-publication', withdrawal(1));

        const selection = {
          choice: 'VARIANT',
          expectedVersion: 0,
          language: 'cs',
          target: { kind: 'TENANT' },
          use: { useKey: 'about-us' },
          variantId,
        };
        const selected = yield* act(manager, 'change-selection', selection);
        yield* acceptedBody(ChangeSelectionResultSchema, selected);
        const { variantId: _selected, ...emptiedKey } = selection;
        const clear = { ...emptiedKey, choice: 'NONE', expectedVersion: 1 };
        const refusedSelection = yield* act(reader, 'change-selection', clear);
        const staleSelection = yield* act(manager, 'change-selection', { ...clear, expectedVersion: 0 });
        const staleSwitch = yield* act(manager, 'change-selection', { ...selection, variantId: otherVariantId });
        const switched = yield* act(manager, 'change-selection', {
          ...selection,
          expectedVersion: 1,
          variantId: otherVariantId,
        });
        yield* acceptedBody(ChangeSelectionResultSchema, switched);
        const emptied = yield* act(manager, 'change-selection', { ...clear, expectedVersion: 2 });
        yield* acceptedBody(ChangeSelectionResultSchema, emptied);

        const withdrawn = yield* act(manager, 'withdraw-publication', withdrawal(2));
        yield* acceptedBody(WithdrawPublicationResultSchema, withdrawn);
        const notPublished = yield* act(manager, 'withdraw-publication', withdrawal(3));
        const target = { contentId, revisionId: second, variantId };
        const previewed = yield* read(manager, 'content-revision-preview', target).pipe(Effect.map(keep));
        const refusedPreview = yield* read(reader, 'content-revision-preview', target).pipe(Effect.map(keep));
        expect(
          [
            renamed,
            staleRename,
            refusedRename,
            refusedVariant,
            staleSave,
            refusedSave,
            refusedPublish,
            stalePublish,
            refusedWithdrawal,
            staleWithdrawal,
            refusedSelection,
            staleSelection,
            staleSwitch,
            notPublished,
            previewed,
            refusedPreview,
          ].map(({ status }) => status),
        ).toEqual([200, 409, 403, 403, 409, 403, 403, 409, 403, 409, 403, 409, 409, 409, 200, 403]);

        const evidence = yield* fixture.evidence;
        const by = (
          principalId: string,
          targetResourceId: string,
          outcome: string,
          recorded: Readonly<Record<string, Schema.Json>>,
        ) => [{ evidence: recorded, outcome, principalId, targetResourceId, tenantId }];
        const applied = (targetResourceId: string, recorded: Readonly<Record<string, Schema.Json>>) =>
          by(manager.principalId, targetResourceId, 'succeeded', { ...recorded, outcome: 'APPLIED' });
        const stale = (targetResourceId: string, recorded: Readonly<Record<string, Schema.Json>>) =>
          by(manager.principalId, targetResourceId, 'succeeded', { ...recorded, outcome: 'STALE' });
        const refused = (
          targetResourceId: string,
          actionKey: string,
          recorded: Readonly<Record<string, Schema.Json>>,
        ) => by(reader.principalId, targetResourceId, 'denied', { ...recorded, actionKey });
        const record = { contentId, variantId };
        const selectionScope = 'about-us|||cs|TENANT||';

        expect(auditsOf(evidence, renamed)).toEqual(applied(contentId, { contentId, version: 2 }));
        expect(auditsOf(evidence, staleRename)).toEqual(stale(contentId, { contentId, version: 2 }));
        expect(auditsOf(evidence, refusedRename)).toEqual(
          refused(contentId, 'commerce.content.rename-content', { contentId }),
        );
        expect(auditsOf(evidence, added)).toEqual(applied(contentId, record));
        expect(auditsOf(evidence, refusedVariant)).toEqual(
          refused(contentId, 'commerce.content.create-variant', { contentId }),
        );
        expect(auditsOf(evidence, refusedSave)).toEqual(
          refused(variantId, 'commerce.content.save-revision', { ...record, baseRevisionId: second }),
        );
        expect(auditsOf(evidence, refusedWithdrawal)).toEqual(
          refused(variantId, 'commerce.content.withdraw-publication', record),
        );
        expect(auditsOf(evidence, staleWithdrawal)).toEqual(
          stale(variantId, { ...record, previousRevisionId: second, publicationVersion: 2 }),
        );
        // Nothing was Current, so there is no source revision to name.
        expect(auditsOf(evidence, notPublished)).toEqual(
          by(manager.principalId, variantId, 'succeeded', {
            ...record,
            outcome: 'NOT_PUBLISHED',
            publicationVersion: 3,
          }),
        );
        expect(auditsOf(evidence, savedFirst)).toEqual(
          applied(variantId, { ...record, revisionId: first, sequence: 1 }),
        );
        expect(auditsOf(evidence, savedSecond)).toEqual(
          applied(variantId, { ...record, baseRevisionId: first, revisionId: second, sequence: 2 }),
        );
        expect(auditsOf(evidence, staleSave)).toEqual(stale(variantId, { ...record, baseRevisionId: first }));
        expect(auditsOf(evidence, published)).toEqual(
          applied(variantId, { ...record, changePosition: 1, publicationVersion: 1, revisionId: first }),
        );
        expect(auditsOf(evidence, replaced)).toEqual(
          applied(variantId, {
            ...record,
            changePosition: expect.any(Number),
            previousRevisionId: first,
            publicationVersion: 2,
            revisionId: second,
          }),
        );
        expect(auditsOf(evidence, stalePublish)).toEqual(
          stale(variantId, { ...record, previousRevisionId: second, publicationVersion: 2, revisionId: first }),
        );
        expect(auditsOf(evidence, withdrawn)).toEqual(
          applied(variantId, {
            ...record,
            changePosition: expect.any(Number),
            publicationVersion: 3,
            revisionId: second,
          }),
        );
        expect(auditsOf(evidence, selected)).toEqual(
          applied(selectionScope, {
            ...record,
            changePosition: expect.any(Number),
            choice: 'VARIANT',
            selectionScope,
            version: 1,
          }),
        );
        // A stale attempt names what was asked for and what is determined instead.
        expect(auditsOf(evidence, staleSelection)).toEqual(
          stale(selectionScope, { choice: 'NONE', previousVariantId: variantId, selectionScope, version: 1 }),
        );
        expect(auditsOf(evidence, staleSwitch)).toEqual(
          stale(selectionScope, {
            choice: 'VARIANT',
            previousVariantId: variantId,
            selectionScope,
            variantId: otherVariantId,
            version: 1,
          }),
        );
        expect(auditsOf(evidence, switched)).toEqual(
          applied(selectionScope, {
            changePosition: expect.any(Number),
            choice: 'VARIANT',
            contentId: otherContentId,
            previousVariantId: variantId,
            selectionScope,
            variantId: otherVariantId,
            version: 2,
          }),
        );
        expect(auditsOf(evidence, emptied)).toEqual(
          applied(selectionScope, {
            changePosition: expect.any(Number),
            choice: 'NONE',
            previousVariantId: otherVariantId,
            selectionScope,
            version: 3,
          }),
        );
        expect(auditsOf(evidence, refusedPublish)).toEqual(
          refused(variantId, 'commerce.content.publish-revision', { ...record, revisionId: second }),
        );
        expect(auditsOf(evidence, refusedSelection)).toEqual(
          refused(selectionScope, 'commerce.content.change-selection', { choice: 'NONE', selectionScope }),
        );
        // A refused read is evidenced too: who asked for which record, and under which request.
        expect(
          evidence.accesses
            .filter(({ principalId }) => principalId === reader.principalId)
            .map(({ evidencePolicyKey, outcome, resultCount, targetResourceId, tenantId: tenant }) => ({
              evidencePolicyKey,
              outcome,
              resultCount,
              targetResourceId,
              tenant,
            })),
        ).toEqual([
          {
            evidencePolicyKey: 'commerce.content.api.content-revision-preview.evidence.v1',
            outcome: 'denied',
            resultCount: 0,
            targetResourceId: variantId,
            tenant: tenantId,
          },
        ]);
        expect(yield* decisionsOf(content, refusedPreview)).toEqual([
          {
            actor: reader.principalId,
            capability: 'commerce.content.revision.preview',
            outcome: 'DENIED',
            target: variantId,
            tenant: tenantId,
          },
        ]);

        // Only the stored places hold the text; no Core row, signal or other table does but the staff search entry.
        expect(yield* tablesHolding(content.administrator, [TITLE, NOTE])).toEqual(['content.content_revision']);
        const holdingName = yield* tablesHolding(content.administrator, [NAME]);
        expect(holdingName.filter((table) => table !== STAFF_ENTRY_TABLE)).toEqual(['content.content']);
        expect(yield* tablesHolding(content.administrator, credentials)).toEqual([]);
        const printed = yield* output;
        // The capture sees what the assembly itself prints for these requests.
        expect(printed).toContain('Sent HTTP response');
        expect([TITLE, NOTE, NAME, ...credentials].filter((secret) => printed.includes(secret))).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );
});
