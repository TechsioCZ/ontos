import { environmentTestAccessTarget, grantTestTenantRoleAccess } from '@app/core-runtime/testing/tenant-access';
import { Effect } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import { makeContentApiRuntime } from '../../api/index.ts';
import {
  ChangeSelectionResultSchema,
  CreateContentResultSchema,
  CreateVariantResultSchema,
  RenameContentResultSchema,
  SaveRevisionResultSchema,
} from '../../shared/action-contracts.ts';
import { acceptedBody as accepted, mountContent, nativeServices } from '../support/production-http.fixture.ts';

/*
 * Every Content Action over the module's production HTTP assembly: Shell-shaped signed assertions, durable redemption,
 * the production access decision against real SpiceDB and native PostgreSQL. The Shell issuing the assertion is not
 * run; the test signs with a key the runtime is configured to trust.
 */

const AUTHORING_KEYS = [
  'commerce.content.content.create',
  'commerce.content.content.rename',
  'commerce.content.variant.create',
  'commerce.content.revision.save',
  'commerce.content.selection.change',
];

it.layer(nativeServices, { excludeTestServices: true })(
  'Content Actions over the production HTTP assembly',
  (suite) => {
    suite.effect(
      'serves every authoring and selection Action to a granted editor and no other',
      () =>
        Effect.gen(function* journey() {
          const { administrator, fixture, post } = yield* mountContent(makeContentApiRuntime);
          const { manager, reader, tenantId } = fixture;
          yield* grantTestTenantRoleAccess({
            ...(yield* environmentTestAccessTarget),
            holders: [
              { capabilityKeys: AUTHORING_KEYS, principalId: manager.principalId },
              { capabilityKeys: ['commerce.content.content.create'], principalId: reader.principalId },
            ],
            legalEntityIds: [fixture.legalEntityId],
            tenantId,
          });
          const key = randomUUID();
          const newPage = { internalName: 'About us', kind: 'PAGE' };
          const created = yield* accepted(
            CreateContentResultSchema,
            yield* post(manager, 'create-content', newPage, key),
          );
          expect((yield* post(manager, 'create-content', newPage, key)).body).toEqual(created);
          const { contentId } = created;
          yield* accepted(
            RenameContentResultSchema,
            yield* post(manager, 'rename-content', { contentId, expectedVersion: 1, internalName: 'Our story' }),
          );
          const { variantId } = yield* accepted(
            CreateVariantResultSchema,
            yield* post(manager, 'create-variant', { contentId, language: 'cs', scope: { kind: 'TENANT' } }),
          );
          const draft = { contentId, document: { blocks: [], title: 'Tajný nadpis' }, variantId };
          const saved = yield* post(manager, 'save-revision', draft);
          yield* accepted(SaveRevisionResultSchema, saved);
          expect(saved.text).not.toContain('Tajný');
          const stale = yield* post(manager, 'save-revision', draft);
          expect([stale.status, stale.body]).toEqual([409, expect.objectContaining({ code: 'stale_revision' })]);
          expect(stale.text).not.toContain('Tajný');

          const selection = { expectedVersion: 0, language: 'cs', use: { useKey: 'about-us' } };
          expect(
            yield* accepted(
              ChangeSelectionResultSchema,
              yield* post(manager, 'change-selection', {
                ...selection,
                choice: 'VARIANT',
                target: { kind: 'TENANT' },
                variantId,
              }),
            ),
          ).toEqual({ changePosition: 1, version: 1 });

          // No Storefront owner is deployed beside this assembly, so none is confirmed; removing needs no confirmation.
          const storefront = { channel: 'B2C', kind: 'STOREFRONT', storefrontAppId: 'shop-cz' };
          const blocked = yield* post(manager, 'change-selection', {
            ...selection,
            choice: 'NONE',
            target: storefront,
          });
          expect([blocked.status, blocked.body]).toEqual([
            503,
            expect.objectContaining({ code: 'storefront_context_unavailable', retryable: true }),
          ]);
          expect(
            yield* accepted(
              ChangeSelectionResultSchema,
              yield* post(manager, 'change-selection', { ...selection, choice: 'UNSET', target: storefront }),
            ),
          ).toEqual({ version: 0 });

          // A full Content takes no further variant, answered as a refusal that a retry cannot change.
          yield* administrator`insert into content.content_variant (tenant_id, content_id, language, scope_kind)
          select ${tenantId}, ${contentId}, 'cs-x-s' || n, 'TENANT' from generate_series(2, 500) as n`.pipe(
            Effect.orDie,
          );
          const full = yield* post(manager, 'create-variant', { contentId, language: 'sk', scope: { kind: 'TENANT' } });
          expect([full.status, full.body]).toEqual([422, expect.objectContaining({ code: 'variant_limit_reached' })]);

          // A Market, hostname or any other unknown member is refused, not ignored.
          const excess = yield* post(manager, 'create-variant', {
            contentId,
            language: 'de',
            scope: { kind: 'TENANT', market: 'cz' },
          });
          expect(excess.status, excess.text).toBe(400);
          expect((yield* post(manager, 'create-content', newPage, null)).status).toBe(428);

          // Holding one capability grants no other.
          yield* accepted(CreateContentResultSchema, yield* post(reader, 'create-content', newPage));
          const refused = yield* Effect.forEach(
            [
              ['rename-content', { contentId, expectedVersion: 2, internalName: 'Taken over' }],
              ['create-variant', { contentId, language: 'de', scope: { kind: 'TENANT' } }],
              ['save-revision', draft],
              ['change-selection', { ...selection, choice: 'NONE', expectedVersion: 1, target: { kind: 'TENANT' } }],
            ] as const,
            ([action, body]) => post(reader, action, body),
            { concurrency: 1 },
          );
          expect(refused.map(({ status }) => status)).toEqual([403, 403, 403, 403]);
        }),
      120_000,
    );
  },
);
