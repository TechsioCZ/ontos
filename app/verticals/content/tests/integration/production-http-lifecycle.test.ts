import { environmentTestAccessTarget, grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { Effect } from 'effect';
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

/*
 * Publication permissions over the module's production HTTP assembly with real SpiceDB decisions: edit and publish
 * are granted and revoked separately, and one Principal may hold both without any second approver.
 */

const EDIT_KEYS = [
  'commerce.content.content.create',
  'commerce.content.variant.create',
  'commerce.content.revision.save',
] as const;
const PUBLICATION_KEYS = ['commerce.content.publication.publish', 'commerce.content.publication.withdraw'] as const;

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
});
