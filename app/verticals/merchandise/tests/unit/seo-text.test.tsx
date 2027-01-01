// @rstest-environment happy-dom
// The SEO fields of a product and a category show what the e-shop publishes, automatic or manual, and only a manual
// value is ever saved. Real clients, translations and router run against in-process HTTP contracts.
import { saveLabelsFor } from '@app/admin-ui';
import { acted, text, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { CategoryNodeSchema, ProductRecordSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { Effect, Layer, Option, Schema } from 'effect';
import { constVoid } from 'effect/Function';
import { afterEach, beforeEach, expect, it } from 'effect-rstest';
import { manageCatalogActionSchemaErrorLive } from '../../api/manage-catalog-action-problems.ts';
import { ManageCatalogResultSchema } from '../../shared/actions/manage-catalog.ts';
import type { ManageCatalogPayloadSchema } from '../../shared/actions/manage-catalog.ts';
import { ManageCatalogActionApi } from '../../shared/apis/manage-catalog-action.ts';
import { CategoryEditPanel } from '../../src/routes/[lang]/provoz/produkty/category-admin-panel.tsx';
import { CatalogContentPanel } from '../../src/routes/[lang]/provoz/produkty/product-catalog-content.tsx';
import { mountInRoute } from '../support/module-ui.ts';

const labels = saveLabelsFor('cs');
const commands: (typeof ManageCatalogPayloadSchema.Encoded)[] = [];
const saved = Schema.decodeUnknownSync(ManageCatalogResultSchema)({
  entityIds: [],
  revision: 5,
  updatedAt: '2026-10-20T09:00:01.000Z',
});
const OwnerActionApi = ManageCatalogActionApi.prefix('/merchandise-api');
const network = browserNetwork(
  shellGatewayIssuer({ merchandise: '/merchandise-api' }).application,
  serveApi(
    OwnerActionApi,
    HttpApiBuilder.group(OwnerActionApi, 'manageCatalogAction', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.sync(() => {
          commands.push(payload);
          return saved;
        }),
      ),
    ).pipe(Layer.provide(manageCatalogActionSchemaErrorLive)),
  ),
);

const rivet = (id: string, name: string, active = true) => ({
  active,
  attributes: '',
  availability: 'IN_STOCK' as const,
  id,
  name,
  priceHistory: [],
  priceMinor: 100,
  sku: id,
  stockOnHand: 1,
});
const rivets = {
  active: true,
  category: 'Nýty',
  createdAt: '2026-10-20T09:00:00.000Z',
  currentPriceMinor: 100,
  id: 'product-16626',
  lowStock: false,
  lowStockThreshold: 0,
  name: 'NÝTY TRHACÍ ISO 15983/A2',
  priceHistory: [],
  sku: '10733700',
  stockOnHand: 1,
  stockValueMinor: 100,
  unit: 'ks' as const,
  updatedAt: '2026-10-20T09:00:00.000Z',
  variantRecords: [
    rivet('a', 'nýt 3 x 6 /A2'),
    rivet('b', 'nýt 6,4 x 40 /A2'),
    // Not on the product page, so not in its description.
    rivet('c', 'nýt 8 x 90 /A2', false),
  ],
  variants: [],
  vatRate: 21 as const,
};
const automaticDescription =
  'NÝTY TRHACÍ ISO 15983/A2. Průměr: 3–6,4 mm. Délka: 6–40 mm. Materiál: nerez A2. Na výběr 2 varianty. Kód produktu: 10733700.';

const mountProduct = (seo: { readonly seoDescription?: string; readonly seoTitle?: string } = {}) =>
  mountInRoute(
    <CatalogContentPanel
      canWrite
      category={null}
      hasCategoryTree={false}
      onCommitted={constVoid}
      onReload={constVoid}
      product={Schema.decodeSync(ProductRecordSchema)({ ...rivets, ...seo })}
      revision={4}
      storefrontKind="akros"
    />,
    { path: 'provoz/produkty', url: '/cs/provoz/produkty' },
  );

const mountCategory = (seo: { readonly seoDescription?: string; readonly seoTitle?: string } = {}) =>
  mountInRoute(
    <CategoryEditPanel
      category={Schema.decodeSync(CategoryNodeSchema)({
        hasChildren: false,
        id: 'srouby',
        name: 'Šrouby',
        parentId: null,
        position: 1,
        slug: 'srouby',
        ...seo,
      })}
      childNames={[]}
      onBack={constVoid}
      onDeleted={constVoid}
      onSaved={constVoid}
      parentNames={[]}
      revision={4}
      showTranslations={false}
      siblings={[]}
      storefrontKind="akros"
    />,
    { path: 'provoz/produkty', url: '/cs/provoz/produkty' },
  );

const field = (id: string) =>
  Option.getOrThrow(Option.fromNullOr(document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`#${id}`)));
const state = (id: string) => document.querySelector(`[data-testid="${id}-state"]`)?.textContent;
const type = (id: string, value: string) =>
  acted(() => {
    const input = field(id);
    input.focus();
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
/** Leaves the focused field for `id`. */
const leaveFor = (id: string) => acted(() => field(id).focus());
const button = (name: string) =>
  [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (entry) => (entry.getAttribute('aria-label') ?? entry.textContent?.trim()) === name,
  );
const click = (name: string) => acted(() => Option.getOrThrow(Option.fromUndefinedOr(button(name))).click());
const sentPatch = () => {
  const command = commands.at(-1)?.command;
  return command !== undefined && 'patch' in command ? command.patch : undefined;
};

beforeEach(() => {
  commands.length = 0;
});
afterEach(unmountAll);

it.live('a product without manual SEO shows the values the e-shop generates and never saves them', () =>
  Effect.gen(function* automaticProduct() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountProduct();
    expect(field('content-seo-title').value).toBe(rivets.name);
    expect(field('content-seo-description').value).toBe(automaticDescription);
    expect(state('content-seo-title')).toBe('Automaticky');
    expect(state('content-seo-description')).toBe('Automaticky');
    expect(text()).not.toContain('krátký popis.');

    yield* acted(() => field('content-seo-description').focus());
    yield* leaveFor('content-brand');
    yield* networkIdle;
    expect(button(labels.save)?.disabled).toBe(true);
    expect(commands).toEqual([]);

    // Another field of the tab is saved without them.
    yield* type('content-brand', 'AKROS');
    yield* click(labels.save);
    yield* waitUntil(() => commands.length === 1);
    expect(sentPatch()).toMatchObject({ brand: 'AKROS' });
    expect(sentPatch()).not.toHaveProperty('seoTitle');
    expect(sentPatch()).not.toHaveProperty('seoDescription');
  }),
);

it.live('a manual product value wins and clearing it restores the automatic one', () =>
  Effect.gen(function* manualProduct() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountProduct({ seoDescription: 'Vlastní popis', seoTitle: 'Vlastní titulek' });
    expect(field('content-seo-title').value).toBe('Vlastní titulek');
    expect(field('content-seo-description').value).toBe('Vlastní popis');
    expect(state('content-seo-description')).toBe('Ručně');

    yield* type('content-seo-description', '');
    expect(field('content-seo-description').value).toBe('');
    yield* leaveFor('content-brand');
    expect(field('content-seo-description').value).toBe(automaticDescription);
    expect(state('content-seo-description')).toBe('Automaticky');
    yield* click('Obnovit automatickou hodnotu: SEO titulek');
    expect(field('content-seo-title').value).toBe(rivets.name);

    yield* click(labels.save);
    yield* waitUntil(() => commands.length === 1);
    expect(sentPatch()).toMatchObject({ seoDescription: '', seoTitle: '' });
  }),
);

it.live('a category shows its automatic SEO, and saves only a manual value', () =>
  Effect.gen(function* categorySeo() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountCategory({ seoDescription: '' });
    expect(field('category-seo-title').value).toBe('Šrouby');
    expect(field('category-seo-description').value).toBe('Šrouby v e-shopu AKROS. Ceny a skladová dostupnost online.');
    expect(state('category-seo-description')).toBe('Automaticky');
    expect(button(labels.save)?.disabled).toBe(true);
    yield* type('category-seo-title', 'Nerezové šrouby');
    expect(state('category-seo-title')).toBe('Ručně');
    yield* click(labels.save);
    yield* waitUntil(() => commands.length === 1);
    expect(sentPatch()).toEqual({ seoTitle: 'Nerezové šrouby' });
  }),
);

it.live('clearing a manual category value restores the automatic one', () =>
  Effect.gen(function* clearedCategory() {
    yield* Layer.build(network);
    yield* pinTestDocument;
    yield* mountCategory({ seoTitle: 'Nerezové šrouby' });
    yield* type('category-seo-title', '');
    yield* leaveFor('category-name');
    expect(field('category-seo-title').value).toBe('Šrouby');
    yield* click(labels.save);
    yield* waitUntil(() => commands.length === 1);
    expect(sentPatch()).toEqual({ seoTitle: '' });
  }),
);
