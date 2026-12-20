/*
 * D23 Content acceptance (#1462): cases C4-01 to C4-10 and the D23 share of C4-11, composed, with C4-08 (a) to (c) of
 * #1456. See
 * `support/content-acceptance-world.spec.mts` for what is real and what is a fixture. No case skips: a case this run cannot
 * execute fails, and what depends on another owner or an open decision is not a case here but is listed as such in the
 * evidence record (`scripts/ci/content-acceptance-evidence.mts`).
 *
 * Needs the built (`.output`) Content and Privacy servers, the Shell's built runtime contract and the published
 * contracts of Privacy's required owners from one commit, PostgreSQL with every migration, SpiceDB and the object
 * store emulator the run script names.
 */
import { createHash, randomUUID } from 'node:crypto';

import { NodeChildProcessSpawner, NodeCrypto, NodeServices } from '@effect/platform-node';
import { DateTime, Effect, Exit, Layer, Option, Schedule, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { FetchHttpClient } from 'effect/http';
import { Reactivity } from 'effect/reactivity';

import { GrantPublicUseResultSchema } from '../../packages/core-runtime/src/media/public-use-contract.ts';
import { ContentChangesResponseSchema } from '../../packages/content-contracts/src/apis/content-changes.ts';
import { ContentExternalDomainsResponseSchema } from '../../packages/content-contracts/src/apis/content-external-domains.ts';
import { PublishedContentResponseSchema } from '../../packages/content-contracts/src/apis/published-content.ts';
import { PublishedContentSetResponseSchema } from '../../packages/content-contracts/src/apis/published-content-set.ts';
import { ContentMediaCurrentResponseSchema } from '../../packages/content-contracts/src/apis/content-media-current.ts';
import type { ContentMediaCurrentResponse } from '../../packages/content-contracts/src/apis/content-media-current.ts';
import { ContentRevisionPreviewResponseSchema } from '../../packages/content-contracts/src/apis/content-revision-preview.ts';
import { PublishedWordingResponseSchema } from '../../packages/content-contracts/src/apis/published-wording.ts';
import { ContentAssetRefSchema } from '../../packages/content-contracts/src/document/blocks/media-placement.ts';
import {
  ChangeExternalDomainResultSchema,
  ChangeSelectionResultSchema,
  PublishRevisionResultSchema,
  SaveRevisionResultSchema,
} from '../../verticals/content/shared/action-contracts.ts';
import { buyingGuide, guideRefs } from '../../verticals/content/tests/support/buying-guide.fixture.ts';
import type { Signal } from '../../verticals/content/tests/support/reference-consumer.ts';

import { publishedClientRoundTrip } from './support/content-acceptance-clients.spec.mts';
import {
  accepted,
  journeys,
  memberNames,
  paragraph,
  reference,
  textPage,
  words,
} from './support/content-acceptance-journeys.spec.mts';
import { REFERENCE_MAX_ATTEMPTS, ReferenceConsumerRefused } from './support/content-acceptance-outbox.spec.mts';
import {
  CLIENT_STOREFRONT_APP,
  ContentAcceptanceWorld,
  ContentAcceptanceWorldLive,
  EDITOR_CAPABILITIES,
} from './support/content-acceptance-world.spec.mts';
import { ContentAcceptanceUnavailable } from './support/content-acceptance-processes.spec.mts';

const services = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
  Layer.provideMerge(Reactivity.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);
const world = ContentAcceptanceWorldLive.pipe(Layer.provideMerge(services));
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const CURRENT_RIGHT = 'core.media.asset-current.read';
const DOWNLOAD_RIGHT = 'core.media.asset-download.read';
const MEDIA_READ = 'content-media-current';
const GRANT_RIGHT = 'core.media.public-use.grant';
const REVOKE_RIGHT = 'core.media.public-use.revoke';
/** A one-pixel PNG: real image bytes, which Core Media stores and serves. */
const PIXEL = Uint8Array.from(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  ),
);

/** A file reserved in Core Media by the person: it exists, and is usable only once its bytes are stored. */
const reserveFile = Effect.fnUntraced(function* reserveFile(name: string, text: string) {
  const { media } = yield* ContentAcceptanceWorld;
  const bytes = new TextEncoder().encode(text);
  const reserved = yield* media.reserve({
    declaredByteSize: bytes.byteLength,
    declaredContentSha256: createHash('sha256').update(bytes).digest('hex'),
    displayFilename: `${name}.pdf`,
    ingestionSource: 'user',
    mimeType: 'application/pdf',
  });
  expect(reserved.status, reserved.text).toBe(200);
  const { mediaAssetRef } = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(Schema.Struct({ mediaAssetRef: ContentAssetRefSchema })),
  )(reserved.text);
  const store = media
    .store(mediaAssetRef.resourceId, bytes)
    .pipe(Effect.tap(({ status, text: answer }) => Effect.sync(() => expect(status, answer).toBe(200))));
  return { ref: mediaAssetRef, store, text };
});

const mediaPlacement = <Ref,>(blockId: string, assetRef: Ref, alt: string) => ({
  alt,
  assetRef,
  blockId,
  type: 'mediaPlacement' as const,
});

const collectionEntry = <Product,>(blockId: string, productRef: Product, label: string) => ({
  blockId,
  label,
  target: { productRef, type: 'product' },
  type: 'collectionItem',
});

const OutboxRowSchema = Schema.Array(Schema.Struct({ payload: Schema.Record(Schema.String, Schema.Json) }));
const AuditRowSchema = Schema.Array(
  Schema.Struct({
    actor: Schema.String,
    evidence: Schema.String,
    outcome: Schema.String,
    status: Schema.String,
  }),
);
const CountRowSchema = Schema.Array(Schema.Struct({ count: Schema.Int }));
const NoticeRowSchema = Schema.Array(
  Schema.Struct({
    company: Schema.String,
    record: Schema.Struct({ contentIdentity: Schema.String, language: Schema.String, wording: Schema.String }),
  }),
);
const CASE_TIMEOUT = 180_000;
const OUTSIDER = 'outsider';
const PUBLISH = 'publish-revision';
const PREVIEW = 'content-revision-preview';
const CHANGE_SELECTION = 'change-selection';
const CONTACT_USE = 'outage-contact';
const TERMS_USE = 'c405-terms';
const FOREIGN_USE = 'c402-foreign';
const DELIVERY_USE = 'c402-delivery';
const ABOUT_USE = 'c401-about';

/** The media read of one variant as the person, who may name a company. */
const askMedia = Effect.fnUntraced(function* askMedia(
  { contentId, variantId }: { readonly contentId: string; readonly variantId: string },
  company?: string,
) {
  const j = yield* journeys;
  const options = company === undefined ? undefined : { company };
  return yield* j.read('editor', MEDIA_READ, { contentId, context: {}, variantId }, options);
});
const answeredMedia = (variant: { readonly contentId: string; readonly variantId: string }, company?: string) =>
  askMedia(variant, company).pipe(Effect.flatMap((response) => accepted(ContentMediaCurrentResponseSchema, response)));
const statedIn = ({ placements }: ContentMediaCurrentResponse) =>
  placements.map(({ blockId, state }) => `${blockId} ${state}`);
const mediaStates = (variant: { readonly contentId: string; readonly variantId: string }, company?: string) =>
  answeredMedia(variant, company).pipe(Effect.map(statedIn));
/** The three placements of the C4-08b page, each in its state. */
const mediaStated = (photo: string, inner: string, gone: string) => [
  `photo ${photo}`,
  `inner ${inner}`,
  `gone ${gone}`,
];
const everyPlacement = (state: string) => mediaStated(state, state, state);

const mediaPage = <Ref, Slot>(photoRef: Ref, slot: Slot, neverRef: Ref) => ({
  blocks: [mediaPlacement('photo', photoRef, 'Fotografie'), slot, mediaPlacement('gone', neverRef, 'Návod')],
  title: 'Obrázky',
});

/** One stored and one merely reserved file, one identity Core Media never issued, on a page with a placed block. */
const publishedMediaPage = Effect.gen(function* publishedMediaPage() {
  const j = yield* journeys;
  const photo = yield* reserveFile('foto', 'D23 media: the stored photograph');
  yield* photo.store;
  const manual = yield* reserveFile('navod', 'D23 media: reserved and not yet stored');
  const never = { ...photo.ref, resourceId: randomUUID() };
  const block = yield* j.publishedVariant('NAMED_BLOCK', {
    blocks: [mediaPlacement('inner', manual.ref, 'Schéma údržby')],
    title: 'Údržba',
  });
  const slot = { blockId: 'slot', blockVariantRef: j.variantRef(block.variantId), type: 'blockReference' };
  const page = yield* j.publishedVariant('PAGE', mediaPage(photo.ref, slot, never));
  yield* j.select(page, { useKey: 'c408-current' });
  return { block, manual, never, page, photo, slot };
});
type MediaPageWorld = Effect.Success<typeof publishedMediaPage>;

/** The exact placements, the person's own delegated call, and an answer that follows Core Media's state alone. */
const answersAsCoreMediaStands = Effect.fnUntraced(function* answersAsCoreMediaStands({
  block,
  manual,
  never,
  page,
  photo,
}: MediaPageWorld) {
  const { gatewayDiagnostics, gatewayDiagnosticTotal } = yield* ContentAcceptanceWorld;
  const delegatedBefore = yield* gatewayDiagnosticTotal();
  const answer = yield* answeredMedia(page);
  expect(answer).toMatchObject({ contentId: page.contentId, revisionId: page.revisionId });
  const onPage = { revisionId: page.revisionId, variantId: page.variantId };
  expect(answer.placements).toEqual([
    { ...onPage, assetRef: photo.ref, blockId: 'photo', state: 'AVAILABLE' },
    {
      assetRef: manual.ref,
      blockId: 'inner',
      revisionId: block.revisionId,
      state: 'UNVERIFIED',
      variantId: block.variantId,
    },
    { ...onPage, assetRef: never, blockId: 'gone', state: 'ABSENT' },
  ]);
  expect(memberNames(answer).filter((name) => /url|href|download|size|digest|filename/iu.test(name))).toEqual([]);
  // Content fetched its own delegated credential from the Shell for this very call.
  expect((yield* gatewayDiagnosticTotal()) - delegatedBefore).toBe(1);
  expect((yield* gatewayDiagnostics()).slice(-1)).toEqual([{ problem: 'success', status: 200 }]);
  // Only Core Media's own state changes: the same publication now answers AVAILABLE.
  yield* manual.store;
  expect(yield* mediaStates(page)).toEqual(mediaStated('AVAILABLE', 'AVAILABLE', 'ABSENT'));
});

/** The company narrowing, the two outages and who else may not ask. */
const narrowsAndFailsApart = Effect.fnUntraced(function* narrowsAndFailsApart({ manual, page, photo }: MediaPageWorld) {
  const j = yield* journeys;
  const { addCompany, admin, gatewayRelay, legalEntityId, objectStoreRelay, tenantId } = j.world;
  const usual = mediaStated('AVAILABLE', 'AVAILABLE', 'ABSENT');

  // An upload through this session records no company, so the fixture gives both files one, as Core's own tests do.
  yield* admin`update core.media_assets set legal_entity_id = ${legalEntityId}
    where tenant_id = ${tenantId} and media_asset_id in (${photo.ref.resourceId}, ${manual.ref.resourceId})`;
  expect(yield* mediaStates(page)).toEqual(usual);
  // The company the person selects narrows the answer: another company's asset is as absent as no asset.
  expect(yield* mediaStates(page, legalEntityId)).toEqual(usual);
  const otherCompany = yield* addCompany;
  expect(yield* mediaStates(page, otherCompany)).toEqual(everyPlacement('ABSENT'));

  // The object store cannot answer: unavailable per asset, and nothing is promoted or called missing.
  const storeDown = yield* objectStoreRelay.cut.pipe(
    Effect.andThen(mediaStates(page)),
    Effect.ensuring(objectStoreRelay.restore),
  );
  expect(storeDown).toEqual(mediaStated('UNAVAILABLE', 'UNAVAILABLE', 'ABSENT'));
  expect(yield* mediaStates(page)).toEqual(usual);

  // Core Media cannot be reached at all: the whole read is unavailable, and the text stays readable.
  const unreachable = yield* gatewayRelay.cut.pipe(
    Effect.andThen(askMedia(page)),
    Effect.ensuring(gatewayRelay.restore),
  );
  expect(unreachable.status, unreachable.text).toBe(503);
  expect(unreachable.text).not.toMatch(/AVAILABLE|ABSENT|UNVERIFIED|placements/u);
  const shown = yield* j.shownText('c408-current');
  expect(shown).toMatchObject({ outcome: 'PUBLISHED', title: 'Obrázky' });
  expect(memberNames(shown).filter((name) => /url|href|download|available|state/iu.test(name))).toEqual([]);
  expect(yield* mediaStates(page)).toEqual(usual);

  // Neither the storefront client nor another Tenant reaches this read.
  const request = { contentId: page.contentId, context: {}, variantId: page.variantId };
  expect((yield* j.read('storefront', MEDIA_READ, request)).status).toBe(403);
  const foreign = yield* j.read(OUTSIDER, MEDIA_READ, request);
  expect(foreign.status, foreign.text).toBe(404);
});

/** A new file is another asset, placed by a new revision; the read follows what is published now. */
const followsThePublication = Effect.fnUntraced(function* followsThePublication({ never, page, slot }: MediaPageWorld) {
  const j = yield* journeys;
  const replacement = yield* reserveFile('nove-foto', 'D23 media: the replacement photograph');
  const revised = yield* j.save(page, mediaPage(replacement.ref, slot, never), { head: page.revisionId });
  expect((yield* answeredMedia(page)).revisionId).toBe(page.revisionId);
  yield* j.publish(page, revised, 1);
  expect((yield* answeredMedia(page)).placements[0]).toMatchObject({
    assetRef: replacement.ref,
    revisionId: revised,
    state: 'UNVERIFIED',
  });
});
const slogan = (headline: string) => ({
  blocks: [{ blockId: 'slogan', headline, type: 'marketing' }],
  title: 'Termoska',
});
/**
 * One change of each published kind, then one pass of the worker entry: every topic arrives once, with the ids and the
 * change position that the Action answered.
 */
const announcesEachChange = Effect.fnUntraced(function* announcesEachChange(j: Effect.Success<typeof journeys>) {
  const { dispatch, tenantId } = j.world;
  const useKey = 'c404-signals';
  const host = 'signals.example';
  const variant = yield* j.newVariant('PAGE');
  const { contentId, variantId } = variant;
  const revisionId = yield* j.save(variant, {
    blocks: [
      paragraph('linked', {
        link: { target: { type: 'external', url: `https://${host}/news` }, text: 'Více' },
        type: 'link',
      }),
    ],
    title: 'Oznámení',
  });
  const published = yield* j.publish(variant, revisionId);
  const selected = yield* accepted(
    ChangeSelectionResultSchema,
    yield* j.action('editor', CHANGE_SELECTION, {
      choice: 'VARIANT',
      expectedVersion: 0,
      language: 'cs',
      target: { kind: 'TENANT' },
      use: { useKey },
      variantId,
    }),
  );
  const decided = yield* accepted(
    ChangeExternalDomainResultSchema,
    yield* j.action('editor', 'change-external-domain', { allowed: true, expectedVersion: 0, host }),
  );
  const delivered: Signal[] = [];
  yield* dispatch((signal) => Effect.sync(() => delivered.push(signal)).pipe(Effect.asVoid));
  const publication = { changePosition: published.changePosition, contentId, revisionId, tenantId, variantId };
  expect(delivered.toSorted((left, right) => left.topic.localeCompare(right.topic))).toEqual([
    {
      payloadJson: { changePosition: decided.changePosition, hostKey: sha256(host), tenantId },
      topic: 'commerce.content.external-domain-changed.v1',
    },
    { payloadJson: publication, topic: 'commerce.content.publication-changed.v1' },
    // The reference change is a fact of its own, recorded right after the publication that caused it.
    {
      payloadJson: { ...publication, changePosition: (published.changePosition ?? 0) + 1 },
      topic: 'commerce.content.reference-binding-changed.v1',
    },
    {
      payloadJson: {
        changePosition: selected.changePosition,
        contentId,
        language: 'cs',
        subjectKey: '',
        target: { kind: 'TENANT' },
        tenantId,
        useKey,
        variantId,
      },
      topic: 'commerce.content.selection-changed.v1',
    },
  ]);
  yield* j.world.record({ delivered });
});

const statuses = (exchanges: readonly { readonly status: number }[]) =>
  exchanges.map(({ status }) => status).toSorted((left, right) => left - right);

const STOREFRONT_USE = 'c403s-banner';
const SET_READ = 'published-content-set';
const CHANGES_READ = 'content-changes';
const STOREFRONT_APP = 'd23-shop-cz';
const UNKNOWN_APP = 'd23-shop-unknown';
const SECOND_APP = 'd23-shop-sk';
/** The version of the first Storefront's determination once it was switched to its own text. */
const SWITCHED = 2;
const OPEN_B2C = { allowedChannels: ['B2C'], lifecycle: 'ACTIVE' } as const;
const storefrontUse = { useKey: STOREFRONT_USE };
const storefrontContext = (channel: 'B2B' | 'B2C' = 'B2C', storefrontAppId = STOREFRONT_APP) => ({
  channel,
  storefrontAppId,
});
const storefrontTarget = (channel: 'B2B' | 'B2C' = 'B2C', storefrontAppId = STOREFRONT_APP) =>
  ({ channel, kind: 'STOREFRONT', storefrontAppId }) as const;
type StorefrontContext = ReturnType<typeof storefrontContext>;
type StorefrontTarget = ReturnType<typeof storefrontTarget>;

/** What a person is answered for the case's use in one context. */
const askStorefront = Effect.fnUntraced(function* askStorefront(
  context: StorefrontContext = storefrontContext(),
  actor: 'editor' | 'outsider' | 'storefront' = 'editor',
) {
  const j = yield* journeys;
  return yield* j.askPublished({ context, language: 'cs', use: storefrontUse }, actor);
});
const storefrontAnswer = (context = storefrontContext()) =>
  askStorefront(context).pipe(Effect.flatMap((response) => accepted(PublishedContentResponseSchema, response)));

/** A selection change for one Storefront target, as the person. */
const chooseFor = Effect.fnUntraced(function* chooseFor(
  choice: { readonly choice: 'NONE' | 'UNSET' } | { readonly choice: 'VARIANT'; readonly variantId: string },
  expectedVersion: number,
  target: StorefrontTarget = storefrontTarget(),
  actor: 'editor' | 'outsider' = 'editor',
) {
  const j = yield* journeys;
  return yield* j.action(actor, CHANGE_SELECTION, {
    ...choice,
    expectedVersion,
    language: 'cs',
    target,
    use: storefrontUse,
  });
});

const refusedWith = (exchange: { readonly body: unknown; readonly status: number; readonly text: string }) => ({
  code: Option.getOrUndefined(Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }))(exchange.body))?.code,
  status: exchange.status,
});

const secondShopAnswer = () => storefrontAnswer(storefrontContext('B2C', SECOND_APP));

/**
 * Staff choose the common text for two Storefronts and then the first one's own text; the published reads, the set and
 * the change feed show exactly what each determined.
 */
/** The media read of one variant in a Storefront context, by a person who selected their company. */
const storefrontMedia = Effect.fnUntraced(function* storefrontMedia(
  { contentId, variantId }: { readonly contentId: string; readonly variantId: string },
  storefrontAppId: string,
) {
  const j = yield* journeys;
  const request = { contentId, context: storefrontContext('B2C', storefrontAppId), variantId };
  return yield* j.read('editor', MEDIA_READ, request, { company: j.world.legalEntityId });
});

const storefrontSelectionSetAndReadBack = Effect.gen(function* setAndReadBack() {
  const j = yield* journeys;
  const registrationId = yield* j.world.storefronts.register(STOREFRONT_APP, OPEN_B2C);
  yield* j.world.storefronts.register(SECOND_APP, OPEN_B2C);
  const common = yield* j.publishedVariant('PAGE', textPage('Banner', 'Společný text.'));
  const own = yield* j.newVariant('PAGE', { contentId: common.contentId, scope: storefrontTarget() });
  const ownRevision = yield* j.save(own, textPage('Banner obchodu', 'Jen pro tento obchod.'));
  yield* j.publish(own, ownRevision);
  yield* j.select(common, { useKey: STOREFRONT_USE });

  // The Tenant's determination never answers a Storefront that has none of its own.
  expect((yield* storefrontAnswer()).outcome).toBe('NO_SELECTION');
  const commonText = { outcome: 'PUBLISHED', variantRef: j.variantRef(common.variantId) };
  const chooseCommon = { choice: 'VARIANT', variantId: common.variantId } as const;
  for (const target of [storefrontTarget(), storefrontTarget('B2C', SECOND_APP)]) {
    const both = yield* chooseFor(chooseCommon, 0, target);
    expect(both.status, both.text).toBe(200);
  }
  expect(yield* storefrontAnswer()).toMatchObject(commonText);
  expect(yield* secondShopAnswer()).toMatchObject(commonText);
  const chosen = yield* chooseFor({ choice: 'VARIANT', variantId: own.variantId }, 1);
  expect(chosen.status, chosen.text).toBe(200);
  const published = {
    matchedTarget: storefrontTarget(),
    outcome: 'PUBLISHED',
    revisionRef: { resourceId: ownRevision },
    title: 'Banner obchodu',
    variantRef: j.variantRef(own.variantId),
  };
  expect(yield* storefrontAnswer()).toMatchObject(published);
  // Switching one Storefront leaves the other with what it determined.
  expect(yield* secondShopAnswer()).toMatchObject(commonText);
  // The management list reads the determination back, and the Tenant context keeps the common text.
  const listed = yield* j.read('editor', 'content-selection-list', { target: storefrontTarget() });
  expect(listed.status, listed.text).toBe(200);
  expect(listed.body).toMatchObject({
    selections: [{ choice: 'VARIANT', target: storefrontTarget(), use: storefrontUse, variantId: own.variantId }],
  });
  expect(yield* j.shownText(STOREFRONT_USE)).toMatchObject({ variantRef: j.variantRef(common.variantId) });

  const set = yield* accepted(
    PublishedContentSetResponseSchema,
    yield* j.read('editor', SET_READ, { context: storefrontContext() }),
  );
  expect(set.entries).toMatchObject([{ outcome: 'PUBLISHED', variantId: own.variantId }]);
  // The owner states no end of this registration, so the proof of the set states none.
  expect(set.completeness).toBeDefined();
  expect(set.completeness).not.toHaveProperty('nextApplicabilityBoundary');
  const changes = yield* accepted(
    ContentChangesResponseSchema,
    yield* j.read('editor', CHANGES_READ, { after: 0, context: storefrontContext(), limit: 500 }),
  );
  expect(changes.changes).toContainEqual(
    expect.objectContaining({ kind: 'SELECTION_CHANGED', target: storefrontTarget() }),
  );
  // The media read relays the person with the company they selected; a text without media asks only the Registry.
  expect((yield* storefrontMedia(own, STOREFRONT_APP)).status).toBe(200);
  expect((yield* storefrontMedia(own, UNKNOWN_APP)).status).toBe(404);
  return { common, own, published, registrationId };
});
type StorefrontWorld = Effect.Success<typeof storefrontSelectionSetAndReadBack>;

/** A wrong channel, an unknown Storefront, another Tenant, the storefront client and a refused requester. */
const storefrontRefusals = Effect.fnUntraced(function* storefrontRefusals({ own }: StorefrontWorld) {
  const j = yield* journeys;
  const notEligible = { code: 'storefront_not_eligible', status: 422 };
  const selected = { choice: 'VARIANT', variantId: own.variantId } as const;
  for (const [channel, storefrontAppId] of [
    ['B2B', STOREFRONT_APP],
    ['B2C', UNKNOWN_APP],
  ] as const) {
    const target = storefrontTarget(channel, storefrontAppId);
    expect(refusedWith(yield* chooseFor({ choice: 'NONE' }, 0, target))).toEqual(notEligible);
    const context = storefrontContext(channel, storefrontAppId);
    expect((yield* storefrontAnswer(context)).outcome).toBe('NOT_FOUND');
    expect((yield* j.read('editor', SET_READ, { context })).status).toBe(404);
    expect((yield* j.read('editor', CHANGES_READ, { after: 0, context })).status).toBe(404);
  }
  // Another Tenant has no such Storefront: its person learns nothing of this one and can determine nothing for it.
  const foreign = yield* accepted(PublishedContentResponseSchema, yield* askStorefront(storefrontContext(), OUTSIDER));
  expect(foreign.outcome).toBe('NOT_FOUND');
  expect(refusedWith(yield* chooseFor({ choice: 'NONE' }, 0, storefrontTarget(), OUTSIDER))).toEqual(notEligible);
  expect(refusedWith(yield* chooseFor(selected, 0, storefrontTarget(), OUTSIDER)).status).toBe(404);

  // Under a credential naming the Tenant alone, the client is held to the Tenant context although its owner holds this
  // Storefront Current.
  const context = storefrontContext();
  expect((yield* askStorefront(context, 'storefront')).status).toBe(403);
  expect((yield* j.read('storefront', SET_READ, { context })).status).toBe(403);
  expect((yield* j.read('storefront', CHANGES_READ, { after: 0, context })).status).toBe(403);

  // While the Registry's module is not usable by the Tenant, the Shell delegates no credential for the call: nothing is
  // answered and nothing is changed, retryably.
  const unusable = yield* j.world
    .setStorefrontModule('suspended')
    .pipe(
      Effect.andThen(Effect.all([askStorefront(), chooseFor({ choice: 'NONE' }, SWITCHED)], { concurrency: 1 })),
      Effect.ensuring(j.world.setStorefrontModule('active').pipe(Effect.orDie)),
    );
  expect(unusable.map(({ status }) => status)).toEqual([503, 503]);
  expect(refusedWith(unusable[1]).code).toBe('storefront_context_unavailable');
  expect((yield* j.world.gatewayDiagnostics()).slice(-2).map(({ status }) => status)).toEqual([403, 403]);
});

/** The owner's stated end bounds the proof; an owner that cannot be reached is not an empty one; an end refuses. */
const storefrontBoundaryOutageAndEnd = Effect.fnUntraced(function* boundaryOutageAndEnd({
  own,
  published,
  registrationId,
}: StorefrontWorld) {
  const j = yield* journeys;
  const { storefrontRelay, storefronts } = j.world;
  const context = storefrontContext();
  const askSet = j.read('editor', SET_READ, { context });
  const boundary = '2999-01-01T00:00:00.000Z';
  yield* storefronts.revise(registrationId, 1, { ...OPEN_B2C, effectiveTo: boundary });
  const bounded = yield* accepted(PublishedContentSetResponseSchema, yield* askSet);
  expect(bounded.completeness?.nextApplicabilityBoundary).toEqual(DateTime.makeUnsafe(boundary));

  const selected = { choice: 'VARIANT', variantId: own.variantId } as const;
  const down = yield* storefrontRelay.cut.pipe(
    Effect.andThen(
      Effect.all(
        [
          askStorefront(),
          askSet,
          chooseFor({ choice: 'NONE' }, SWITCHED),
          j.askPublished({ context: {}, language: 'cs', use: storefrontUse }, 'editor'),
        ],
        { concurrency: 1 },
      ),
    ),
    Effect.ensuring(storefrontRelay.restore),
  );
  expect(down.map(({ status }) => status)).toEqual([503, 503, 503, 200]);
  expect(refusedWith(down[2]).code).toBe('storefront_context_unavailable');
  expect(yield* storefrontAnswer()).toMatchObject(published);

  yield* storefronts.revise(registrationId, 2, { allowedChannels: ['B2C'], lifecycle: 'SUSPENDED' });
  expect((yield* storefrontAnswer()).outcome).toBe('NOT_FOUND');
  expect((yield* askSet).status).toBe(404);
  expect(refusedWith(yield* chooseFor(selected, SWITCHED))).toEqual({ code: 'storefront_not_eligible', status: 422 });
  // A determination of a Storefront that is no longer Current can still be removed.
  const removed = yield* chooseFor({ choice: 'UNSET' }, SWITCHED);
  expect(removed.status, removed.text).toBe(200);
  // Ending the first Storefront changed nothing of the second.
  expect((yield* secondShopAnswer()).outcome).toBe('PUBLISHED');
});

/**
 * The storefront client under a credential for its company (#2230): the Shell names the Storefront the Registry binds it
 * to, Content admits that one and the channel alone, and the real Registry confirms each over a call the Shell relays
 * for the Tenant alone.
 */
const storefrontClientScopes = Effect.fnUntraced(function* clientScopes({ common }: StorefrontWorld) {
  const j = yield* journeys;
  const scope = storefrontTarget('B2C', CLIENT_STOREFRONT_APP);
  const own = yield* j.newVariant('PAGE', { contentId: common.contentId, scope });
  const revisionId = yield* j.save(own, textPage('Banner klienta', 'Jen pro obchod klienta.'));
  yield* j.publish(own, revisionId);
  const chosen = yield* chooseFor({ choice: 'VARIANT', variantId: own.variantId }, 0, scope);
  expect(chosen.status, chosen.text).toBe(200);

  const company = { company: j.world.legalEntityId };
  const asClient = <Context extends object>(context: Context) =>
    Effect.all(
      [
        j.read('storefront', 'published-content', { context, language: 'cs', use: storefrontUse }, company),
        j.read('storefront', SET_READ, { context }, company),
        j.read('storefront', CHANGES_READ, { after: 0, context }, company),
      ],
      { concurrency: 1 },
    );
  const [published, set, changes] = yield* asClient(storefrontContext('B2C', CLIENT_STOREFRONT_APP));
  expect(yield* accepted(PublishedContentResponseSchema, published)).toMatchObject({
    matchedTarget: scope,
    outcome: 'PUBLISHED',
    revisionRef: { resourceId: revisionId },
  });
  expect((yield* accepted(PublishedContentSetResponseSchema, set)).entries).toMatchObject([
    { outcome: 'PUBLISHED', revisionId },
  ]);
  expect(changes.status, changes.text).toBe(200);

  // The channel has no determination of this use, and the Tenant's does not stand in.
  const [inChannel] = yield* asClient({ channel: 'B2C' });
  expect(yield* accepted(PublishedContentResponseSchema, inChannel)).toMatchObject({ outcome: 'NO_SELECTION' });
  // The Registry does not allow this Storefront on B2B.
  const [notAllowed, noSet, noFeed] = yield* asClient({ channel: 'B2B' });
  expect(yield* accepted(PublishedContentResponseSchema, notAllowed)).toMatchObject({ outcome: 'NOT_FOUND' });
  expect(statuses([noSet, noFeed])).toEqual([404, 404]);
  // Another Storefront of the same Tenant, and the Tenant context under a company, are refused.
  expect(statuses(yield* asClient(storefrontContext()))).toEqual([403, 403, 403]);
  expect(statuses(yield* asClient({}))).toEqual([403, 403, 403]);
});

/** Starts the case's request and response artifact. */
const openCase = (name: string) =>
  Effect.gen(function* openAcceptanceCase() {
    const composed = yield* ContentAcceptanceWorld;
    yield* composed.beginCase(name);
    return yield* journeys;
  });

it.layer(world, { excludeTestServices: true, timeout: 600_000 })('D23 Content composed acceptance', (suite) => {
  suite.effect(
    'C4-01 creates, edits and drafts through the public contracts, and the storefront client reads only the publication',
    () =>
      Effect.gen(function* createEditPublishRead() {
        const j = yield* openCase('C4-01');
        // A browser session's assertion names the selected company; a Tenant-level operation runs in the Tenant
        // context whatever company is selected, as its access gate decides it.
        const browser = yield* j.action('browser', 'create-content', { internalName: 'Browser', kind: 'PAGE' });
        expect(browser.status, browser.text).toBe(200);

        const page = yield* j.newVariant('PAGE');
        const first = yield* j.save(page, textPage('O nás', 'Rodinná dílna od roku 1998.'), {
          note: 'Interní poznámka C4-01',
        });
        yield* j.select(page, { useKey: ABOUT_USE });
        expect((yield* j.shown(ABOUT_USE)).outcome).toBe('SELECTED_NOT_PUBLISHED');

        yield* j.publish(page, first);
        const published = yield* j.askPublished({ context: {}, language: 'cs', use: { useKey: ABOUT_USE } });
        expect(published.status, published.text).toBe(200);
        expect(published.body).toMatchObject({
          contentRef: j.contentRef(page.contentId),
          language: 'cs',
          outcome: 'PUBLISHED',
          revisionRef: { resourceId: first },
          title: 'O nás',
        });
        expect(published.text).not.toContain('Interní poznámka');

        const draft = yield* j.save(page, textPage('Naše dílna', 'Nový koncept, ještě neschválený.'), { head: first });
        const beside = yield* j.askPublished({ context: {}, language: 'cs', use: { useKey: ABOUT_USE } });
        expect(beside.body).toMatchObject({ revisionRef: { resourceId: first }, title: 'O nás' });
        expect(beside.text).not.toContain('Nový koncept');

        // A changed heading keeps the Content, the use and the variant; no answer has an address to move.
        yield* j.publish(page, draft, 1);
        const renamed = yield* j.shownText(ABOUT_USE);
        expect(renamed).toMatchObject({
          contentRef: j.contentRef(page.contentId),
          title: 'Naše dílna',
          variantRef: j.variantRef(page.variantId),
        });
        expect(memberNames(renamed).filter((name) => /^(?:url|slug|path|canonical|redirect)/iu.test(name))).toEqual([]);

        // A changed slogan is a Content publication about the same product reference, and nothing else.
        const product = j.productRef();
        const copy = yield* j.newVariant('MARKETING_COPY', { subject: product });
        const spring = yield* j.save(copy, slogan('Teplo celý den'));
        yield* j.publish(copy, spring);
        yield* j.select(copy, { subject: product, useKey: 'c401-copy' });
        const use = { subject: product, useKey: 'c401-copy' };
        const before = yield* j.published({ context: {}, language: 'cs', use });
        yield* j.publish(copy, yield* j.save(copy, slogan('Teplo do večera'), { head: spring }), 1);
        const after = yield* j.published({ context: {}, language: 'cs', use });
        expect(before).toMatchObject({ language: 'cs', outcome: 'PUBLISHED', subject: product });
        expect(after).toMatchObject({ blocks: [{ headline: 'Teplo do večera' }], subject: product });
      }).pipe(Effect.scoped),
    CASE_TIMEOUT,
  );

  suite.effect(
    'C4-02 keeps preview, edit and publication apart, ends them on revocation and shows nothing to another Tenant',
    () =>
      Effect.gen(function* previewRolesRevocation() {
        const j = yield* openCase('C4-02');
        const { editorRoles, outsideTenantId } = j.world;
        const page = yield* j.publishedVariant('PAGE', textPage('Doprava', 'Doručujeme do tří dnů.'));
        yield* j.select(page, { useKey: DELIVERY_USE });
        const draft = yield* j.save(page, textPage('Doprava', 'Tajný koncept dopravy.'), {
          head: page.revisionId,
          note: 'Poznámka k dopravě',
        });
        const previewRequest = { contentId: page.contentId, revisionId: draft, variantId: page.variantId };
        const preview = yield* j.read('editor', PREVIEW, previewRequest);
        expect(yield* accepted(ContentRevisionPreviewResponseSchema, preview)).toMatchObject({
          publication: { publishedRevisionId: page.revisionId },
          status: 'PREVIEW',
        });
        expect((yield* j.read('storefront', PREVIEW, previewRequest)).status).toBe(403);

        // Another Tenant, holding every capability of its own, reaches nothing of this one.
        const publishDraft = {
          contentId: page.contentId,
          expectedPublicationVersion: 1,
          revisionId: draft,
          variantId: page.variantId,
        };
        const foreign = [
          yield* j.read(OUTSIDER, PREVIEW, previewRequest),
          yield* j.read(OUTSIDER, 'content-history', { contentId: page.contentId }),
          yield* j.action(OUTSIDER, PUBLISH, publishDraft),
          yield* j.action(OUTSIDER, 'save-revision', {
            contentId: page.contentId,
            document: textPage('Cizí', 'Cizí zápis.'),
            expectedHeadRevisionId: draft,
            variantId: page.variantId,
          }),
        ];
        expect(statuses(foreign)).toEqual([404, 404, 404, 404]);
        for (const { text } of foreign) {
          expect(text).not.toContain('Tajný koncept');
        }
        const theirs = yield* j.publishedVariant('PAGE', textPage('Cizí stránka', 'Obsah druhého Tenanta.'), {
          actor: OUTSIDER,
        });
        yield* j.select(theirs, { actor: OUTSIDER, useKey: FOREIGN_USE });
        const across = yield* j.askPublished({ context: {}, language: 'cs', use: { useKey: FOREIGN_USE } });
        expect(across.body).toMatchObject({ outcome: 'NO_SELECTION' });
        const named = yield* j.askPublished({
          context: {},
          expectedContentRef: reference(
            'commerce.content',
            'commerce.content.content',
            theirs.contentId,
            outsideTenantId,
          ),
          language: 'cs',
          use: { useKey: FOREIGN_USE },
        });
        expect(named.status, named.text).toBe(422);
        expect(named.body).toMatchObject({ type: 'https://ontos.dev/problems/read-policy-denied' });
        expect(named.text).not.toContain('druhého Tenanta');

        // Roles of one person, then their revocation: the same preview request and the same retry stop working.
        const other = yield* j.newVariant('PAGE');
        const retried = {
          contentId: other.contentId,
          expectedPublicationVersion: 0,
          revisionId: yield* j.save(other, textPage('Opakování', 'Publikováno jednou.')),
          variantId: other.variantId,
        };
        const publicationKey = randomUUID();
        const retry = j.action('editor', PUBLISH, retried, { idempotencyKey: publicationKey });
        expect((yield* retry).status).toBe(200);
        expect((yield* retry).status).toBe(200);
        yield* Effect.gen(function* narrowedRoles() {
          yield* editorRoles.endHeldRoles();
          const previewer = yield* editorRoles.capabilityRole(['commerce.content.revision.preview']);
          yield* previewer.grant();
          expect((yield* j.read('editor', PREVIEW, previewRequest)).status).toBe(200);
          expect((yield* j.action('editor', PUBLISH, publishDraft)).status).toBe(403);
          // The recorded success is not replayed to a person who may no longer publish: Core only says it committed.
          const afterRevocation = yield* retry;
          expect(afterRevocation.status, afterRevocation.text).toBe(409);
          expect(afterRevocation.body).toMatchObject({ code: 'action_already_committed' });
          expect(afterRevocation.text).not.toContain(retried.revisionId);
          yield* previewer.revoke();
          const revoked = yield* j.read('editor', PREVIEW, previewRequest);
          expect(revoked.status).toBe(403);
          expect(revoked.text).not.toContain('Tajný koncept');

          const writer = yield* editorRoles.capabilityRole([
            'commerce.content.content.read',
            'commerce.content.revision.save',
          ]);
          yield* writer.grant();
          yield* j.save(page, textPage('Doprava', 'Další koncept.'), { head: draft });
          expect((yield* j.action('editor', PUBLISH, publishDraft)).status).toBe(403);
          expect(
            (yield* j.action('editor', CHANGE_SELECTION, {
              choice: 'NONE',
              expectedVersion: 1,
              language: 'cs',
              target: { kind: 'TENANT' },
              use: { useKey: DELIVERY_USE },
            })).status,
          ).toBe(403);
          expect((yield* j.read('editor', PREVIEW, previewRequest)).status).toBe(403);
          yield* writer.revoke();
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* restoreEditor() {
              const restored = yield* editorRoles.capabilityRole(EDITOR_CAPABILITIES);
              yield* restored.grant();
            }),
          ),
        );
        const refusals = yield* j.world.admin`select count(*)::int as count from core.access_decision_logs
          where tenant_id = ${j.world.tenantId} and actor_principal_id = ${j.world.editor.principalId}
            and capability_key = 'commerce.content.publication.publish' and outcome <> 'ALLOWED'`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(CountRowSchema)),
        );
        expect(refusals[0]?.count ?? 0).toBeGreaterThan(0);
        // Nothing of all this changed what the public reads.
        expect(yield* j.shownText(DELIVERY_USE)).toMatchObject({ revisionRef: { resourceId: page.revisionId } });
      }).pipe(Effect.scoped),
    CASE_TIMEOUT,
  );

  suite.effect(
    'C4-03 shows the one chosen variant or none, never another language, and keeps another target apart',
    () =>
      Effect.gen(function* oneVariantOrNone() {
        const j = yield* openCase('C4-03');
        const useKey = 'c403-offer';
        const czech = yield* j.publishedVariant('PAGE', textPage('Nabídka', 'Česká nabídka.'));
        const german = yield* j.newVariant('PAGE', { contentId: czech.contentId, language: 'de' });
        yield* j.save(german, textPage('Angebot', 'Entwurf.'));
        const channelText = yield* j.newVariant('PAGE', {
          contentId: czech.contentId,
          scope: { channel: 'B2C', kind: 'CHANNEL' },
        });
        yield* j.publish(channelText, yield* j.save(channelText, textPage('Nabídka B2C', 'Pro koncové zákazníky.')));

        expect((yield* j.shown(useKey)).outcome).toBe('NO_SELECTION');
        const version = yield* j.select(czech, { useKey });
        expect(yield* j.shownText(useKey)).toMatchObject({ language: 'cs', variantRef: j.variantRef(czech.variantId) });
        const inChannel = (channel: 'B2B' | 'B2C') =>
          j.published({ context: { channel }, language: 'cs', use: { useKey } }, 'editor');
        // A channel with no determination of its own never borrows the Tenant's.
        expect((yield* inChannel('B2C')).outcome).toBe('NO_SELECTION');
        expect((yield* j.shown(useKey, 'de')).outcome).toBe('NO_SELECTION');
        const expected = { context: {}, expectedContentRef: j.contentRef(czech.contentId), language: 'de' };
        expect((yield* j.published({ ...expected, use: { useKey } })).outcome).toBe('LANGUAGE_MISSING');
        yield* j.select('NONE', { expectedVersion: version, useKey });
        expect((yield* j.shown(useKey)).outcome).toBe('NO_SELECTION');

        // Two other targets; one of them is switched, then switched and cleared at once from the same expected state.
        const retail = { channel: 'B2C', kind: 'CHANNEL' } as const;
        const business = { channel: 'B2B', kind: 'CHANNEL' } as const;
        const retailVersion = yield* j.select(czech, { target: retail, useKey });
        yield* j.select(czech, { target: business, useKey });
        const switchedVersion = yield* j.select(channelText, {
          expectedVersion: retailVersion,
          target: retail,
          useKey,
        });
        expect(yield* inChannel('B2C')).toMatchObject({
          outcome: 'PUBLISHED',
          variantRef: j.variantRef(channelText.variantId),
        });
        const stated = { expectedVersion: switchedVersion, language: 'cs', target: retail, use: { useKey } };
        const race = yield* Effect.all(
          [
            j.action('editor', CHANGE_SELECTION, { ...stated, choice: 'VARIANT', variantId: czech.variantId }),
            j.action('editor', CHANGE_SELECTION, { ...stated, choice: 'UNSET' }),
          ],
          { concurrency: 2 },
        );
        expect(statuses(race)).toEqual([200, 409]);
        expect(yield* inChannel('B2B')).toMatchObject({
          outcome: 'PUBLISHED',
          variantRef: j.variantRef(czech.variantId),
        });
        // Whichever won is what the channel shows now.
        const winning =
          race[0].status === 200
            ? { outcome: 'PUBLISHED', variantRef: j.variantRef(czech.variantId) }
            : { outcome: 'NO_SELECTION' };
        expect(yield* inChannel('B2C')).toMatchObject(winning);

        // A credential naming the Tenant alone reads the Tenant context only.
        expect((yield* j.askPublished({ context: { channel: 'B2B' }, language: 'cs', use: { useKey } })).status).toBe(
          403,
        );
      }).pipe(Effect.scoped),
    CASE_TIMEOUT,
  );

  suite.effect(
    'C4-04 keeps one effect after a lost answer and lets a consumer recover from lost, late and repeated deliveries',
    () =>
      Effect.gen(function* retryDeliveryRecovery() {
        const j = yield* openCase('C4-04');
        const { admin, dispatch, editor, losingContent, registerStorefrontClient, revokeStorefrontClient, tenantId } =
          j.world;
        const useKey = 'c404-news';
        const page = yield* j.newVariant('ARTICLE');
        const first = yield* j.save(page, textPage('Novinky', 'První vydání.'));
        yield* j.select(page, { useKey });

        // The server receives the publication and its answer is lost; the same intent is then repeated.
        const key = randomUUID();
        const target = { contentId: page.contentId, variantId: page.variantId };
        const intent = { ...target, expectedPublicationVersion: 0, revisionId: first };
        const lost = yield* Effect.exit(
          j.action('editor', PUBLISH, intent, { baseUrl: losingContent.baseUrl, idempotencyKey: key }),
        );
        expect(Exit.isFailure(lost)).toBe(true);
        expect(yield* losingContent.answersLost).toBe(1);
        // The first attempt itself saved: this is read before anything repeats it.
        const publicationsOf = j
          .history(page.contentId)
          .pipe(Effect.map(({ events }) => events.filter(({ type }) => type === 'PUBLICATION')));
        const saved = yield* publicationsOf;
        expect(saved).toMatchObject([{ kind: 'PUBLISHED', revisionId: first }]);
        expect(yield* j.shownText(useKey)).toMatchObject({ revisionRef: { resourceId: first } });
        const retried = yield* accepted(
          PublishRevisionResultSchema,
          yield* j.action('editor', PUBLISH, intent, { idempotencyKey: key }),
        );
        const again = yield* accepted(
          PublishRevisionResultSchema,
          yield* j.action('editor', PUBLISH, intent, { idempotencyKey: key }),
        );
        expect(again).toEqual(retried);
        // The repeats added nothing and the answer is the one the first attempt recorded.
        expect(yield* publicationsOf).toEqual(saved);
        expect(retried).toMatchObject({ publicationVersion: 1, revisionId: first });
        // One audited execution under that key, by that person, and no draft text in its evidence.
        const audited = yield* admin`select i.status, a.outcome, a.principal_id::text as actor,
            coalesce(a.evidence_json::text, '') as evidence
          from core.action_invocations i
          join core.audit_events a on a.tenant_id = i.tenant_id and a.action_invocation_id = i.action_invocation_id
          where i.tenant_id = ${tenantId} and i.idempotency_key = ${key} and a.event_type = 'action.executed'`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(AuditRowSchema)),
        );
        expect(audited).toHaveLength(1);
        expect(audited[0]).toMatchObject({ actor: editor.principalId, outcome: 'succeeded', status: 'succeeded' });
        expect(audited[0]?.evidence).toContain(first);
        expect(audited[0]?.evidence).not.toContain('První vydání');
        yield* j.world.record({ audit: audited });

        // Two editors save over the same draft: one wins and nothing is overwritten.
        const edits = yield* Effect.all(
          ['Úprava A', 'Úprava B'].map((text) =>
            j.action('editor', 'save-revision', {
              contentId: page.contentId,
              document: textPage('Novinky', text),
              expectedHeadRevisionId: first,
              variantId: page.variantId,
            }),
          ),
          { concurrency: 2 },
        );
        expect(statuses(edits)).toEqual([200, 409]);
        const { revisionId: edited } = yield* accepted(
          SaveRevisionResultSchema,
          edits.find(({ status }) => status === 200) ?? { body: null, status: 0, text: 'no edit won' },
        );

        // Two publications from the same expected state: one wins.
        const second = yield* j.save(page, textPage('Novinky', 'Druhé vydání.'), { head: edited });
        const third = yield* j.save(page, textPage('Novinky', 'Třetí vydání.'), { head: second });
        const attempts = yield* Effect.all(
          [second, third].map((revisionId) =>
            j.action('editor', PUBLISH, { ...target, expectedPublicationVersion: 1, revisionId }),
          ),
          { concurrency: 2 },
        );
        expect(statuses(attempts)).toEqual([200, 409]);

        // Core's Outbox delivers to the reference consumer. Everything written before this case is drained first.
        yield* dispatch();
        yield* announcesEachChange(j);
        const consumer = j.consumer();
        expect(yield* consumer.bootstrap()).toEqual({ proved: true });
        const heldRevision = () => consumer.served(useKey)?.revisionRef.resourceId;
        const winner = attempts[0]?.status === 200 ? second : third;
        expect(heldRevision()).toBe(winner);

        const refused = new ReferenceConsumerRefused({ reason: 'The reference consumer refuses this delivery' });
        const receive = (signal: Signal) => consumer.receive(signal).pipe(Effect.mapError(() => refused));
        const deliveriesOf = (revisionId: string) =>
          admin<{ readonly attempts: number; readonly status: string }>`
            select d.attempts_count as attempts, d.status from core.outbox_deliveries d
            join core.outbox_messages m on m.outbox_message_id = d.outbox_message_id
            where m.tenant_id = ${tenantId} and m.topic = 'commerce.content.publication-changed.v1'
              and m.payload_json ->> 'revisionId' = ${revisionId}
            order by m.created_at`;

        // Duplicated: the consumer applies the signal and then fails once, so Core delivers it again.
        const fourth = yield* j.save(page, textPage('Novinky', 'Čtvrté vydání.'), { head: third });
        yield* j.publish(page, fourth, 2);
        const applied: Signal[] = [];
        yield* dispatch((signal) =>
          receive(signal).pipe(
            Effect.andThen(Effect.suspend(() => (applied.push(signal) === 1 ? Effect.fail(refused) : Effect.void))),
          ),
        );
        yield* dispatch(receive);
        expect(yield* deliveriesOf(fourth)).toEqual([{ attempts: REFERENCE_MAX_ATTEMPTS, status: 'done' }]);
        expect(heldRevision()).toBe(fourth);
        expect(consumer.held().filter((held) => held.startsWith(`${useKey}|`))).toHaveLength(1);
        const [stored] = yield* admin`select payload_json as payload from core.outbox_messages
          where tenant_id = ${tenantId} and topic = 'commerce.content.publication-changed.v1'
            and payload_json ->> 'revisionId' = ${fourth}`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(OutboxRowSchema)),
        );
        expect(Object.keys(stored?.payload ?? {}).toSorted()).toEqual([
          'changePosition',
          'contentId',
          'revisionId',
          'tenantId',
          'variantId',
        ]);

        // Late and reordered: the publication signal arrives after the withdrawal and revives nothing.
        const fifth = yield* j.save(page, textPage('Novinky', 'Páté vydání.'), { head: fourth });
        yield* j.publish(page, fifth, 3);
        yield* j.withdraw(page, 4);
        const held: Signal[] = [];
        yield* dispatch((signal) => Effect.sync(() => held.push(signal)).pipe(Effect.asVoid));
        expect(held.length).toBeGreaterThanOrEqual(2);
        for (const signal of held.toReversed()) {
          yield* consumer.receive(signal);
        }
        expect(consumer.served(useKey)).toBeUndefined();
        expect((yield* j.shown(useKey)).outcome).toBe('SELECTED_WITHDRAWN');

        // Lost: every attempt fails and Core gives the delivery up; the change feed still recovers it.
        yield* j.publish(page, fifth, 5);
        for (let attempt = 0; attempt < REFERENCE_MAX_ATTEMPTS; attempt += 1) {
          yield* dispatch(() => Effect.fail(refused));
        }
        expect((yield* deliveriesOf(fifth)).at(-1)).toEqual({ attempts: REFERENCE_MAX_ATTEMPTS, status: 'dead' });
        expect(consumer.served(useKey)).toBeUndefined();
        yield* consumer.sync();
        expect(heldRevision()).toBe(fifth);

        // From an empty store, with no signal and no known id.
        const rebuilt = j.consumer();
        expect(yield* rebuilt.bootstrap()).toEqual({ proved: true });
        expect(rebuilt.served(useKey)?.revisionRef.resourceId).toBe(fifth);
        expect(rebuilt.held()).toEqual(consumer.held());

        // A publication during a paginated traversal is not lost, and that traversal proves nothing complete.
        const sixth = yield* j.save(page, textPage('Novinky', 'Šesté vydání.'), { head: fifth });
        const paged = j.consumer();
        const during = yield* paged.bootstrap({
          between: (index) => (index === 1 ? Effect.asVoid(j.publish(page, sixth, 6)) : Effect.void),
          limit: 1,
        });
        expect(during).toEqual({ proved: false });
        expect(paged.served(useKey)?.revisionRef.resourceId).toBe(sixth);

        // An unfinished traversal deletes nothing and serves nothing it did not confirm.
        const before = consumer.held();
        expect(yield* consumer.bootstrap({ limit: 1, pages: 1 })).toEqual({ proved: false });
        expect(consumer.held()).toEqual(before);
        expect(consumer.served(useKey)).toBeUndefined();
        yield* consumer.bootstrap();
        expect(heldRevision()).toBe(sixth);

        // A withdrawn publication stays withdrawn through the change feed.
        yield* j.withdraw(page, 7);
        yield* consumer.sync();
        expect(consumer.served(useKey)).toBeUndefined();
        const feed = yield* accepted(
          ContentChangesResponseSchema,
          yield* j.read('storefront', 'content-changes', { after: 0, context: {}, limit: 500 }),
        );
        expect(feed.complete).toBe(true);

        // Revoking the client ends the reads; a signal grants nothing back.
        yield* Effect.gen(function* revokedClient() {
          yield* revokeStorefrontClient;
          yield* rebuilt.sync();
          expect(rebuilt.held()).toEqual([]);
          expect((yield* j.askPublished({ context: {}, language: 'cs', use: { useKey } })).status).toBe(403);
          const [replayed] = held;
          if (replayed !== undefined) {
            yield* rebuilt.receive(replayed);
          }
          expect(rebuilt.served(useKey)).toBeUndefined();
        }).pipe(Effect.ensuring(registerStorefrontClient.pipe(Effect.orDie)));
        expect((yield* j.shown(useKey)).outcome).toBe('SELECTED_WITHDRAWN');
      }).pipe(Effect.scoped),
    CASE_TIMEOUT,
  );

  suite.effect(
    'C4-05 and 1452-R4 read each kind with its placed block, and hand the exact wording to Privacy across an interruption',
    () =>
      Effect.gen(function* kindsBlockAndHandoff() {
        const j = yield* openCase('C4-05');
        const { admin, legalEntityId, losingPrivacy, tenantId } = j.world;
        const block = yield* j.publishedVariant(
          'NAMED_BLOCK',
          textPage('Dodací lhůta', 'Zboží doručujeme do tří pracovních dnů.'),
        );
        const placed = { blockId: 'delivery', blockVariantRef: j.variantRef(block.variantId), type: 'blockReference' };
        const termsOf = (intro: string) => ({
          blocks: [paragraph('intro', words(intro)), placed],
          legal: { purpose: 'Informace před objednávkou' },
          title: 'Obchodní podmínky',
        });
        const legal = yield* j.publishedVariant('LEGAL_PAGE', termsOf('Tyto podmínky platí pro každou objednávku.'));
        const kinds = [
          { kind: 'LEGAL_PAGE', useKey: TERMS_USE, variant: legal },
          {
            kind: 'PAGE',
            useKey: 'c405-page',
            variant: yield* j.publishedVariant('PAGE', textPage('O nás', 'Dílna.')),
          },
          {
            kind: 'ARTICLE',
            useKey: 'c405-article',
            variant: yield* j.publishedVariant('ARTICLE', textPage('Článek', 'Jak pečovat o dřevo.')),
          },
          {
            kind: 'SERVICE_PAGE',
            useKey: 'c405-service',
            variant: yield* j.publishedVariant('SERVICE_PAGE', textPage('Reklamace', 'Reklamaci přijímáme e-mailem.')),
          },
        ];
        for (const { kind, useKey, variant } of kinds) {
          yield* j.select(variant, { useKey });
          expect(yield* j.shownText(useKey)).toMatchObject({ kind, revisionRef: { resourceId: variant.revisionId } });
        }

        // Opening the legal page records nothing in Privacy.
        const noticeRows = admin<{
          readonly acknowledgements: number;
          readonly consents: number;
          readonly provisions: number;
          readonly versions: number;
        }>`select
          (select count(*)::int from privacy.notice_versions where tenant_id = ${tenantId}) as versions,
          (select count(*)::int from privacy.notice_provisions where tenant_id = ${tenantId}) as provisions,
          (select count(*)::int from privacy.notice_acknowledgements where tenant_id = ${tenantId}) as acknowledgements,
          (select count(*)::int from privacy.consent_decisions where tenant_id = ${tenantId}) as consents`;
        const nothingGiven = { acknowledgements: 0, consents: 0, provisions: 0 };
        const opened = yield* j.shownText(TERMS_USE);
        expect(yield* noticeRows).toEqual([{ ...nothingGiven, versions: 0 }]);
        const slotOf = (answer: typeof opened) =>
          answer.blocks.flatMap((entry) => (entry.type === 'blockReference' ? [entry.content] : []))[0];
        expect(slotOf(opened)).toMatchObject({ revisionRef: { resourceId: block.revisionId }, status: 'PUBLISHED' });

        // Nothing published has no wording, and a read refusal states no reason code.
        const unpublished = yield* j.newVariant('SERVICE_PAGE');
        const readWording = <Input,>(input: Input) => j.read('editor', 'published-wording', input);
        const noWording = yield* readWording({
          contentId: unpublished.contentId,
          variantId: unpublished.variantId,
        });
        expect(noWording.status, noWording.text).toBe(409);
        expect(memberNames(noWording.body)).not.toContain('code');

        const wordingRequest = { contentId: legal.contentId, variantId: legal.variantId };
        const askWording = <Input,>(input: Input) =>
          readWording(input).pipe(Effect.flatMap((response) => accepted(PublishedWordingResponseSchema, response)));
        const handedOver = yield* askWording(wordingRequest);
        expect(handedOver.wording).toContain('Zboží doručujeme do tří pracovních dnů.');
        expect(handedOver).toMatchObject({
          blockRevisions: [{ revisionId: block.revisionId }],
          language: 'cs',
          revisionId: legal.revisionId,
          wordingSha256: sha256(handedOver.wording),
        });

        // The placed block gets a new revision: the page keeps its own, and the earlier pair stays reconstructable.
        const faster = yield* j.save(block, textPage('Dodací lhůta', 'Zboží doručujeme do dvou pracovních dnů.'), {
          head: block.revisionId,
        });
        yield* j.publish(block, faster, 1);
        const reopened = yield* j.shownText(TERMS_USE);
        expect(reopened).toMatchObject({ revisionRef: { resourceId: legal.revisionId } });
        expect(slotOf(reopened)).toMatchObject({ revisionRef: { resourceId: faster } });
        const earlier = yield* askWording({ ...wordingRequest, atPosition: handedOver.changePosition });
        expect(earlier).toMatchObject({
          blockRevisions: [{ revisionId: block.revisionId }],
          wording: handedOver.wording,
          wordingSha256: handedOver.wordingSha256,
        });
        const blockEvents = (yield* j.history(block.contentId)).events.filter(({ type }) => type === 'PUBLICATION');
        expect(blockEvents).toHaveLength(2);

        // The consumer's second step: a Notice Version in Privacy, whose answer is lost on the way back.
        const noticeId = randomUUID();
        const notice = {
          input: {
            applicableScope: {
              facts: [],
              operation: 'order.placement',
              processingScopeRef: { scopeId: 'd23-acceptance', scopeType: 'privacy.processing-scope' },
            },
            contentIdentity: `commerce.content:${legal.contentId}:${legal.variantId}:${legal.revisionId}:${earlier.changePosition}`,
            evidenceArtifactRef: null,
            language: earlier.language,
            wording: earlier.wording,
          },
          noticeId,
        };
        const noticeKey = randomUUID();
        const createNotice = (baseUrl?: string) =>
          j.world.call('editor', 'privacy', '/privacy/actions/create-notice-version', notice, {
            ...(baseUrl === undefined ? { legalEntity: true } : { baseUrl, legalEntity: true }),
            idempotencyKey: noticeKey,
          });
        const interrupted = yield* Effect.exit(createNotice(losingPrivacy.baseUrl));
        expect(Exit.isFailure(interrupted)).toBe(true);
        expect(yield* losingPrivacy.answersLost).toBe(1);
        const storedNotices = admin`select legal_entity_id::text as company, notice_record as record
          from privacy.notice_versions where tenant_id = ${tenantId} and notice_id = ${noticeId}`.pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(NoticeRowSchema)),
        );
        // The first attempt itself saved: this is read before anything repeats it.
        const saved = yield* storedNotices;
        expect(saved).toHaveLength(1);
        const repeated = yield* createNotice();
        expect(repeated.status, repeated.text).toBe(200);
        const versions = yield* storedNotices;
        expect(versions).toEqual(saved);
        expect(versions[0]?.company).toBe(legalEntityId);
        expect(versions[0]?.record).toMatchObject({
          contentIdentity: notice.input.contentIdentity,
          language: 'cs',
          wording: handedOver.wording,
        });
        yield* j.world.record({ noticeVersion: versions[0]?.record, repeatedStatus: repeated.status });
        // Content records nothing about the handoff; no Provision, acknowledgement or Consent follows from any of it.
        expect(yield* noticeRows).toEqual([{ ...nothingGiven, versions: 1 }]);

        // A materially different next text changes nothing Privacy holds.
        const changed = yield* j.save(legal, termsOf('Údaje z objednávky nově používáme i k obchodním nabídkám.'), {
          head: legal.revisionId,
        });
        yield* j.publish(legal, changed, 1);
        expect(yield* storedNotices).toEqual(saved);
        expect(yield* noticeRows).toEqual([{ ...nothingGiven, versions: 1 }]);

        // What Privacy holds still names the exact text, revision and language it was given, and no newer one.
        const [, contentId, variantId, revisionId, position] = versions[0]?.record.contentIdentity.split(':') ?? [];
        const held = yield* askWording({ atPosition: Number(position), contentId, revisionId, variantId });
        expect(held).toMatchObject({
          language: versions[0]?.record.language,
          revisionId: legal.revisionId,
          wording: versions[0]?.record.wording,
          wordingSha256: handedOver.wordingSha256,
        });
        const superseded = yield* readWording({ contentId, revisionId, variantId });
        expect(superseded.status, superseded.text).toBe(409);
      }).pipe(Effect.scoped),
    CASE_TIMEOUT,
  );

  suite.effect(
    'C4-06 hands over which product each part of a comparison and a collection is about, and filters nothing',
    () =>
      Effect.gen(function* comparisonBindings() {
        const j = yield* openCase('C4-06');
        const { tenantId } = j.world;
        const records = {
          chartAssetId: randomUUID(),
          firstProductId: randomUUID(),
          secondProductId: randomUUID(),
          tenantId,
        };
        const { first, second } = guideRefs(records);
        const guide = yield* j.publishedVariant('PAGE', buyingGuide(records));
        yield* j.select(guide, { useKey: 'c406-compare' });
        const answer = yield* j.shownText('c406-compare');
        const table = answer.blocks.find((entry) => entry.blockId === 'compare');
        expect(table).toMatchObject({
          columns: [
            { header: 'Teplota po 12 hodinách', unit: '°C' },
            { header: 'Hmotnost', unit: 'g' },
          ],
          rows: [
            { label: 'Termoska Alfa', subjects: [first] },
            { label: 'Termoska Beta', subjects: [second] },
          ],
        });
        expect(answer.blocks.find((entry) => entry.blockId === 'intro')?.subjects).toEqual([]);
        expect(answer.blocks.find((entry) => entry.blockId === 'test')?.subjects).toEqual([first, second]);
        expect(answer.blocks.find((entry) => entry.blockId === 'how-long')?.subjects).toEqual([first]);

        const collection = yield* j.publishedVariant('COLLECTION', {
          blocks: [
            paragraph('lead', words('Vybrali jsme dvě termosky.')),
            collectionEntry('b', second, 'Lehká'),
            collectionEntry('a', first, 'Teplá'),
          ],
          title: 'Naše termosky',
        });
        yield* j.select(collection, { useKey: 'c406-collection' });
        const shownCollection = yield* j.shownText('c406-collection');
        expect(shownCollection.catalogVerification).toBe('NOT_VERIFIED_BY_CONTENT');
        expect(shownCollection.blocks.map(({ blockId, subjects }) => ({ blockId, subjects }))).toEqual([
          { blockId: 'lead', subjects: [] },
          { blockId: 'b', subjects: [second] },
          { blockId: 'a', subjects: [first] },
        ]);
      }).pipe(Effect.scoped),
    CASE_TIMEOUT,
  );

  suite.effect(
    'C4-07 delivers an external address only while the Tenant allows its exact host',
    () =>
      Effect.gen(function* externalHosts() {
        const j = yield* openCase('C4-07');
        const host = 'partner.example';
        const url = `https://${host}/winter-care`;
        const banner = yield* j.publishedVariant('BANNER', {
          blocks: [
            {
              blockId: 'banner',
              headline: 'Péče v zimě',
              link: { target: { type: 'external', url }, text: 'Jak pečovat o dřevo' },
              type: 'banner',
            },
          ],
          title: 'Zimní péče',
        });
        yield* j.select(banner, { useKey: 'c407-banner' });
        const readBanner = j.askPublished({ context: {}, language: 'cs', use: { useKey: 'c407-banner' } });
        const linkOf = Effect.gen(function* bannerLink() {
          const response = yield* readBanner;
          expect(response.status, response.text).toBe(200);
          return response;
        });
        const refused = yield* linkOf;
        expect(refused.body).toMatchObject({
          blocks: [{ link: { target: { type: 'external', usable: false }, text: 'Jak pečovat o dřevo' } }],
          dependencies: { hostKeys: [sha256(host)] },
        });
        expect(refused.text).not.toContain(host);

        const decide = (allowed: boolean, expectedVersion: number) =>
          j.action('editor', 'change-external-domain', { allowed, expectedVersion, host });
        expect((yield* decide(true, 0)).status).toBe(200);
        expect((yield* linkOf).body).toMatchObject({ blocks: [{ link: { target: { url, usable: true } } }] });
        expect((yield* decide(false, 1)).status).toBe(200);
        const revoked = yield* linkOf;
        expect(revoked.body).toMatchObject({ blocks: [{ link: { target: { usable: false } } }] });
        expect(revoked.text).not.toContain(host);
        const listed = yield* accepted(
          ContentExternalDomainsResponseSchema,
          yield* j.read('editor', 'content-external-domains', {}),
        );
        expect(listed.domains.map((domain) => domain.host)).toContain(host);
      }).pipe(Effect.scoped),
    CASE_TIMEOUT,
  );

  suite.effect(
    'C4-08a keeps the exact asset reference and its Czech words, and gives no file access with them',
    () =>
      Effect.gen(function* mediaReference() {
        const j = yield* openCase('C4-08a');
        const { editorRoles, media, tenantId } = j.world;
        const { ref: mediaAssetRef } = yield* reserveFile(
          'navod',
          'D23 acceptance: a file that is reserved and never opened',
        );
        expect(mediaAssetRef.tenantId).toBe(tenantId);

        const page = yield* j.publishedVariant('PAGE', {
          blocks: [
            {
              alt: 'Schéma údržby termosky ve třech krocích.',
              assetRef: mediaAssetRef,
              blockId: 'diagram',
              caption: [words('Údržba termosky')],
              type: 'mediaPlacement',
            },
            paragraph('source', {
              link: { target: { type: 'external', url: 'https://manual.example/care' }, text: 'Návod výrobce' },
              type: 'link',
            }),
          ],
          title: 'Údržba',
        });
        yield* j.select(page, { useKey: 'c408-media' });
        const answer = yield* j.shownText('c408-media');
        const placement = answer.blocks.find((block) => block.blockId === 'diagram');
        expect(answer.language).toBe('cs');
        expect(placement).toMatchObject({
          alt: 'Schéma údržby termosky ve třech krocích.',
          assetRef: mediaAssetRef,
          caption: [words('Údržba termosky')],
          type: 'mediaPlacement',
        });
        expect(memberNames(placement).filter((name) => /url|href|download|available|status/iu.test(name))).toEqual([]);

        expect(answer.blocks.find((block) => block.blockId === 'source')).toMatchObject({
          spans: [{ link: { target: { type: 'external', usable: false }, text: 'Návod výrobce' } }],
        });
        // The reference opens nothing: the file's own route decides by its own permission.
        const download = media.download(mediaAssetRef.resourceId, true);
        const withoutRight = yield* download;
        expect(withoutRight.status, withoutRight.text).toBe(403);
        expect((yield* media.download(mediaAssetRef.resourceId, false)).status).toBe(401);
        // Control: with the file's own permission the same request reaches the asset, which holds no bytes yet.
        const downloader = yield* editorRoles.capabilityRole([DOWNLOAD_RIGHT]);
        yield* downloader.grant();
        const allowed = yield* download.pipe(Effect.ensuring(downloader.revoke()));
        expect(allowed.status, allowed.text).toBe(409);
        expect((yield* download).status).toBe(403);
      }).pipe(Effect.scoped),
    CASE_TIMEOUT,
  );

  suite.effect(
    'C4-08b asks Core Media for the placed assets as the person and keeps every answer its own',
    () =>
      Effect.gen(function* mediaCurrent() {
        const j = yield* openCase('C4-08b');
        const media = yield* publishedMediaPage;
        // The media permission alone asks Core Media nothing the person may not ask themselves.
        expect(yield* mediaStates(media.page)).toEqual(everyPlacement('FORBIDDEN'));

        const current = yield* j.world.editorRoles.capabilityRole([CURRENT_RIGHT]);
        yield* current.grant();
        yield* answersAsCoreMediaStands(media).pipe(
          Effect.andThen(narrowsAndFailsApart(media)),
          Effect.andThen(followsThePublication(media)),
          Effect.ensuring(current.revoke()),
        );
        // Revoked: the next read asks nothing on the person's behalf again.
        expect(yield* mediaStates(media.page)).toEqual(everyPlacement('FORBIDDEN'));
      }).pipe(Effect.scoped),
    CASE_TIMEOUT,
  );

  suite.effect(
    'C4-08c gives the exact bytes only to a person with the download right, whatever Content and Current say',
    () =>
      Effect.gen(function* mediaDownload() {
        const j = yield* openCase('C4-08c');
        const { editorRoles, media } = j.world;
        const guide = yield* reserveFile('pruvodce', 'D23 media: the guide only its readers may open');
        yield* guide.store;
        const page = yield* j.publishedVariant('PAGE', {
          blocks: [mediaPlacement('guide', guide.ref, 'Průvodce údržbou')],
          title: 'Průvodce',
        });
        const download = media.download(guide.ref.resourceId, true);
        const current = yield* editorRoles.capabilityRole([CURRENT_RIGHT]);
        yield* current.grant();
        yield* Effect.gen(function* currentIsNoDownload() {
          expect(yield* mediaStates(page)).toEqual(['guide AVAILABLE']);
          // Available is a statement about the file, not a right to open it.
          const withoutRight = yield* download;
          expect(withoutRight.status, withoutRight.text).toBe(403);
          expect(withoutRight.text).not.toContain(guide.text);
          expect((yield* media.download(guide.ref.resourceId, false)).status).toBe(401);

          const downloader = yield* editorRoles.capabilityRole([DOWNLOAD_RIGHT]);
          yield* downloader.grant();
          const allowed = yield* download.pipe(Effect.ensuring(downloader.revoke()));
          expect(allowed.status).toBe(200);
          expect(allowed.text).toBe(guide.text);
          // Revoked: the reference the page still holds opens nothing.
          expect((yield* download).status).toBe(403);
        }).pipe(Effect.ensuring(current.revoke()));
      }).pipe(Effect.scoped),
    CASE_TIMEOUT,
  );

  suite.effect(
    '#2293 serves a published image to anybody under the public id the storefront client is answered, until revoked',
    () =>
      Effect.gen(function* publicImageOfContent() {
        const j = yield* openCase('2293');
        const { editorRoles, media } = j.world;
        const reserved = yield* media.reserve({
          declaredByteSize: PIXEL.byteLength,
          declaredContentSha256: createHash('sha256').update(PIXEL).digest('hex'),
          displayFilename: 'pixel.png',
          ingestionSource: 'user',
          mimeType: 'image/png',
        });
        expect(reserved.status, reserved.text).toBe(200);
        const { mediaAssetRef } = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Struct({ mediaAssetRef: ContentAssetRefSchema })),
        )(reserved.text);
        const stored = yield* media.store(mediaAssetRef.resourceId, PIXEL);
        expect(stored.status, stored.text).toBe(200);
        const confirmed = yield* media.act('confirm-asset', { mediaAssetRef });
        expect(confirmed.status, confirmed.text).toBe(200);

        const page = yield* j.publishedVariant('PAGE', {
          blocks: [mediaPlacement('photo', mediaAssetRef, 'Fotografie')],
          title: 'Obrázek',
        });
        yield* j.select(page, { useKey: 'public-image' });
        const read = j
          .published({ context: {}, language: 'cs', mediaPublicUse: {}, use: { useKey: 'public-image' } })
          .pipe(
            Effect.map((answer) =>
              answer.outcome === 'PUBLISHED'
                ? {
                    mediaPublicUse: answer.mediaPublicUse,
                    publicIds: answer.blocks.map((block) =>
                      block.type === 'mediaPlacement' ? (block.publicId ?? null) : null,
                    ),
                  }
                : answer.outcome,
            ),
          );
        expect(yield* read).toStrictEqual({ mediaPublicUse: 'ANSWERED', publicIds: [null] });

        const publisher = yield* editorRoles.capabilityRole([GRANT_RIGHT, REVOKE_RIGHT]);
        yield* publisher.grant();
        yield* Effect.gen(function* grantedAndRevoked() {
          const granted = yield* media.act('grant-public-use', { mediaAssetRef });
          expect(granted.status, granted.text).toBe(200);
          const { publicId } = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(GrantPublicUseResultSchema))(
            granted.text,
          );
          expect(yield* read).toStrictEqual({ mediaPublicUse: 'ANSWERED', publicIds: [publicId] });

          const image = yield* media.publicImage(publicId);
          expect({ contentType: image.contentType, status: image.status }).toStrictEqual({
            contentType: 'image/png',
            status: 200,
          });
          expect(createHash('sha256').update(image.bytes).digest('hex')).toBe(
            createHash('sha256').update(PIXEL).digest('hex'),
          );

          const revoked = yield* media.act('revoke-public-use', { mediaAssetRef });
          expect(revoked.status, revoked.text).toBe(200);
          expect((yield* media.publicImage(publicId)).status).toBe(404);
          expect(yield* read).toStrictEqual({ mediaPublicUse: 'ANSWERED', publicIds: [null] });
        }).pipe(Effect.ensuring(publisher.revoke()));
      }).pipe(Effect.scoped),
    CASE_TIMEOUT,
  );

  // After C4-08b, which counts the delegations of one call in the window the Shell fixture keeps to the last 32: this
  // case makes many.
  suite.effect(
    'C4-03s determines per Storefront only what its owner confirms now, and reads exactly that back',
    () =>
      Effect.gen(function* perStorefront() {
        yield* openCase('C4-03s');
        const shop = yield* storefrontSelectionSetAndReadBack;
        yield* storefrontRefusals(shop);
        yield* storefrontBoundaryOutageAndEnd(shop);
        yield* storefrontClientScopes(shop);
      }).pipe(Effect.scoped),
    CASE_TIMEOUT,
  );

  suite.effect(
    'C4-09 follows one guide through preview, publication, a newer draft, a change and withdrawal, without a stand-in',
    () =>
      Effect.gen(function* guideAndSeo() {
        const j = yield* openCase('C4-09');
        const { tenantId } = j.world;
        const records = {
          chartAssetId: randomUUID(),
          firstProductId: randomUUID(),
          secondProductId: randomUUID(),
          tenantId,
        };
        const useKey = 'c409-guide';
        const note = 'Ptala se paní Marie z Brna';
        const guide = yield* j.newVariant('ARTICLE');
        const first = yield* j.save(guide, buyingGuide(records), { note });
        yield* j.select(guide, { useKey });
        const preview = yield* accepted(
          ContentRevisionPreviewResponseSchema,
          yield* j.read('editor', PREVIEW, {
            contentId: guide.contentId,
            revisionId: first,
            variantId: guide.variantId,
          }),
        );
        expect(preview).toMatchObject({ revision: { editorialNote: note, revisionId: first }, status: 'PREVIEW' });
        expect((yield* j.shown(useKey)).outcome).toBe('SELECTED_NOT_PUBLISHED');
        yield* j.publish(guide, first);

        const changed = { intro: 'Změřili jsme znovu po dvanácti hodinách.' };
        const second = yield* j.save(guide, buyingGuide(records, changed), { head: first });
        const ask = j.askPublished({ context: {}, language: 'cs', use: { useKey } });
        const whole = yield* ask;
        expect(whole.body).toMatchObject({
          attribution: { author: 'Jana Nováková', method: 'Vlastní měření v dílně', testedOn: '2026-10-14' },
          language: 'cs',
          outcome: 'PUBLISHED',
          revisionRef: { resourceId: first },
          seo: {
            entries: [
              { field: 'title', text: 'Jak vybrat termosku' },
              { field: 'description', text: 'Srovnání dvou termosek podle vlastního měření.' },
              { field: 'summary', text: 'Alfa drží teplo déle, Beta je lehčí.' },
              { field: 'description', text: 'Beta: lehká termoska na krátké túry.' },
            ],
            publisher: { name: 'Dílna a spol.' },
          },
        });
        expect(whole.text).toContain('Která termoska udrží čaj teplý?');
        expect(whole.text).not.toContain(changed.intro);
        expect(whole.text).not.toContain(note);
        expect(whole.text).not.toContain('Marie');

        yield* j.publish(guide, second, 1);
        const republished = yield* ask;
        expect(republished.body).toMatchObject({ revisionRef: { resourceId: second } });
        expect(republished.text).toContain(changed.intro);

        // A language nobody wrote, and a page without search texts, are answered as absent.
        expect((yield* j.shown(useKey, 'de')).outcome).toBe('NO_SELECTION');
        const german = { context: {}, expectedContentRef: j.contentRef(guide.contentId), language: 'de' };
        expect((yield* j.published({ ...german, use: { useKey } })).outcome).toBe('LANGUAGE_MISSING');
        const plain = yield* j.publishedVariant('PAGE', textPage('Bez SEO', 'Jen text.'));
        yield* j.select(plain, { useKey: 'c409-plain' });
        const withoutSeo = yield* j.shownText('c409-plain');
        expect(withoutSeo.seo).toBeUndefined();
        expect(withoutSeo.attribution).toBeUndefined();

        yield* j.withdraw(guide, 2);
        const withdrawn = yield* ask;
        expect(withdrawn.body).toMatchObject({ outcome: 'SELECTED_WITHDRAWN' });
        expect(memberNames(withdrawn.body).filter((name) => ['blocks', 'seo', 'title'].includes(name))).toEqual([]);
        expect(withdrawn.text).not.toContain('termoska');
      }).pipe(Effect.scoped),
    CASE_TIMEOUT,
  );

  suite.effect(
    'C4-10 and C4-11 (D23 share) read a static page: no price or stock owner is deployed and the read takes no session or cart',
    () =>
      Effect.gen(function* staticPage() {
        const j = yield* openCase('C4-10');
        const { composition } = j.world;
        // A property of this suite's composition, kept in the record; no product behaviour makes it fail.
        const deployed = composition.map(({ appId }) => appId);
        expect(deployed).toContain('content');
        expect(
          deployed.filter((appId) => /pricing|availability|assortment|inventory|catalog|promotion/u.test(appId)),
        ).toEqual([]);
        const page = yield* j.publishedVariant('SERVICE_PAGE', textPage('Doprava a platba', 'Doručujeme po celé ČR.'));
        yield* j.select(page, { useKey: 'c410-delivery' });
        // The read takes no session or cart: the relayed storefront client's token is its whole context.
        const response = yield* j.askPublished({ context: {}, language: 'cs', use: { useKey: 'c410-delivery' } });
        expect(response.status, response.text).toBe(200);
        expect(response.body).toMatchObject({ outcome: 'PUBLISHED', title: 'Doprava a platba' });
        expect(
          memberNames(response.body).filter((name) => /price|stock|availab|amount|currency|visib/iu.test(name)),
        ).toEqual([]);
        yield* j.world.record({ deployed });
      }).pipe(Effect.scoped),
    CASE_TIMEOUT,
  );

  suite.effect(
    'Published clients: every client function that takes an explicit authorization works against the built server',
    () =>
      Effect.gen(function* publishedClients() {
        const j = yield* openCase('CLIENTS');
        yield* j.world.record(yield* publishedClientRoundTrip);
      }).pipe(Effect.scoped),
    CASE_TIMEOUT,
  );

  suite.effect(
    'Outage: a Content dependency that cannot be reached is unavailability, never an empty selection',
    () =>
      Effect.gen(function* unreachableDependencies() {
        const j = yield* openCase('OUTAGE');
        const { databaseRelay, engineRelay } = j.world;
        const page = yield* j.publishedVariant('PAGE', textPage('Kontakt', 'Volejte nás.'));
        yield* j.select(page, { useKey: CONTACT_USE });
        const ask = j.askPublished({ context: {}, language: 'cs', use: { useKey: CONTACT_USE } });
        expect((yield* ask).body).toMatchObject({ outcome: 'PUBLISHED' });
        expect(databaseRelay.relayed()).toBeGreaterThan(0);
        expect(engineRelay.relayed()).toBeGreaterThan(0);
        // The storefront client's admission is its workload binding in the database; a person's is decided by the engine.
        const staffAsk = j.askPublished({ context: {}, language: 'cs', use: { useKey: CONTACT_USE } }, 'editor');
        expect((yield* staffAsk).status).toBe(200);
        // The storefront read does not ask the authorization engine, so only the staff read is probed without it.
        for (const [dependency, relay, probe] of [
          ['database, storefront client', databaseRelay, ask],
          ['database, staff', databaseRelay, staffAsk],
          ['authorization engine, staff', engineRelay, staffAsk],
        ] as const) {
          const down = yield* relay.cut.pipe(Effect.andThen(probe), Effect.ensuring(relay.restore));
          expect(down.status, `${dependency}: ${down.text}`).toBe(503);
          expect(down.text).not.toContain('NO_SELECTION');
          const recovered = yield* probe.pipe(
            Effect.filterOrFail(
              ({ status }) => status === 200,
              () => new ContentAcceptanceUnavailable({ reason: 'Content has not reconnected yet' }),
            ),
            Effect.retry({ schedule: Schedule.spaced('250 millis'), times: 40 }),
          );
          expect(recovered.body).toMatchObject({ outcome: 'PUBLISHED' });
        }
      }).pipe(Effect.scoped),
    CASE_TIMEOUT,
  );
});
