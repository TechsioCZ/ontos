import { ContentHistoryResponseSchema } from '@app/content-contracts/content-history';
import { ContentRevisionPreviewResponseSchema } from '@app/content-contracts/content-revision-preview';
import { environmentTestAccessTarget, grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { Effect } from 'effect';
import type { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import { makeTestTenantRoleAccess } from '../../../../packages/core-runtime/src/testing/tenant-access-roles.ts';
import { makeContentApiRuntime } from '../../api/index.ts';
import {
  CreateContentResultSchema,
  CreateVariantResultSchema,
  PublishRevisionResultSchema,
  SaveRevisionResultSchema,
  WithdrawPublicationResultSchema,
} from '../../shared/action-contracts.ts';
import { acceptedBody, mountContent, nativeServices } from '../support/production-http.fixture.ts';
import { insertRestrictedRole } from '../support/roles.fixture.ts';

/*
 * Publication, preview and history permissions over the module's production HTTP assembly with real SpiceDB
 * decisions. Each permission is granted and ended separately; one Principal may hold edit and publish without any
 * second approver.
 */

const EDIT_KEYS = [
  'commerce.content.content.create',
  'commerce.content.variant.create',
  'commerce.content.revision.save',
] as const;
const PUBLICATION_KEYS = ['commerce.content.publication.publish', 'commerce.content.publication.withdraw'] as const;
const PREVIEW_KEY = 'commerce.content.revision.preview';
const HISTORY_KEY = 'commerce.content.history.read';

describe('Content publication over the production HTTP assembly', () => {
  it.live(
    '1451-S02/S03 publishes only with the publication permission, alone and without a second approver',
    () =>
      Effect.gen(function* permissions() {
        const { fixture, post } = yield* mountContent(makeContentApiRuntime);
        const { manager, tenantId } = fixture;
        const target = yield* environmentTestAccessTarget;
        // The manager edits from the start; the publication role is granted and ended on its own.
        yield* grantTestTenantRoleAccess({
          ...target,
          holders: [{ capabilityKeys: EDIT_KEYS, principalId: manager.principalId }],
          legalEntityIds: [fixture.legalEntityId],
          tenantId,
        });
        const roles = yield* makeTestTenantRoleAccess({
          ...target,
          legalEntityIds: [fixture.legalEntityId],
          principalId: manager.principalId,
          tenantId,
        });
        const publisher = yield* roles.capabilityRole(PUBLICATION_KEYS);

        const { contentId } = yield* acceptedBody(
          CreateContentResultSchema,
          yield* post(manager, 'create-content', { internalName: 'Terms', kind: 'PAGE' }),
        );
        const { variantId } = yield* acceptedBody(
          CreateVariantResultSchema,
          yield* post(manager, 'create-variant', { contentId, language: 'cs', scope: { kind: 'TENANT' } }),
        );
        const { revisionId } = yield* acceptedBody(
          SaveRevisionResultSchema,
          yield* post(manager, 'save-revision', { contentId, document: { blocks: [], title: 'Text' }, variantId }),
        );

        // S02: editing grants no publication, and the refusal changes nothing.
        const publication = { contentId, expectedPublicationVersion: 0, revisionId, variantId };
        const refused = yield* post(manager, 'publish-revision', publication);
        expect(refused.status, refused.text).toBe(403);

        // S03: the same Principal, now also a publisher, publishes directly.
        yield* publisher.grant();
        const key = randomUUID();
        const published = yield* acceptedBody(
          PublishRevisionResultSchema,
          yield* post(manager, 'publish-revision', publication, key),
        );
        expect(published).toMatchObject({ publicationVersion: 1, revisionId });
        expect((yield* post(manager, 'publish-revision', publication, key)).body).toEqual(published);
        expect((yield* post(manager, 'publish-revision', publication, null)).status).toBe(428);
        const stale = yield* post(manager, 'publish-revision', publication);
        expect([stale.status, stale.body]).toEqual([409, expect.objectContaining({ code: 'stale_version' })]);

        // Ending the role is effective on the next request, also for a replayed one.
        yield* publisher.revoke();
        const withdrawal = { contentId, expectedPublicationVersion: 1, variantId };
        expect((yield* post(manager, 'withdraw-publication', withdrawal)).status).toBe(403);
        const replayed = yield* post(manager, 'publish-revision', publication, key);
        expect([replayed.status, replayed.body]).toEqual([
          409,
          expect.objectContaining({ code: 'action_already_committed' }),
        ]);

        yield* publisher.grant();
        yield* acceptedBody(WithdrawPublicationResultSchema, yield* post(manager, 'withdraw-publication', withdrawal));
        const again = yield* post(manager, 'withdraw-publication', { ...withdrawal, expectedPublicationVersion: 2 });
        expect([again.status, again.body]).toEqual([
          409,
          expect.objectContaining({ code: 'publication_state_conflict' }),
        ]);
        const foreign = yield* post(manager, 'publish-revision', { ...publication, revisionId: randomUUID() });
        expect(foreign.status, foreign.text).toBe(404);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1451-S02 keeps who saved, who published and who chose a revision as separate recorded facts',
    () =>
      Effect.gen(function* separateActors() {
        const { fixture, post, read } = yield* mountContent(makeContentApiRuntime);
        const { manager, reader, tenantId } = fixture;
        const target = yield* environmentTestAccessTarget;
        // The author also chooses what is shown and reads the records; the publisher holds publication alone.
        yield* grantTestTenantRoleAccess({
          ...target,
          holders: [
            {
              capabilityKeys: [...EDIT_KEYS, PREVIEW_KEY, HISTORY_KEY, 'commerce.content.selection.change'],
              principalId: manager.principalId,
            },
            { capabilityKeys: ['commerce.content.publication.publish'], principalId: reader.principalId },
          ],
          legalEntityIds: [fixture.legalEntityId],
          tenantId,
        });
        const { contentId } = yield* acceptedBody(
          CreateContentResultSchema,
          yield* post(manager, 'create-content', { internalName: 'Terms', kind: 'PAGE' }),
        );
        const { variantId } = yield* acceptedBody(
          CreateVariantResultSchema,
          yield* post(manager, 'create-variant', { contentId, language: 'cs', scope: { kind: 'TENANT' } }),
        );
        const { revisionId } = yield* acceptedBody(
          SaveRevisionResultSchema,
          yield* post(manager, 'save-revision', { contentId, document: { blocks: [], title: 'Text' }, variantId }),
        );
        yield* acceptedBody(
          PublishRevisionResultSchema,
          yield* post(reader, 'publish-revision', { contentId, expectedPublicationVersion: 0, revisionId, variantId }),
        );
        const selected = yield* post(manager, 'change-selection', {
          choice: 'VARIANT',
          expectedVersion: 0,
          language: 'cs',
          target: { kind: 'TENANT' },
          use: { useKey: 'terms' },
          variantId,
        });
        expect(selected.status, selected.text).toBe(200);

        const preview = yield* acceptedBody(
          ContentRevisionPreviewResponseSchema,
          yield* read(manager, 'content-revision-preview', { contentId, revisionId, variantId }),
        );
        expect(preview.revision.authorPrincipalId).toBe(manager.principalId);
        const { events } = yield* acceptedBody(
          ContentHistoryResponseSchema,
          yield* read(manager, 'content-history', { contentId }),
        );
        expect(events.map(({ principalId, type }) => [type, principalId])).toEqual([
          ['PUBLICATION', reader.principalId],
          ['SELECTION', manager.principalId],
        ]);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );

  it.live(
    '1451-R8 shows a preview and the history only to a currently authorised reader, bound to the exact record',
    () =>
      Effect.gen(function* reads() {
        const { administrator, fixture, post, read } = yield* mountContent(makeContentApiRuntime);
        const { manager, reader, tenantId } = fixture;
        const target = yield* environmentTestAccessTarget;
        yield* grantTestTenantRoleAccess({
          ...target,
          holders: [{ capabilityKeys: [...EDIT_KEYS, ...PUBLICATION_KEYS], principalId: manager.principalId }],
          legalEntityIds: [fixture.legalEntityId],
          tenantId,
        });
        const roles = yield* makeTestTenantRoleAccess({
          ...target,
          legalEntityIds: [fixture.legalEntityId],
          principalId: manager.principalId,
          tenantId,
        });

        /** A new variant of a Content with one saved draft carrying a private note. */
        const draft = Effect.fn('ContentTest.draft')(function* draft(contentId: string, language: string) {
          const { variantId } = yield* acceptedBody(
            CreateVariantResultSchema,
            yield* post(manager, 'create-variant', { contentId, language, scope: { kind: 'TENANT' } }),
          );
          const { revisionId } = yield* acceptedBody(
            SaveRevisionResultSchema,
            yield* post(manager, 'save-revision', {
              contentId,
              document: { blocks: [], title: `Koncept ${language}` },
              editorialNote: `Poznámka ${language}`,
              variantId,
            }),
          );
          return { contentId, revisionId, variantId };
        });
        const newContent = Effect.gen(function* newContent() {
          const created = yield* post(manager, 'create-content', { internalName: 'Page', kind: 'PAGE' });
          return (yield* acceptedBody(CreateContentResultSchema, created)).contentId;
        });
        const contentId = yield* newContent;
        const czech = yield* draft(contentId, 'cs');
        const german = yield* draft(contentId, 'de');
        const elsewhere = yield* draft(yield* newContent, 'cs');

        const preview = (input: Schema.Json) => read(manager, 'content-revision-preview', input);
        const history = (input: Schema.Json) => read(manager, 'content-history', input);
        const statusAndNoText = (response: Effect.Success<ReturnType<typeof preview>>) => {
          expect(response.text).not.toContain('Koncept');
          expect(response.text).not.toContain('Poznámka');
          return response.status;
        };

        // Editing and publishing grant neither read, and a missing record is refused like an existing one.
        const missing = { contentId, revisionId: randomUUID(), variantId: randomUUID() };
        expect(
          (yield* Effect.all([preview(czech), preview(missing), history({ contentId })], { concurrency: 1 })).map(
            statusAndNoText,
          ),
        ).toEqual([403, 403, 403]);

        const previewer = yield* roles.capabilityRole([PREVIEW_KEY]);
        yield* previewer.grant();
        const shown = yield* acceptedBody(ContentRevisionPreviewResponseSchema, yield* preview(czech));
        expect(shown).toMatchObject({
          publication: { state: 'NEVER_PUBLISHED', version: 0 },
          revision: { document: { title: 'Koncept cs' }, editorialNote: 'Poznámka cs' },
          status: 'PREVIEW',
        });
        const outsideTheChain = yield* Effect.forEach(
          [
            { ...czech, revisionId: german.revisionId },
            { ...czech, revisionId: elsewhere.revisionId },
            { ...czech, contentId: elsewhere.contentId },
            missing,
          ],
          preview,
          { concurrency: 1 },
        );
        expect(outsideTheChain.map(statusAndNoText)).toEqual([404, 404, 404, 404]);
        expect((yield* preview({ ...czech, latest: true })).status).toBe(400);
        expect(statusAndNoText(yield* read(reader, 'content-revision-preview', czech))).toBe(403);

        // The identical request is refused as soon as the permission is ended.
        yield* previewer.revoke();
        expect(statusAndNoText(yield* preview(czech))).toBe(403);

        const historian = yield* roles.capabilityRole([HISTORY_KEY]);
        yield* historian.grant();
        yield* acceptedBody(
          PublishRevisionResultSchema,
          yield* post(manager, 'publish-revision', { ...czech, expectedPublicationVersion: 0 }),
        );
        const listed = yield* history({ contentId });
        expect(statusAndNoText(listed)).toBe(200);
        expect((yield* acceptedBody(ContentHistoryResponseSchema, listed)).events).toEqual([
          expect.objectContaining({
            kind: 'PUBLISHED',
            principalId: manager.principalId,
            revisionId: czech.revisionId,
            type: 'PUBLICATION',
          }),
        ]);
        expect((yield* history({ contentId: randomUUID() })).status).toBe(404);
        yield* historian.revoke();
        expect((yield* history({ contentId })).status).toBe(403);

        // A preview permission for one variant opens that variant only, and never another's revision through it.
        yield* insertRestrictedRole(administrator, {
          capabilityKeys: [PREVIEW_KEY],
          principalId: manager.principalId,
          recordKeys: [czech.variantId],
          tenantId,
        });
        yield* grantTestTenantRoleAccess({
          ...target,
          holders: [{ capabilityKeys: ['commerce.content.content.create'], principalId: reader.principalId }],
          legalEntityIds: [fixture.legalEntityId],
          tenantId,
        });
        expect((yield* preview(czech)).status).toBe(200);
        expect(statusAndNoText(yield* preview(german))).toBe(403);
        expect(statusAndNoText(yield* preview({ ...czech, revisionId: german.revisionId }))).toBe(404);
      }).pipe(Effect.scoped, Effect.provide(nativeServices)),
    120_000,
  );
});
