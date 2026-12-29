// @rstest-environment happy-dom
// The pictures of the "E-shop a obrázky" tab are part of the tab's draft: an upload stores the file at once but the
// picture joins the public gallery, and order, main picture and removals change, only with the tab's one Uložit. That
// save sends the whole gallery naming the product version the draft was read at, so a save over someone else's
// change of the product is refused as a conflict. Real clients, translations and router run against in-process HTTP contracts.
import { saveLabelsFor } from '@app/admin-ui';
import { acted, buttons, text, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import type { MediaImageUpload } from '@app/core-runtime/media/image-contract';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { DateTime, Deferred, Effect, Layer, Option, Predicate, Schema } from 'effect';
import { constVoid } from 'effect/Function';
import { act } from 'react';
import { afterEach, beforeEach, expect, it } from 'effect-rstest';
import { changeProductImagesActionSchemaErrorLive } from '../../api/change-product-images-action-problems.ts';
import { manageCatalogActionSchemaErrorLive } from '../../api/manage-catalog-action-problems.ts';
import { ApplyCommandResultSchema } from '../../shared/actions/apply-command.ts';
import {
  ChangeProductImagesActionApi,
  ChangeProductImagesActionConflictProblemSchema,
  ChangeProductImagesActionIneligibleProblemSchema,
  ChangeProductImagesPayloadSchema,
} from '../../shared/apis/change-product-images-action.ts';
import type { ChangeProductImagesActionProblem } from '../../shared/apis/change-product-images-action.ts';
import { ManageCatalogActionApi, ManageCatalogPayloadSchema } from '../../shared/apis/manage-catalog-action.ts';
import { ProductRecordSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import {
  editableSlugsOf,
  eshopCommandsOf,
  eshopDraftOf,
} from '../../src/routes/[lang]/provoz/produkty/product-eshop-draft.ts';
import { EshopPanel } from '../../src/routes/[lang]/provoz/produkty/product-eshop-panel.tsx';
import type { StageImage } from '../../src/routes/[lang]/provoz/produkty/product-image-gallery.tsx';
import { moduleText, mountInRoute } from '../support/module-ui.ts';

const labels = saveLabelsFor('cs');
const t = moduleText('cs');
const copy = {
  moveLater: t('merchandise.pages.products.gallery.moveLaterLabel', { position: 1 }),
  remove: t('merchandise.pages.products.gallery.removeLabel', { position: 1 }),
  saveRejected: t('merchandise.pages.products.gallery.saveRejected'),
};

const first = 'https://www.akros.cz/data/product/first.jpg';
const second = 'https://www.akros.cz/data/product/second.jpg';
const staged = 'media:0192f3a0-0000-7000-8000-0000000000aa';

const product = Schema.decodeSync(ProductRecordSchema)({
  active: true,
  category: 'Zrnková káva',
  createdAt: '2026-10-20T09:00:00.000Z',
  currentPriceMinor: 25_804,
  id: 'product-1',
  images: [first, second],
  lowStock: false,
  lowStockThreshold: 3,
  name: 'Etiopie',
  priceHistory: [],
  sku: 'ETI-250',
  stockOnHand: 12,
  stockValueMinor: 309_648,
  unit: 'ks',
  updatedAt: '2026-10-20T09:00:00.000Z',
  variants: [],
  vatRate: 12,
});

const conflict = Schema.decodeSync(ChangeProductImagesActionConflictProblemSchema)({
  _tag: 'ChangeProductImagesActionConflictProblem',
  code: 'merchandise_revision_conflict',
  detail: 'Changed',
  status: 409,
  title: 'Conflict',
  type: 'urn:test:conflict',
});

const galleryRequests: (typeof ChangeProductImagesPayloadSchema.Type)[] = [];
const settingsRequests: (typeof ManageCatalogPayloadSchema.Type)[] = [];
/** A product write answers with the product's version after it. */
const saved = Schema.decodeSync(ApplyCommandResultSchema)({
  entityIds: [],
  revision: 8,
  updatedAt: '2026-10-20T09:00:01.000Z',
});
let galleryAnswer: Effect.Effect<typeof saved, ChangeProductImagesActionProblem> = Effect.succeed(saved);
const OwnerGalleryApi = ChangeProductImagesActionApi.prefix('/merchandise-api');
const OwnerSettingsApi = ManageCatalogActionApi.prefix('/merchandise-api');
const network = browserNetwork(
  shellGatewayIssuer({ merchandise: '/merchandise-api' }).application,
  serveApi(
    OwnerGalleryApi,
    HttpApiBuilder.group(OwnerGalleryApi, 'changeProductImagesAction', (group) =>
      group.handle('execute', ({ payload }) =>
        // Decoded through the command schema just as at real ingress.
        Schema.decodeEffect(ChangeProductImagesPayloadSchema)(payload).pipe(
          Effect.orDie,
          Effect.flatMap((decoded) => {
            galleryRequests.push(decoded);
            return galleryAnswer;
          }),
        ),
      ),
    ).pipe(Layer.provide(changeProductImagesActionSchemaErrorLive)),
  ),
  serveApi(
    OwnerSettingsApi,
    HttpApiBuilder.group(OwnerSettingsApi, 'manageCatalogAction', (group) =>
      group.handle('execute', ({ payload }) =>
        Schema.decodeEffect(ManageCatalogPayloadSchema)(payload).pipe(
          Effect.orDie,
          Effect.map((decoded) => {
            settingsRequests.push(decoded);
            return saved;
          }),
        ),
      ),
    ).pipe(Layer.provide(manageCatalogActionSchemaErrorLive)),
  ),
);

/** Each gallery save with the product version it named. */
const gallerySaves = () =>
  galleryRequests.map(({ command }) => ({
    change: command.change,
    named: command.expectedUpdatedAt === undefined ? undefined : DateTime.formatIso(command.expectedUpdatedAt),
  }));

const committed: string[] = [];
const staging: MediaImageUpload[] = [];

/** Stores the picture at once, as the Action does, and names it. */
const stage: StageImage = (image, onOutcome) => {
  staging.push(image);
  onOutcome({ image: staged, ok: true, revision: 7 });
};

const upload: MediaImageUpload = {
  filename: 'detail.png',
  full: { contentBase64: 'AA==', height: 1, width: 1 },
};

const ineligible = Schema.decodeSync(ChangeProductImagesActionIneligibleProblemSchema)({
  _tag: 'ChangeProductImagesActionIneligibleProblem',
  code: 'merchandise_reference_ineligible',
  detail: 'Gone',
  status: 422,
  title: 'Ineligible',
  type: 'urn:test:ineligible',
});

const settingsSaves = () =>
  settingsRequests.map((payload) => ({
    command: payload.command,
    expectedRevision: payload.expectedRevision,
  }));

const mountWith = ({
  canWrite,
  shown = product,
  showTranslations = true,
  stageImage = stage,
}: {
  readonly canWrite: boolean;
  readonly shown?: typeof product;
  readonly showTranslations?: boolean;
  readonly stageImage?: StageImage;
}) =>
  mountInRoute(
    <EshopPanel
      canWrite={canWrite}
      canWriteImages
      onCommitted={(message) => {
        committed.push(message);
      }}
      onReload={constVoid}
      prepare={() => Effect.succeed(upload)}
      product={shown}
      revision={7}
      showTranslations={showTranslations}
      stage={stageImage}
    />,
  );
const mount = () => mountWith({ canWrite: false });

const button = (name: string) => Option.getOrThrow(Option.fromNullishOr(buttons(name)[0]));
const labelled = (name: string) =>
  Option.getOrThrow(Option.fromNullishOr(document.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)));
const field = (id: string) => Option.getOrThrow(Option.fromNullOr(document.querySelector<HTMLInputElement>(`#${id}`)));
const tiles = () => document.querySelectorAll('[data-testid="gallery-image"]').length;

const click = (element: HTMLElement) =>
  acted(() => {
    element.click();
  });

const typeInto = (id: string, value: string) =>
  acted(() => {
    const input = Option.getOrThrow(Option.fromNullOr(document.querySelector<HTMLInputElement>(`#${id}`)));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

/** Picks a file in the picker's own input (not the form field), as the browser would. */
const pick = (file: File) =>
  acted(() => {
    const input = Option.getOrThrow(
      Option.fromNullOr(document.querySelector<HTMLInputElement>('input[type="file"][id$=":input"]')),
    );
    Object.defineProperty(input, 'files', { configurable: true, value: [file] });
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

beforeEach(() => {
  committed.length = 0;
  staging.length = 0;
  galleryRequests.length = 0;
  settingsRequests.length = 0;
  galleryAnswer = Effect.succeed(saved);
});

afterEach(unmountAll);

it.live('reordering and removing change only the draft; Uložit sends the gallery once, naming its version', () =>
  Effect.gen(function* reorderThenSave() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mount();
    expect(buttons(labels.save)).toHaveLength(1);
    expect(button(labels.save).disabled).toBe(true);

    // "Move later" on the main picture makes the second one main.
    yield* click(labelled(copy.moveLater));
    yield* networkIdle;
    expect(gallerySaves()).toEqual([]);
    expect(button(labels.save).disabled).toBe(false);

    yield* click(button(labels.save));
    yield* waitUntil(() => committed.length === 1);
    yield* networkIdle;
    expect(gallerySaves()).toEqual([
      { change: { _tag: 'Set', images: [second, first] }, named: '2026-10-20T09:00:00.000Z' },
    ]);
    // The settings did not change, so only the gallery was sent.
    expect(settingsRequests).toEqual([]);
  }),
);

it.live('an uploaded picture is stored at once but reaches the e-shop only with Uložit', () =>
  Effect.gen(function* uploadThenSave() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const stagedDone = yield* Deferred.make<true>();
    yield* mountWith({
      canWrite: false,
      stageImage: (image, onOutcome) => {
        stage(image, onOutcome);
        Deferred.doneUnsafe(stagedDone, Effect.succeed(true));
      },
    });
    yield* pick(new File([new Uint8Array([1])], 'detail.png', { type: 'image/png' }));
    yield* Deferred.await(stagedDone);
    yield* waitUntil(() => tiles() === 3);
    yield* waitUntil(() => !button(labels.save).disabled);
    yield* networkIdle;
    expect(staging).toHaveLength(1);
    // Nothing reached the public gallery yet.
    expect(gallerySaves()).toEqual([]);

    yield* click(button(labels.save));
    yield* waitUntil(() => committed.length === 1);
    yield* networkIdle;
    expect(gallerySaves()).toEqual([
      { change: { _tag: 'Set', images: [first, second, staged] }, named: '2026-10-20T09:00:00.000Z' },
    ]);
  }),
);

it.live('a save over someone else’s newer change is refused as a conflict and keeps the draft', () =>
  Effect.gen(function* staleSave() {
    yield* Layer.build(network);
    galleryAnswer = Effect.fail(conflict);
    yield* pinTestDocument;
    yield* mount();
    yield* click(labelled(copy.remove));
    expect(tiles()).toBe(1);
    yield* click(button(labels.save));
    yield* waitUntil(() => buttons(labels.reloadLatest).length === 1);
    yield* networkIdle;
    expect(gallerySaves()).toHaveLength(1);
    expect(committed).toEqual([]);
    expect(tiles()).toBe(1);
  }),
);

it.live('an untouched gallery leaves without asking', () =>
  Effect.gen(function* untouched() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    const view = yield* mount();
    yield* Effect.promise(() =>
      act(async () => {
        await view.router.navigate({ to: '/cs/other' });
      }),
    );
    yield* networkIdle;
    expect(view.router.state.location.pathname).toBe('/cs/other');
    expect(buttons(labels.stay)).toHaveLength(0);
  }),
);

it.live(
  'settings saved before a refused gallery stay saved; the gallery reason shows and Uložit retries it alone',
  () =>
    Effect.gen(function* partlySaved() {
      yield* Layer.build(network);
      galleryAnswer = Effect.fail(ineligible);
      yield* pinTestDocument;
      yield* mountWith({ canWrite: true });
      yield* typeInto('eshop-slug', 'etiopie-250');
      yield* click(labelled(copy.remove));
      yield* click(button(labels.save));
      yield* waitUntil(() => text().includes(copy.saveRejected));
      yield* networkIdle;
      expect(settingsSaves()).toHaveLength(1);
      expect(committed).toEqual([]);
      // The slug went through: it is not reported as taken, and Uložit stays usable for the gallery.
      expect(document.querySelector('[aria-invalid="true"]')).toBeNull();
      expect(button(labels.save).disabled).toBe(false);

      galleryAnswer = Effect.succeed(saved);
      yield* click(button(labels.save));
      yield* waitUntil(() => committed.length === 1);
      yield* networkIdle;
      expect(settingsSaves()).toHaveLength(1);
      // Both name the version the settings left.
      expect(gallerySaves()).toEqual([
        { change: { _tag: 'Set', images: [second] }, named: '2026-10-20T09:00:01.000Z' },
        { change: { _tag: 'Set', images: [second] }, named: '2026-10-20T09:00:01.000Z' },
      ]);
    }),
);

it('cannot send a hidden translation from a restored draft or block the Czech edit on its invalid slug', () => {
  const confirmed = eshopDraftOf(product);
  const restored = { ...confirmed, nameEn: 'Coffee', slugEn: 'unfinished slug' };
  expect(eshopCommandsOf(product.id, restored, confirmed, false)).toEqual([]);
  const changed = { ...restored, slug: 'kava' };
  expect(editableSlugsOf(changed, false)).toEqual(['kava']);
  const commands = eshopCommandsOf(product.id, changed, confirmed, false);
  expect(commands).toHaveLength(1);
  expect(commands).toEqual([
    { _tag: 'UpdateProduct', id: product.id, patch: { published: true, slug: 'kava', stockTracked: true } },
  ]);
  expect(eshopCommandsOf(product.id, { ...changed, slugEn: 'coffee' }, confirmed, true)[0]).toMatchObject({
    patch: { localized: { en: { name: 'Coffee', slug: 'coffee' } } },
  });
});

it.live('AKROS edits the Czech product address without showing or replacing translations', () =>
  Effect.gen(function* czechProduct() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountWith({
      canWrite: true,
      shown: {
        ...product,
        localized: { en: { name: 'Ethiopia', slug: 'ethiopia' }, sk: { name: 'Etiópia', slug: 'etiopia' } },
        sourceLocales: ['en'],
      },
      showTranslations: false,
    });
    expect(document.querySelector('#eshop-name-en, #eshop-slug-en, #eshop-name-sk, #eshop-slug-sk')).toBeNull();
    expect(text()).not.toContain('Název a adresa v angličtině a slovenštině');
    yield* typeInto('eshop-slug', 'etiopie-250');
    yield* click(button(labels.save));
    yield* waitUntil(() => committed.length === 1);
    expect(settingsRequests).toHaveLength(1);
    expect(Predicate.isTagged(settingsRequests[0]?.command, 'UpdateProduct')).toBe(true);
    expect(settingsRequests[0]?.command).toMatchObject({ id: product.id, patch: { slug: 'etiopie-250' } });
    expect(settingsRequests[0]?.command).not.toHaveProperty('patch.localized');
  }),
);

it.live('a name the ERP owns is read-only with one line why; the languages it does not send stay editable', () =>
  Effect.gen(function* sourceOwnedNames() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountWith({
      canWrite: true,
      shown: {
        ...product,
        importedVia: 'symmy',
        localized: { en: { name: 'Ethiopia', slug: 'ethiopia' } },
        sourceLocales: ['en'],
      },
    });
    expect(text()).toContain('Název a adresa v angličtině a slovenštině');
    expect([field('eshop-name-en').disabled, field('eshop-slug-en').disabled]).toEqual([true, true]);
    expect([field('eshop-name-sk').disabled, field('eshop-slug-sk').disabled]).toEqual([false, false]);
  }),
);
