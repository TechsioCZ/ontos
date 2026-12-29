import type { ContentKind } from '@app/content-contracts/content';
import { PublishedWordingResponseSchema } from '@app/content-contracts/published-wording';
import { DateTime, Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { createHash, randomUUID } from 'node:crypto';

import { linkTo, paragraph, words } from '../../../../packages/content-contracts/tests/support/document.fixture.ts';
import { makeContentApiRuntime } from '../../api/index.ts';
import {
  CreateContentResultSchema,
  CreateVariantResultSchema,
  PublishRevisionResultSchema,
  SaveRevisionResultSchema,
} from '../../shared/action-contracts.ts';
import { acceptedBody, mountContent, nativeServices, relayedClient } from '../support/production-http.fixture.ts';
import type { ContentResponse, ContentTenant } from '../support/production-http.fixture.ts';
import { CONTENT_CAPABILITIES, grantContentCapabilities, insertRestrictedRole } from '../support/roles.fixture.ts';
import { tablesHolding } from '../support/stored-text.fixture.ts';

/*
 * The exact published wording of legal and service texts over the module's production HTTP assembly with real SpiceDB
 * decisions and native PostgreSQL. It is Content's own publication record only: nothing here is evidence of a Privacy
 * Notice, of anyone having been given or having accepted a text, or of a text being lawful.
 */

const WORDING_KEY = 'commerce.content.wording.read';
const asJson = <Value>(value: Value) => Schema.decodeUnknownSync(Schema.Json)(value);
const sha256 = (text: string) => createHash('sha256').update(text, 'utf-8').digest('hex');
const statusOf = ({ status }: ContentResponse) => status;
const memberNames = <Body>(body: Body) =>
  Object.keys(Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(body)).toSorted();

type Principal = ContentTenant['manager'];

/** A Tenant whose one Principal may edit, publish and read every Content, and the operations of these tests. */
const editorial = Effect.fnUntraced(function* editorial() {
  const content = yield* mountContent(makeContentApiRuntime);
  const { fixture, post, read } = content;
  const { manager } = fixture;
  yield* grantContentCapabilities(fixture, [
    { capabilityKeys: CONTENT_CAPABILITIES, principalId: manager.principalId },
  ]);

  const newContent = Effect.fnUntraced(function* newContent(kind: ContentKind) {
    const created = yield* post(manager, 'create-content', { internalName: kind, kind });
    return (yield* acceptedBody(CreateContentResultSchema, created)).contentId;
  });
  const variantOf = Effect.fnUntraced(function* variantOf(contentId: string, language = 'cs') {
    const created = yield* post(manager, 'create-variant', { contentId, language, scope: { kind: 'TENANT' } });
    return { contentId, variantId: (yield* acceptedBody(CreateVariantResultSchema, created)).variantId };
  });
  const newVariant = (kind: ContentKind, language?: string) =>
    newContent(kind).pipe(Effect.flatMap((contentId) => variantOf(contentId, language)));
  const save = Effect.fnUntraced(function* save<Document>(
    target: Effect.Success<ReturnType<typeof variantOf>>,
    document: Document,
    expectedHeadRevisionId?: string,
  ) {
    const base = { ...target, document };
    const saved = yield* post(
      manager,
      'save-revision',
      asJson(expectedHeadRevisionId === undefined ? base : { ...base, expectedHeadRevisionId }),
    );
    return (yield* acceptedBody(SaveRevisionResultSchema, saved)).revisionId;
  });
  const publish = Effect.fnUntraced(function* publish(
    target: Effect.Success<ReturnType<typeof variantOf>>,
    revisionId: string,
    expectedPublicationVersion = 0,
    publisher: Principal = manager,
  ) {
    const published = yield* post(publisher, 'publish-revision', { ...target, expectedPublicationVersion, revisionId });
    return yield* acceptedBody(PublishRevisionResultSchema, published);
  });
  const withdraw = Effect.fnUntraced(function* withdraw(
    target: Effect.Success<ReturnType<typeof variantOf>>,
    expectedPublicationVersion: number,
  ) {
    const response = yield* post(manager, 'withdraw-publication', { ...target, expectedPublicationVersion });
    expect(response.status, response.text).toBe(200);
  });
  const wording = <Input>(input: Input, principal: Principal = manager) =>
    read(principal, 'published-wording', asJson(input));
  const answered = <Input>(input: Input) =>
    wording(input).pipe(Effect.flatMap((response) => acceptedBody(PublishedWordingResponseSchema, response)));
  /** Lets the reader, who writes none of the revisions, publish them: who published is then no author. */
  const { reader } = fixture;
  const grantReaderPublishing = grantContentCapabilities(fixture, [
    { capabilityKeys: ['commerce.content.publication.publish'], principalId: reader.principalId },
  ]);
  /** When Content recorded the publication of one revision, as stored. */
  const publishedAtOf = (revisionId: string) =>
    content.administrator<{ readonly recorded_at: Date }>`
      select recorded_at from content.publication_event
      where revision_id = ${revisionId} and kind = 'PUBLISHED'`.pipe(
      Effect.map(([row]) => DateTime.formatIso(DateTime.makeUnsafe(row?.recorded_at ?? 0))),
      Effect.orDie,
    );
  return {
    ...content,
    answered,
    grantReaderPublishing,
    manager,
    newContent,
    newVariant,
    publish,
    publishedAtOf,
    reader,
    save,
    variantOf,
    withdraw,
    wording,
  };
});

const blockPlace = (blockId: string, tenantId: string, variantId: string) => ({
  blockId,
  blockVariantRef: {
    moduleId: 'commerce.content',
    resourceId: variantId,
    resourceType: 'commerce.content.content-variant',
    tenantId,
  },
  type: 'blockReference',
});

const terms = (text: string) => ({ blocks: [paragraph('terms', words(text))], title: 'Obchodní podmínky' });

it.layer(nativeServices, { excludeTestServices: true })(
  'the published wording over the production HTTP assembly',
  (suite) => {
    suite.effect(
      '1452-S01/S02 states who published which exact revision, without a second approver or any legal claim',
      () =>
        Effect.gen(function* publisher() {
          const content = yield* editorial();
          const { administrator, answered, fixture, newVariant, publish, publishedAtOf, reader, save, wording } =
            content;
          const { tenantId } = fixture;
          yield* content.grantReaderPublishing;
          const page = yield* newVariant('LEGAL_PAGE');
          const revisionId = yield* save(page, {
            blocks: [
              paragraph(
                'terms',
                words('Zboží lze vrátit do 14 dnů. Viz '),
                linkTo({ type: 'external', url: 'https://example.org/vraceni' }, 'postup'),
                words('.'),
              ),
            ],
            legal: { context: 'Prodej na dálku', purpose: 'Informační povinnost' },
            title: 'Obchodní podmínky',
          });
          // Saving published nothing, so there is no wording yet.
          expect(statusOf(yield* wording(page))).toBe(409);

          // One Principal, not the author, publishes directly: no second approver and no approval request.
          const publication = yield* publish(page, revisionId, 0, reader);
          expect(Object.keys(publication).toSorted()).toEqual([
            'changePosition',
            'contentId',
            'publicationVersion',
            'revisionId',
            'variantId',
          ]);
          const response = yield* wording(page);
          const stated = yield* acceptedBody(PublishedWordingResponseSchema, response);
          const text = 'Obchodní podmínky\n\nZboží lze vrátit do 14 dnů. Viz postup <https://example.org/vraceni>.';

          // Exactly these facts, and no statement about lawfulness, review, approval, receipt or acceptance.
          expect(memberNames(response.body)).toEqual([
            'assetRefs',
            'blockRevisions',
            'changePosition',
            'contentId',
            'exceedsNoticeWordingLimit',
            'externalLinkUrls',
            'language',
            'legal',
            'publishedAt',
            'publishedByPrincipalId',
            'renderingVersion',
            'revisionId',
            'variantId',
            'wording',
            'wordingSha256',
          ]);
          expect(stated).toMatchObject({
            ...page,
            assetRefs: [],
            blockRevisions: [],
            // The new external link is a second change after the publication itself.
            changePosition: (publication.changePosition ?? 0) + 1,
            exceedsNoticeWordingLimit: false,
            externalLinkUrls: ['https://example.org/vraceni'],
            language: 'cs',
            legal: { context: 'Prodej na dálku', purpose: 'Informační povinnost' },
            publishedByPrincipalId: reader.principalId,
            renderingVersion: 1,
            revisionId,
            wording: text,
            wordingSha256: sha256(text),
          });

          // The Tenant, the actor and the exact revision are what is recorded.
          const recorded = yield* administrator`
          select tenant_id, principal_id, revision_id from content.publication_event
          where variant_id = ${page.variantId}`.pipe(Effect.orDie);
          expect(recorded).toEqual([
            { principal_id: reader.principalId, revision_id: revisionId, tenant_id: tenantId },
          ]);
          expect(DateTime.formatIso(stated.publishedAt)).toBe(yield* publishedAtOf(revisionId));
          const holding = yield* tablesHolding(administrator, [tenantId]);
          expect(holding).toContain('content.publication_event');
          expect(holding.filter((table) => table.includes('approv'))).toEqual([]);
          expect(yield* answered(page)).toEqual(stated);

          // The language is the variant's own.
          const german = yield* newVariant('LEGAL_PAGE', 'de');
          yield* publish(german, yield* save(german, { blocks: [], title: 'Geschäftsbedingungen' }));
          expect(yield* answered(german)).toMatchObject({ language: 'de', wording: 'Geschäftsbedingungen' });
        }),
      120_000,
    );

    suite.effect(
      '1452-S03 a reference to the first terms keeps their wording after a new revision and a withdrawal',
      () =>
        Effect.gen(function* history() {
          const { answered, newVariant, publish, save, withdraw, wording } = yield* editorial();
          const page = yield* newVariant('LEGAL_PAGE');
          const first = yield* save(page, terms('Lhůta je 14 dnů.'));
          yield* publish(page, first);
          const kept = yield* answered(page);
          // Nothing else was written, so the next position is not reached yet: the page is published now and would
          // answer, but what that position publishes can still change.
          expect(statusOf(yield* wording({ ...page, atPosition: kept.changePosition + 1 }))).toBe(409);
          expect(yield* answered({ ...page, atPosition: kept.changePosition })).toEqual(kept);
          const second = yield* save(page, terms('Lhůta je 30 dnů.'), first);
          // A draft changes no published wording.
          expect(yield* answered(page)).toEqual(kept);
          yield* publish(page, second, 1);

          const current = yield* answered(page);
          expect(current.revisionId).toBe(second);
          expect(current.wordingSha256).not.toBe(kept.wordingSha256);
          const reference = { ...page, atPosition: kept.changePosition, revisionId: first };
          expect(yield* answered(reference)).toEqual(kept);
          expect((yield* answered({ ...page, revisionId: second })).wording).toBe(current.wording);

          yield* withdraw(page, 2);
          expect(statusOf(yield* wording(page))).toBe(409);
          expect(statusOf(yield* wording({ ...page, revisionId: second }))).toBe(409);
          expect(yield* answered(reference)).toEqual(kept);
          expect(yield* answered({ ...page, atPosition: current.changePosition })).toEqual(current);

          // A revision is answered only where it was the published one; nothing is stated for another moment.
          const refused = yield* Effect.forEach(
            [
              { ...page, revisionId: first },
              { ...page, atPosition: kept.changePosition, revisionId: second },
              { ...page, atPosition: kept.changePosition - 1 },
            ],
            (input) => wording(input),
            { concurrency: 1 },
          );
          expect(refused.map(statusOf)).toEqual([409, 409, 409]);
          for (const { text } of refused) {
            expect(text).not.toContain('Lhůta');
          }

          const other = yield* newVariant('LEGAL_PAGE');
          const otherRevision = yield* save(other, terms('Jiné podmínky.'));
          const missing = yield* Effect.forEach(
            [
              { ...page, revisionId: otherRevision },
              { ...page, atPosition: kept.changePosition, revisionId: randomUUID() },
              { ...page, contentId: other.contentId },
              { ...page, variantId: randomUUID() },
            ],
            (input) => wording(input),
            { concurrency: 1 },
          );
          expect(missing.map(statusOf)).toEqual([404, 404, 404, 404]);
          expect(statusOf(yield* wording({ ...page, language: 'en' }))).toBe(400);
        }),
      120_000,
    );

    suite.effect(
      '1451-R6 a placed block is stated as it was published then, and a withdrawn one is never revived',
      () =>
        Effect.gen(function* placedBlock() {
          const content = yield* editorial();
          const { answered, fixture, manager, newVariant, publish, publishedAtOf, reader, save, withdraw, wording } =
            content;
          yield* content.grantReaderPublishing;
          const block = yield* newVariant('NAMED_BLOCK');
          const firstBlock = yield* save(block, {
            blocks: [paragraph('a', words('Ulice 1'))],
            title: 'Adresa pro vrácení',
          });
          const page = yield* newVariant('SERVICE_PAGE');
          const placed = yield* save(page, {
            blocks: [
              paragraph('intro', words('Zboží zašlete sem:')),
              blockPlace('address', fixture.tenantId, block.variantId),
            ],
            title: 'Vrácení zboží',
          });
          yield* publish(page, placed);
          // The placed block was never published, so there is no complete wording.
          expect(statusOf(yield* wording(page))).toBe(409);

          yield* publish(block, firstBlock);
          const kept = yield* answered(page);
          expect(kept).toMatchObject({
            blockRevisions: [{ ...block, publishedByPrincipalId: manager.principalId, revisionId: firstBlock }],
            wording: 'Vrácení zboží\n\nZboží zašlete sem:\n\nAdresa pro vrácení\n\nUlice 1',
          });

          const secondBlock = yield* save(
            block,
            { blocks: [paragraph('a', words('Ulice 2'))], title: 'Adresa pro vrácení' },
            firstBlock,
          );
          // Someone else publishes the block later: its text is stated as theirs, the page revision as its own publisher's.
          yield* publish(block, secondBlock, 1, reader);
          const current = yield* answered(page);
          expect(current).toMatchObject({
            blockRevisions: [{ ...block, publishedByPrincipalId: reader.principalId, revisionId: secondBlock }],
            publishedAt: kept.publishedAt,
            publishedByPrincipalId: manager.principalId,
            revisionId: placed,
          });
          expect(current.blockRevisions.map(({ publishedAt }) => DateTime.formatIso(publishedAt))).toEqual([
            yield* publishedAtOf(secondBlock),
          ]);
          expect(current.wordingSha256).not.toBe(kept.wordingSha256);
          const earlier = { ...page, atPosition: kept.changePosition };
          expect(yield* answered(earlier)).toEqual(kept);

          yield* withdraw(block, 2);
          expect(statusOf(yield* wording(page))).toBe(409);
          // Neither the withdrawn text nor an older one stands in for it, and what was published before stays stated.
          expect(statusOf(yield* wording({ ...page, atPosition: current.changePosition + 1 }))).toBe(409);
          expect(yield* answered(earlier)).toEqual(kept);
          expect(yield* answered({ ...page, atPosition: current.changePosition })).toEqual(current);
        }),
      120_000,
    );

    suite.effect(
      '1452-R7 names the files, purpose and context of a text beside its wording, which holds no file',
      () =>
        Effect.gen(function* attachments() {
          const { answered, fixture, newVariant, publish, save } = yield* editorial();
          const { tenantId } = fixture;
          const asset = () => ({
            moduleId: 'core.media',
            resourceId: randomUUID(),
            resourceType: 'core.media.asset',
            tenantId,
          });
          const attached = asset();
          const sealed = asset();
          const block = yield* newVariant('NAMED_BLOCK');
          yield* publish(
            block,
            yield* save(block, {
              blocks: [{ assetRef: sealed, blockId: 'seal', decorative: true, type: 'mediaPlacement' }],
              title: 'Pečeť',
            }),
          );
          const page = yield* newVariant('LEGAL_PAGE');
          const legal = { context: 'Registrace', purpose: 'Smluvní podmínky' };
          yield* publish(
            page,
            yield* save(page, {
              blocks: [
                { assetRef: attached, blockId: 'file', type: 'mediaPlacement' },
                blockPlace('seal', tenantId, block.variantId),
              ],
              legal,
              title: 'Podmínky',
            }),
          );

          expect(yield* answered(page)).toMatchObject({
            assetRefs: [attached, sealed],
            externalLinkUrls: [],
            legal,
            wording: 'Podmínky\n\nPečeť',
          });
        }),
      120_000,
    );

    suite.effect(
      'refuses with no text a wording that cannot be stated whole',
      () =>
        Effect.gen(function* notStatable() {
          const { fixture, newVariant, publish, save, wording } = yield* editorial();
          const block = yield* newVariant('NAMED_BLOCK');
          const columns = Array.from({ length: 12 }, (_, index) => ({
            header: 'Sloupec'.repeat(40),
            key: `column-${index}`,
            unit: 'jednotka'.repeat(120),
          }));
          const rows = Array.from({ length: 100 }, (_, index) => ({
            cells: {},
            label: 'Řádek',
            rowId: `row-${index}`,
          }));
          yield* publish(
            block,
            yield* save(block, {
              blocks: [{ blockId: 'table', columns, rows, type: 'comparisonTable' }],
              title: 'Tabulka',
            }),
          );
          // One table block placed twenty times.
          const page = yield* newVariant('LEGAL_PAGE');
          const places = Array.from({ length: 20 }, (_, index) =>
            blockPlace(`place-${index}`, fixture.tenantId, block.variantId),
          );
          yield* publish(page, yield* save(page, { blocks: places, title: 'Příliš dlouhé' }));
          // An entry that is only a link to a record would leave no trace in the text.
          const collection = yield* newVariant('COLLECTION');
          const productRef = {
            moduleId: 'commerce.catalog',
            resourceId: randomUUID(),
            resourceType: 'commerce.catalog.product',
            tenantId: fixture.tenantId,
          };
          yield* publish(
            collection,
            yield* save(collection, {
              blocks: [{ blockId: 'item', target: { productRef, type: 'product' }, type: 'collectionItem' }],
              title: 'Výběr',
            }),
          );

          for (const target of [page, collection]) {
            const response = yield* wording(target);
            expect(response.status, response.text.slice(0, 500)).toBe(422);
            expect(response.text.length).toBeLessThan(1000);
            expect(response.text).not.toMatch(/Sloupec|Příliš|Výběr/u);
          }
        }),
      120_000,
    );

    suite.effect(
      '1449-S09/1452-S04/S09 publishing, opening and reading a legal page writes nothing in Privacy and keeps no second copy of it',
      () =>
        Effect.gen(function* boundary() {
          const content = yield* editorial();
          const { administrator, answered, fixture, makeWorkload, newVariant, post, publish, read, save } = content;
          const { manager, reader: storefront, tenantId } = fixture;
          yield* makeWorkload(storefront, 'commerce.storefront-client');
          const page = yield* newVariant('LEGAL_PAGE');
          const sentinel = `soukromi-${randomUUID()}`;
          const revisionId = yield* save(page, terms(`Informace o zpracování údajů ${sentinel}`));
          yield* publish(page, revisionId);
          expect((yield* answered(page)).wording).toContain(sentinel);
          const preview = yield* read(manager, 'content-revision-preview', { ...page, revisionId });
          expect(preview.status, preview.text).toBe(200);
          // The page is then opened as a storefront opens it: chosen for a use and read through the published read.
          const selected = yield* post(manager, 'change-selection', {
            choice: 'VARIANT',
            expectedVersion: 0,
            language: 'cs',
            target: { kind: 'TENANT' },
            use: { useKey: 'privacy' },
            variantId: page.variantId,
          });
          expect(selected.status, selected.text).toBe(200);
          const opened = yield* read(relayedClient(storefront), 'published-content', {
            context: {},
            language: 'cs',
            use: { useKey: 'privacy' },
          });
          expect(opened.body, opened.text).toMatchObject({ outcome: 'PUBLISHED' });
          expect(opened.text).toContain(sentinel);

          // The wording is stored once, in Content's own immutable revision, and nowhere else.
          expect(yield* tablesHolding(administrator, [sentinel])).toEqual(['content.content_revision']);
          // No Notice Version, Provision, Consent, acceptance or evidence record of this Tenant exists anywhere.
          const holding = yield* tablesHolding(administrator, [tenantId]);
          expect(holding).toContain('content.publication_event');
          expect(
            holding.filter(
              (table) =>
                table.startsWith('privacy.') ||
                table === 'core.evidence_references' ||
                table === 'core.access_consent_snapshots',
            ),
          ).toEqual([]);
          // Nothing is signalled to another owner either.
          const { outbox } = yield* fixture.evidence;
          expect(outbox.map(({ topic }) => topic).filter((topic) => !topic.startsWith('commerce.content.'))).toEqual(
            [],
          );
        }),
      120_000,
    );

    suite.effect(
      'states the whole wording and flags what a Privacy Notice Version cannot hold',
      () =>
        Effect.gen(function* oversized() {
          const { answered, newVariant, publish, save } = yield* editorial();
          const page = yield* newVariant('LEGAL_PAGE');
          const long = Array.from({ length: 11 }, (_, index) => paragraph(`part-${index}`, words('x'.repeat(10_000))));
          yield* publish(page, yield* save(page, { blocks: long, title: 'Dlouhé' }));
          const stated = yield* answered(page);
          expect(stated.exceedsNoticeWordingLimit).toBe(true);
          expect(stated.wording).toHaveLength('Dlouhé'.length + 11 * 10_002);
          expect(stated.wordingSha256).toBe(sha256(stated.wording));
        }),
      120_000,
    );

    suite.effect(
      'is answered only to a holder of the wording permission for exactly that variant',
      () =>
        Effect.gen(function* permission() {
          const content = yield* editorial();
          const { administrator, anotherTenant, fixture, newVariant, publish, save, wording } = content;
          const { reader, tenantId } = fixture;
          const page = yield* newVariant('LEGAL_PAGE');
          const german = yield* newVariant('LEGAL_PAGE', 'de');
          for (const variant of [page, german]) {
            yield* publish(variant, yield* save(variant, terms('Chráněné znění')));
          }
          // A Principal of the Tenant without the permission is refused alike for existing and missing targets.
          const missing = { contentId: randomUUID(), variantId: randomUUID() };
          for (const input of [page, missing]) {
            const refused = yield* wording(input, reader);
            expect(refused.status, refused.text).toBe(403);
            expect(refused.text).not.toContain('Chráněné');
          }

          yield* insertRestrictedRole(administrator, {
            capabilityKeys: [WORDING_KEY],
            principalId: reader.principalId,
            recordKeys: [page.variantId],
            tenantId,
          });
          // The next role change projects the restricted role.
          yield* grantContentCapabilities(fixture, [
            { capabilityKeys: ['commerce.content.content.list'], principalId: reader.principalId },
          ]);
          expect(statusOf(yield* wording(page, reader))).toBe(200);
          expect(statusOf(yield* wording(german, reader))).toBe(403);

          const elsewhere = yield* anotherTenant;
          yield* grantContentCapabilities(elsewhere, [
            { capabilityKeys: [WORDING_KEY], principalId: elsewhere.manager.principalId },
          ]);
          const foreign = yield* wording(page, elsewhere.manager);
          expect(foreign.status, foreign.text).toBe(404);
          expect(foreign.text).not.toContain('Chráněné');
        }),
      120_000,
    );
  },
);
