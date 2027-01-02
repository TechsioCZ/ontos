import { ContentHistoryResponseSchema } from '@app/content-contracts/content-history';
import { ContentManagementDetailResponseSchema } from '@app/content-contracts/content-management-detail';
import { ContentManagementListResponseSchema } from '@app/content-contracts/content-management-list';
import { ContentSelectionListResponseSchema } from '@app/content-contracts/content-selection-list';
import { environmentTestAccessTarget } from '@app/core-runtime/testing/tenant-access';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { randomUUID } from 'node:crypto';

import { linkTo, paragraph, words } from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { makeTestTenantRoleAccess } from '../../../../packages/core-runtime/src/testing/tenant-access-roles.ts';
import { makeContentApiRuntime } from '../../api/index.ts';
import {
  CreateContentResultSchema,
  CreateVariantResultSchema,
  SaveRevisionResultSchema,
} from '../../shared/action-contracts.ts';
import { publishedPage, staffOperations } from '../support/content-http.fixture.ts';
import { acceptedBody, mountContent, nativeServices, relayedClient } from '../support/production-http.fixture.ts';
import type { ContentResponse, ContentTenant } from '../support/production-http.fixture.ts';
import { CONTENT_CAPABILITIES, grantContentCapabilities, insertRestrictedRole } from '../support/roles.fixture.ts';

/*
 * Who may do what, over the module's production HTTP assembly with real SpiceDB decisions and native PostgreSQL: one
 * capability per operation, grants restricted to single records, revocation, Tenant isolation, module state and
 * machine callers.
 */

const asJson = <Value>(value: Value) => Schema.decodeUnknownSync(Schema.Json)(value);
const statusOf = ({ status }: ContentResponse) => status;
/** What a refusal or a missing record tells the caller, without the request's own correlation. */
const problemOf = ({ body, status }: ContentResponse) => ({ body, status });

/** The access-admin writer that grants and ends whole roles of one Principal, one SpiceDB projection per change. */
const rolesOf = (tenant: ContentTenant, principalId: string) =>
  environmentTestAccessTarget.pipe(
    Effect.flatMap((target) =>
      makeTestTenantRoleAccess({
        ...target,
        legalEntityIds: [tenant.legalEntityId],
        principalId,
        tenantId: tenant.tenantId,
      }),
    ),
    Effect.orDie,
  );

it.layer(nativeServices, { excludeTestServices: true })(
  'Content permissions over the production HTTP assembly',
  (suite) => {
    suite.effect(
      'page publication requires permission for both the old and new address',
      () =>
        Effect.gen(function* addressPermissions() {
          const content = yield* mountContent(makeContentApiRuntime);
          const { administrator, fixture, post, read } = content;
          const { manager, reader, tenantId } = fixture;
          yield* grantContentCapabilities(fixture, [
            { capabilityKeys: CONTENT_CAPABILITIES, principalId: manager.principalId },
          ]);
          const { contentId, revisionId, variantId } = yield* publishedPage(content, manager);
          const original = yield* post(manager, 'change-selection', {
            choice: 'VARIANT',
            expectedVersion: 0,
            language: 'cs',
            target: { kind: 'TENANT' },
            use: { useKey: 'page-stara' },
            variantId,
          });
          expect(original.status, original.text).toBe(200);
          const draft = yield* acceptedBody(
            SaveRevisionResultSchema,
            yield* post(manager, 'save-revision', {
              contentId,
              document: { blocks: [], title: 'Nové znění' },
              expectedHeadRevisionId: revisionId,
              pageAddress: { addressOnly: false, slug: 'nova' },
              variantId,
            }),
          );
          yield* insertRestrictedRole(administrator, {
            capabilityKeys: ['commerce.content.selection.change'],
            principalId: reader.principalId,
            recordKeys: ['page-nova|||cs|TENANT||'],
            tenantId,
          });
          yield* grantContentCapabilities(fixture, [
            {
              capabilityKeys: ['commerce.content.publication.publish', 'commerce.content.selection.read'],
              principalId: reader.principalId,
            },
          ]);
          const command = {
            contentId,
            expectedPublicationVersion: 1,
            pageAddress: {
              destination: { expectedVersion: 0, slug: 'nova' },
              language: 'cs',
              source: { expectedVersion: 1, slug: 'stara' },
            },
            revisionId: draft.revisionId,
            variantId,
          };
          const denied = yield* post(reader, 'publish-revision', command);
          expect(denied.status, denied.text).toBe(403);
          const detail = yield* acceptedBody(
            ContentManagementDetailResponseSchema,
            yield* read(manager, 'content-management-detail', { contentId }),
          );
          expect(detail.variants[0]).toMatchObject({
            draftSlug: 'nova',
            headRevisionId: draft.revisionId,
            publication: { publishedRevisionId: revisionId },
          });
          expect(detail.selections.map(({ use }) => use.useKey)).toEqual(['page-stara']);
          const applied = yield* post(manager, 'publish-revision', command);
          expect(applied.status, applied.text).toBe(200);
        }),
      60_000,
    );
    suite.effect(
      '1459-S02/S12 admits each operation with exactly its own capability and with no other one',
      () =>
        Effect.gen(function* matrix() {
          const content = yield* mountContent(makeContentApiRuntime);
          const { fixture } = content;
          const { manager, reader } = fixture;
          yield* grantContentCapabilities(fixture, [
            { capabilityKeys: CONTENT_CAPABILITIES, principalId: manager.principalId },
            { capabilityKeys: ['commerce.content.content.list'], principalId: reader.principalId },
          ]);
          const roles = yield* rolesOf(fixture, reader.principalId);
          // The second Principal keeps its Tenant membership and holds no role.
          yield* roles.endHeldRoles();
          const page = yield* publishedPage(content, manager);
          const operations = staffOperations(content, page);
          expect(operations.map(({ capability }) => capability).toSorted()).toEqual([...CONTENT_CAPABILITIES]);
          const attempt = Effect.forEach(operations, ({ run }) => run(reader).pipe(Effect.map(statusOf)), {
            concurrency: 1,
          });

          // A Principal of the Tenant without a grant is admitted nowhere.
          expect(yield* attempt).toEqual(operations.map(() => 403));
          for (const { capability } of operations) {
            const role = yield* roles.capabilityRole([capability]);
            yield* role.grant();
            expect({ capability, statuses: yield* attempt }).toEqual({
              capability,
              statuses: operations.map((other) => (other.capability === capability ? other.admitted : 403)),
            });
            yield* role.revoke();
          }
        }),
      300_000,
    );

    suite.effect(
      '1459-S04/S13 and 1460-S04 keeps a restricted grant on its own records, and ends it for retries and old preview links',
      () =>
        Effect.gen(function* restricted() {
          const content = yield* mountContent(makeContentApiRuntime);
          const { administrator, fixture, post, read } = content;
          const { manager, reader, tenantId } = fixture;
          yield* grantContentCapabilities(fixture, [
            { capabilityKeys: CONTENT_CAPABILITIES, principalId: manager.principalId },
          ]);
          const own = yield* publishedPage(content, manager);
          const other = yield* publishedPage(content, manager);
          // A Slovak variant of the granted Content: the grants on one variant never reach its sibling.
          const sibling = yield* acceptedBody(
            CreateVariantResultSchema,
            yield* post(manager, 'create-variant', {
              contentId: own.contentId,
              language: 'sk',
              scope: { kind: 'TENANT' },
            }),
          );
          const siblingDraft = yield* acceptedBody(
            SaveRevisionResultSchema,
            yield* post(manager, 'save-revision', {
              contentId: own.contentId,
              document: { blocks: [], title: 'Slovak draft' },
              variantId: sibling.variantId,
            }),
          );
          const selectionScope = 'about-us|||cs|TENANT||';
          yield* insertRestrictedRole(administrator, {
            capabilityKeys: [
              'commerce.content.content.read',
              'commerce.content.content.rename',
              'commerce.content.history.read',
              'commerce.content.media.read',
              'commerce.content.publication.publish',
              'commerce.content.publication.withdraw',
              'commerce.content.revision.preview',
              'commerce.content.revision.save',
              'commerce.content.selection.change',
              'commerce.content.variant.create',
            ],
            principalId: reader.principalId,
            recordKeys: [own.contentId, own.variantId, selectionScope],
            tenantId,
          });
          // Any grant of this Principal also projects the restricted role.
          yield* grantContentCapabilities(fixture, [
            { capabilityKeys: ['commerce.content.content.list'], principalId: reader.principalId },
          ]);
          const roles = yield* rolesOf(fixture, reader.principalId);

          // The list is granted, but its overview states every record's detail, history and preview.
          expect(statusOf(yield* read(reader, 'content-management-list', {}))).toBe(200);
          expect(statusOf(yield* read(reader, 'content-management-list', { overview: true }))).toBe(403);
          const overview = yield* acceptedBody(
            ContentManagementListResponseSchema,
            yield* read(manager, 'content-management-list', { overview: true }),
          );
          expect(overview.contents.every((listed) => listed.overview !== undefined)).toBe(true);

          const rename = (page: typeof own) => ({
            contentId: page.contentId,
            expectedVersion: 1,
            internalName: 'Mine',
          });
          const variant = (page: typeof own) => ({
            contentId: page.contentId,
            language: 'en',
            scope: { kind: 'TENANT' },
          });
          const draft = (page: typeof own) => ({
            contentId: page.contentId,
            document: { blocks: [], title: 'Restricted draft' },
            expectedHeadRevisionId: page.revisionId,
            variantId: page.variantId,
          });
          const revisionOf = ({ contentId, revisionId, variantId }: typeof own) => ({
            contentId,
            revisionId,
            variantId,
          });
          const publish = (page: typeof own) => ({ ...revisionOf(page), expectedPublicationVersion: 1 });
          const withdraw = ({ contentId, variantId }: typeof own) => ({
            contentId,
            expectedPublicationVersion: 1,
            variantId,
          });
          const mediaOf = ({ contentId, variantId }: typeof own) => ({ contentId, context: {}, variantId });
          const selection = {
            choice: 'VARIANT',
            expectedVersion: 0,
            language: 'cs',
            target: { kind: 'TENANT' },
            use: { useKey: 'about-us' },
            variantId: own.variantId,
          };

          // Nothing of another Content or variant, and no other use, language or target of a selection.
          const elsewhere = yield* Effect.all(
            [
              post(reader, 'rename-content', rename(other)),
              post(reader, 'create-variant', variant(other)),
              post(reader, 'save-revision', draft(other)),
              post(reader, 'publish-revision', publish(other)),
              post(reader, 'withdraw-publication', withdraw(other)),
              post(reader, 'change-selection', { ...selection, use: { useKey: 'delivery' } }),
              post(reader, 'change-selection', { ...selection, language: 'de' }),
              post(reader, 'change-selection', { ...selection, target: { channel: 'B2C', kind: 'CHANNEL' } }),
              read(reader, 'content-management-detail', { contentId: other.contentId }),
              read(reader, 'content-history', { contentId: other.contentId }),
              read(reader, 'content-revision-preview', revisionOf(other)),
              read(reader, 'content-media-current', mediaOf(other)),
            ],
            { concurrency: 1 },
          );
          expect(elsewhere.map(statusOf)).toEqual(elsewhere.map(() => 403));
          const onSibling = {
            contentId: own.contentId,
            revisionId: siblingDraft.revisionId,
            variantId: sibling.variantId,
          };
          const refusedOnSibling = yield* Effect.all(
            [
              read(reader, 'content-revision-preview', onSibling),
              read(reader, 'content-media-current', {
                contentId: own.contentId,
                context: {},
                variantId: sibling.variantId,
              }),
              post(reader, 'publish-revision', { ...onSibling, expectedPublicationVersion: 0 }),
              post(reader, 'withdraw-publication', {
                contentId: own.contentId,
                expectedPublicationVersion: 0,
                variantId: sibling.variantId,
              }),
            ],
            { concurrency: 1 },
          );
          expect(refusedOnSibling.map(statusOf)).toEqual([403, 403, 403, 403]);

          // The granted record never reaches another one's child: each answers exactly like a missing record.
          const missing = yield* read(reader, 'content-revision-preview', {
            ...revisionOf(own),
            revisionId: randomUUID(),
          });
          const crossed = yield* Effect.all(
            [
              read(reader, 'content-revision-preview', { ...revisionOf(own), revisionId: other.revisionId }),
              read(reader, 'content-revision-preview', { ...revisionOf(own), contentId: other.contentId }),
            ],
            { concurrency: 1 },
          );
          expect([missing, ...crossed].map(statusOf)).toEqual([404, 404, 404]);
          const crossedMedia = yield* read(reader, 'content-media-current', {
            ...mediaOf(own),
            contentId: other.contentId,
          });
          expect(crossedMedia.status, crossedMedia.text).toBe(404);
          expect(crossed.map(({ text }) => text.includes(other.title))).toEqual([false, false]);
          const crossedWrites = yield* Effect.all(
            [
              post(reader, 'publish-revision', { ...publish(own), revisionId: other.revisionId }),
              post(reader, 'publish-revision', { ...publish(own), contentId: other.contentId }),
              post(reader, 'save-revision', { ...draft(own), contentId: other.contentId }),
              post(reader, 'withdraw-publication', { ...withdraw(own), contentId: other.contentId }),
            ],
            { concurrency: 1 },
          );
          expect(crossedWrites.map(statusOf)).toEqual([404, 404, 404, 404]);
          const nothingSaved = yield* post(reader, 'save-revision', { ...draft(own), contentId: randomUUID() });
          expect(problemOf(crossedWrites[2] ?? missing)).toEqual(problemOf(nothingSaved));

          /*
           * Nothing is told about a record the grant does not cover: an id that does not fit the authorised record answers
           * exactly like one that names nothing.
           */
          const created = <Result extends typeof CreateContentResultSchema | typeof CreateVariantResultSchema>(
            result: Result,
            action: string,
            body: Parameters<typeof post>[2],
          ) => post(manager, action, body).pipe(Effect.flatMap((response) => acceptedBody(result, response)));
          const variantOfNew = Effect.fn('ContentTest.variantOfNew')(function* variantOfNew(
            contentBody: Parameters<typeof post>[2],
            language: string,
            scope: Parameters<typeof post>[2],
          ) {
            const { contentId } = yield* created(CreateContentResultSchema, 'create-content', contentBody);
            const { variantId } = yield* created(CreateVariantResultSchema, 'create-variant', {
              contentId,
              language,
              scope,
            });
            return { contentId, variantId };
          });
          const tenantScope = { kind: 'TENANT' };
          const subject = {
            moduleId: 'commerce.catalog',
            resourceId: randomUUID(),
            resourceType: 'commerce.catalog.product',
            tenantId,
          };
          const narrow = yield* variantOfNew({ internalName: 'Page', kind: 'PAGE' }, 'cs', {
            channel: 'B2C',
            kind: 'CHANNEL',
          });
          const copy = yield* variantOfNew(
            { internalName: 'Copy', kind: 'MARKETING_COPY', subject },
            'cs',
            tenantScope,
          );
          const germanBlock = yield* variantOfNew({ internalName: 'Block', kind: 'NAMED_BLOCK' }, 'de', tenantScope);

          const choose = (variantId: string) => post(reader, 'change-selection', { ...selection, variantId });
          const unfitting = yield* Effect.forEach(
            [randomUUID(), sibling.variantId, narrow.variantId, copy.variantId],
            choose,
            { concurrency: 1 },
          );
          expect(unfitting.map(statusOf)).toEqual([404, 404, 404, 404]);
          expect(unfitting.map(problemOf)).toEqual(unfitting.map(() => problemOf(unfitting[0] ?? missing)));

          const saving = (block: Parameters<typeof post>[2]) =>
            post(reader, 'save-revision', {
              ...draft(own),
              document: { blocks: [block], title: 'Restricted draft' },
            });
          const placing = (resourceId: string) =>
            saving({
              blockId: 'r',
              blockVariantRef: {
                moduleId: 'commerce.content',
                resourceId,
                resourceType: 'commerce.content.content-variant',
                tenantId,
              },
              type: 'blockReference',
            });
          const contentRefOf = (resourceId: string) => ({
            moduleId: 'commerce.content',
            resourceId,
            resourceType: 'commerce.content.content',
            tenantId,
          });
          const linking = (resourceId: string) =>
            saving(
              asJson(
                paragraph(
                  'p',
                  words('x'),
                  linkTo({ contentRef: contentRefOf(resourceId), type: 'content', useKey: 'u' }),
                ),
              ),
            );
          for (const [attempt, ids] of [
            [placing, [randomUUID(), other.variantId, germanBlock.variantId]],
            [linking, [randomUUID(), copy.contentId]],
          ] as const) {
            const refused = yield* Effect.forEach(ids, attempt, { concurrency: 1 });
            expect(refused.map(statusOf)).toEqual(ids.map(() => 422));
            expect(refused.map(problemOf)).toEqual(ids.map(() => problemOf(refused[0] ?? missing)));
          }

          // Every operation on the granted records, each Action under a key a retry will repeat.
          const writes = [
            ['rename-content', rename(own)],
            ['create-variant', variant(own)],
            ['save-revision', draft(own)],
            ['publish-revision', publish(own)],
            ['withdraw-publication', { ...withdraw(own), expectedPublicationVersion: 1 }],
            ['change-selection', selection],
          ] as const;
          const reads = [
            ['content-management-detail', { contentId: own.contentId }],
            ['content-history', { contentId: own.contentId }],
            ['content-revision-preview', revisionOf(own)],
          ] as const;
          const keys = writes.map(() => randomUUID());
          const retry = Effect.forEach(writes, ([action, body], index) => post(reader, action, body, keys[index]), {
            concurrency: 1,
          });
          const readAgain = Effect.forEach(reads, ([name, body]) => read(reader, name, body), { concurrency: 1 });
          const granted = yield* retry;
          expect(granted.map(statusOf)).toEqual(writes.map(() => 200));
          expect((yield* readAgain).map(statusOf)).toEqual([200, 200, 200]);

          yield* roles.endHeldRoles();
          const history = Effect.gen(function* ownHistory() {
            const response = yield* read(manager, 'content-history', { contentId: own.contentId });
            return (yield* acceptedBody(ContentHistoryResponseSchema, response)).events.length;
          });
          const eventsBefore = yield* history;

          // The same requests, keys and links: nothing is applied again and nothing of the record is disclosed.
          const replayed = yield* retry;
          expect(replayed.map(statusOf)).toEqual(writes.map(() => 409));
          expect(replayed.map(({ body }) => body)).toEqual(
            writes.map(() => expect.objectContaining({ code: 'action_already_committed' })),
          );
          expect(replayed.filter(({ text }) => text.includes('publicationVersion'))).toEqual([]);
          const oldLinks = yield* readAgain;
          expect(oldLinks.map(statusOf)).toEqual([403, 403, 403]);
          expect(oldLinks.filter(({ text }) => text.includes(own.title) || text.includes('Restricted'))).toEqual([]);
          expect(
            (yield* Effect.forEach(writes, ([action, body]) => post(reader, action, body), { concurrency: 1 })).map(
              statusOf,
            ),
          ).toEqual(writes.map(() => 403));
          expect(yield* history).toBe(eventsBefore);
        }),
      300_000,
    );

    suite.effect(
      '1459-S05 shows and changes nothing of another Tenant, whatever the caller holds in its own',
      () =>
        Effect.gen(function* tenants() {
          const content = yield* mountContent(makeContentApiRuntime);
          const { anotherTenant, fixture, post, read } = content;
          const { manager } = fixture;
          const foreign = yield* anotherTenant;
          for (const tenant of [fixture, foreign]) {
            yield* grantContentCapabilities(tenant, [
              { capabilityKeys: CONTENT_CAPABILITIES, principalId: tenant.manager.principalId },
            ]);
          }
          const page = yield* publishedPage(content, manager);
          yield* acceptedBody(ContentSelectionListResponseSchema, yield* read(manager, 'content-selection-list', {}));
          const state = Effect.gen(function* stateOfA() {
            const detail = yield* acceptedBody(
              ContentManagementDetailResponseSchema,
              yield* read(manager, 'content-management-detail', { contentId: page.contentId }),
            );
            const history = yield* acceptedBody(
              ContentHistoryResponseSchema,
              yield* read(manager, 'content-history', { contentId: page.contentId }),
            );
            return { detail, history };
          });
          const before = yield* state;
          const stranger = foreign.manager;

          const named = { contentId: page.contentId, variantId: page.variantId };
          const attempts = [
            (ids: typeof named) =>
              post(stranger, 'rename-content', { contentId: ids.contentId, expectedVersion: 1, internalName: 'Taken' }),
            (ids: typeof named) =>
              post(stranger, 'create-variant', { contentId: ids.contentId, language: 'en', scope: { kind: 'TENANT' } }),
            (ids: typeof named) =>
              post(stranger, 'save-revision', { ...ids, document: { blocks: [], title: 'Taken over' } }),
            (ids: typeof named, revisionId: string) =>
              post(stranger, 'publish-revision', { ...ids, expectedPublicationVersion: 1, revisionId }),
            (ids: typeof named) => post(stranger, 'withdraw-publication', { ...ids, expectedPublicationVersion: 1 }),
            (ids: typeof named) =>
              post(stranger, 'change-selection', {
                choice: 'VARIANT',
                expectedVersion: 0,
                language: 'cs',
                target: { kind: 'TENANT' },
                use: { useKey: 'about-us' },
                variantId: ids.variantId,
              }),
            (ids: typeof named) => read(stranger, 'content-management-detail', { contentId: ids.contentId }),
            (ids: typeof named) => read(stranger, 'content-history', { contentId: ids.contentId }),
            (ids: typeof named, revisionId: string) =>
              read(stranger, 'content-revision-preview', { ...ids, revisionId }),
          ];
          const onTheirs = yield* Effect.forEach(attempts, (attempt) => attempt(named, page.revisionId), {
            concurrency: 1,
          });
          const onNothing = yield* Effect.forEach(
            attempts,
            (attempt) => attempt({ contentId: randomUUID(), variantId: randomUUID() }, randomUUID()),
            { concurrency: 1 },
          );

          // Another Tenant's record answers exactly like one that never existed.
          expect(onTheirs.map(statusOf)).toEqual(attempts.map(() => 404));
          expect(onTheirs.map(problemOf)).toEqual(onNothing.map(problemOf));
          const listed = yield* acceptedBody(
            ContentManagementListResponseSchema,
            yield* read(stranger, 'content-management-list', {}),
          );
          expect(listed.contents).toEqual([]);
          const selections = yield* acceptedBody(
            ContentSelectionListResponseSchema,
            yield* read(stranger, 'content-selection-list', {}),
          );
          expect(selections).toEqual({ events: [], selections: [] });

          // Naming the other Tenant on the assertion selects nothing: the Principal does not exist there.
          const claimed = { ...stranger, tenantId: fixture.tenantId };
          const forged = yield* Effect.all(
            [
              read(claimed, 'content-management-list', {}),
              read(claimed, 'content-revision-preview', { ...named, revisionId: page.revisionId }),
              post(claimed, 'withdraw-publication', { ...named, expectedPublicationVersion: 1 }),
            ],
            { concurrency: 1 },
          );
          expect(forged.map(statusOf)).toEqual([403, 403, 403]);
          expect([...onTheirs, ...forged].filter(({ text }) => text.includes(page.title))).toEqual([]);
          expect(yield* state).toEqual(before);
        }),
      300_000,
    );

    suite.effect(
      '1459-R1 serves Content only in a module state that allows the operation, whatever is granted',
      () =>
        Effect.gen(function* moduleStates() {
          const content = yield* mountContent(makeContentApiRuntime);
          const { fixture, setModuleState } = content;
          const { manager, tenantId } = fixture;
          yield* grantContentCapabilities(fixture, [
            { capabilityKeys: CONTENT_CAPABILITIES, principalId: manager.principalId },
          ]);
          const page = yield* publishedPage(content, manager);
          const operations = staffOperations(content, page);
          const statuses = Effect.forEach(operations, ({ run }) => run(manager).pipe(Effect.map(statusOf)), {
            concurrency: 1,
          });
          const statusesIn = (state: string) => setModuleState(tenantId, state).pipe(Effect.andThen(statuses));

          const readOnly = yield* statusesIn('read_only');
          expect(readOnly).toEqual(operations.map(({ access, admitted }) => (access === 'read' ? admitted : 403)));
          for (const state of ['inactive', 'suspended', 'quarantined', 'archived']) {
            expect({ state, statuses: yield* statusesIn(state) }).toEqual({
              state,
              statuses: operations.map(() => 403),
            });
          }
          expect(yield* statusesIn('active')).toEqual(operations.map(({ admitted }) => admitted));
        }),
      300_000,
    );

    suite.effect(
      '1459-R1 admits the storefront client, relayed by the Storefront API edge, to the published reads only, whatever it is granted',
      () =>
        Effect.gen(function* workload() {
          const content = yield* mountContent(makeContentApiRuntime);
          const { fixture, makeWorkload } = content;
          const { manager, reader } = fixture;
          yield* grantContentCapabilities(fixture, [
            { capabilityKeys: CONTENT_CAPABILITIES, principalId: manager.principalId },
            { capabilityKeys: CONTENT_CAPABILITIES, principalId: reader.principalId },
          ]);
          const page = yield* publishedPage(content, manager);
          const operations = staffOperations(content, page);
          const statuses = (caller: ContentTenant['reader']) =>
            Effect.forEach(operations, ({ run }) => run(caller).pipe(Effect.map(statusOf)), { concurrency: 1 });

          // As a person, these grants open every operation.
          expect(yield* statuses(reader)).toEqual(operations.map(({ admitted }) => admitted));
          // The storefront client holds Core's binding and keeps the same role: the staff operations still admit people
          // only, and the published reads admit it by its binding, but only when the edge relays it. Its own call is
          // refused everywhere: the client's own key never reaches an owner.
          yield* makeWorkload(reader, 'commerce.storefront-client');
          expect(yield* statuses(reader)).toEqual(operations.map(() => 403));
          expect(yield* statuses(relayedClient(reader))).toEqual(
            operations.map(({ admitted, machine }) => (machine === true ? admitted : 403)),
          );
        }),
      300_000,
    );
  },
);
