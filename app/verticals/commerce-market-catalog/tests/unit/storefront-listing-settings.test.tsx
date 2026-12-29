// @rstest-environment happy-dom
// Real module providers, toaster and generated Action client; the public HTTP contract answers in process.
import { acted, buttons, settle, text, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import { ActionProposalAcceptedSchema } from '@app/core-runtime/http/action-proposal';
import {
  ManageCatalogActionApi,
  ManageCatalogActionConflictProblemSchema,
  ManageCatalogActionInvalidProblemSchema,
  ManageCatalogActionSchemaErrorMiddleware,
} from '@app/merchandise/apis/manage-catalog-action';
import type { ManageCatalogPayloadSchema } from '@app/merchandise/apis/manage-catalog-action';
import { ApplyCommandResultSchema } from '@app/merchandise/contracts/apply-command';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { HttpApiBuilder, HttpApiMiddleware } from '@modern-js/bff-effect/effect-edge';
import { Toaster, toaster } from '@techsio/ui-kit/molecules/toast';
import { Effect, Layer, Option, Schema } from 'effect';
import { afterEach, beforeEach, expect, it } from 'effect-rstest';
import { StorefrontListingSetting } from '../../src/routes/[lang]/prodej/eshopy/page.tsx';
import { moduleText, mountInRoute } from '../support/module-ui.ts';

const committed = Schema.decodeUnknownSync(ApplyCommandResultSchema)({ entityIds: [], revision: 18 });
const proposal = Schema.decodeUnknownSync(ActionProposalAcceptedSchema)({
  _tag: 'ActionProposalAccepted',
  expiresAt: '2030-01-01T00:00:00.000Z',
  proposalId: '22222222-2222-4222-8222-222222222222',
});
type OwnerProblem = typeof ManageCatalogActionConflictProblemSchema.Type;
let answer: Effect.Effect<typeof committed | typeof proposal, OwnerProblem> = Effect.succeed(committed);
const commands: (typeof ManageCatalogPayloadSchema.Encoded)[] = [];
const OwnerApi = ManageCatalogActionApi.prefix('/merchandise-api');
const network = browserNetwork(
  shellGatewayIssuer({ merchandise: '/merchandise-api' }).application,
  serveApi(
    OwnerApi,
    HttpApiBuilder.group(OwnerApi, 'manageCatalogAction', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.suspend(() => {
          commands.push(payload);
          return answer;
        }),
      ),
    ).pipe(
      Layer.provide(
        HttpApiMiddleware.layerSchemaErrorTransform(ManageCatalogActionSchemaErrorMiddleware, () =>
          Effect.fail(
            ManageCatalogActionInvalidProblemSchema.make({
              detail: 'The test endpoint received an invalid request.',
              status: 400,
              title: 'Invalid request',
              type: 'https://ontos.dev/problems/action-invalid',
            }),
          ),
        ),
      ),
    ),
  ),
);

const czech = moduleText('cs');
const copy = (path: string) => czech(`commerce-market-catalog.${path}`);
const input = () =>
  Option.getOrThrow(Option.fromNullOr(document.querySelector<HTMLInputElement>('input[type="checkbox"]')));
const save = () =>
  Option.getOrThrow(
    Option.fromUndefinedOr(buttons(copy('eshops.listing.save'))[0] ?? buttons(copy('eshops.listing.saving'))[0]),
  );
const mount = (canManageCatalog = true, appId = 'akros-storefront') =>
  Effect.gen(function* mountStorefrontSetting() {
    yield* pinTestDocument;
    yield* mountInRoute(
      <>
        <StorefrontListingSetting appId={appId} refresh={Effect.void} settings={{ canManageCatalog, revision: 17 }} />
        <Toaster />
      </>,
    );
  });
const tariff = (name: string) => document.querySelector<HTMLInputElement>(`input[name="${name}"]`);
const editTariff = (name: string, value: string) =>
  acted(() => {
    const field = Option.getOrThrow(Option.fromNullOr(tariff(name)));
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
const toggle = () => acted(() => input().click());
const clickSave = () => acted(() => save().click());
const saved = () => text().includes(copy('eshops.listing.saved'));

beforeEach(() => {
  commands.length = 0;
  answer = Effect.succeed(committed);
  toaster.remove();
});

afterEach(() => {
  unmountAll();
  toaster.remove();
});

it.live('lists only main products by default on AKROS and SroubShop and on no other e-shop', () =>
  Effect.gen(function* defaults() {
    for (const [appId, checked] of [
      ['akros-storefront', true],
      ['sroubshop-storefront', true],
      ['n1-storefront', false],
    ] as const) {
      yield* mount(true, appId);
      expect(input().checked).toBe(checked);
      expect(tariff('PPL-maxLengthCm') !== null).toBe(appId === 'akros-storefront');
      expect(tariff('comgate-PPL') !== null).toBe(appId === 'akros-storefront');
      expect(text().includes(copy('eshops.warehouses.label'))).toBe(appId !== 'n1-storefront');
      unmountAll();
    }
  }).pipe(Effect.provide(network)),
);

it.live('sends the changed checkbox only after Save', () =>
  Effect.gen(function* explicitSave() {
    yield* mount();
    expect(input().checked).toBe(true);
    expect(save().disabled).toBe(true);
    yield* toggle();
    expect(input().checked).toBe(false);
    yield* networkIdle;
    expect(commands).toEqual([]);
    yield* clickSave();
    yield* networkIdle;
    yield* waitUntil(saved);
    expect(commands).toEqual([
      {
        command: {
          _tag: 'ConfigureStorefrontCatalog',
          mainSourceProductsOnly: false,
          storefrontAppId: 'akros-storefront',
          warehouseDisplay: 'availability',
        },
        expectedRevision: 17,
      },
    ]);
    expect(input().checked).toBe(false);
    expect(save().disabled).toBe(true);
  }).pipe(Effect.provide(network)),
);

for (const warehouseDisplay of ['quantity', 'hidden']) {
  it.live(`saves ${warehouseDisplay} without changing the listing`, () =>
    Effect.gen(function* saveWarehouses() {
      yield* mount();
      yield* acted(() => document.querySelector<HTMLInputElement>(`input[value="${warehouseDisplay}"]`)?.click());
      yield* settle;
      expect(commands).toHaveLength(0);
      yield* clickSave();
      yield* networkIdle;
      yield* waitUntil(saved);
      expect(commands).toMatchObject([
        { command: { mainSourceProductsOnly: true, warehouseDisplay }, expectedRevision: 17 },
      ]);
    }).pipe(Effect.provide(network)),
  );
}

it.live('reports an approval proposal without claiming the preference was saved', () =>
  Effect.gen(function* proposedSave() {
    answer = Effect.succeed(proposal);
    yield* mount();
    yield* toggle();
    yield* clickSave();
    yield* networkIdle;
    yield* waitUntil(() => text().includes(copy('eshops.listing.proposed')));
    expect(saved()).toBe(false);
    expect(input().checked).toBe(false);
    expect(commands).toHaveLength(1);
  }).pipe(Effect.provide(network)),
);

it.live('offers no Save action without catalog management permission', () =>
  Effect.gen(function* readOnlySetting() {
    yield* mount(false);
    expect(input().checked).toBe(true);
    expect(input().readOnly).toBe(true);
    expect(tariff('DPD-codMinor')?.readOnly).toBe(true);
    expect(tariff('comgate-PPL')?.disabled).toBe(true);
    expect(text()).toContain(copy('eshops.warehouses.label'));
    expect(text()).toContain(copy('eshops.warehouses.availability'));
    expect(document.querySelector('input[type="radio"]')).toBeNull();
    expect(buttons(copy('eshops.listing.save'))).toEqual([]);
    yield* toggle();
    yield* networkIdle;
    expect(input().checked).toBe(true);
    expect(commands).toEqual([]);
  }).pipe(Effect.provide(network)),
);

it.live('keeps a conflicting draft and lets the person reload the saved version', () =>
  Effect.gen(function* conflictingSave() {
    answer = Effect.fail(
      Schema.decodeUnknownSync(ManageCatalogActionConflictProblemSchema)({
        _tag: 'ManageCatalogActionConflictProblem',
        code: 'merchandise_revision_conflict',
        detail: 'The catalog changed',
        status: 409,
        title: 'Conflict',
        type: 'https://ontos.dev/problems/conflict',
      }),
    );
    yield* mount();
    yield* toggle();
    yield* clickSave();
    yield* networkIdle;
    yield* waitUntil(() => text().includes(copy('failures.conflict')));
    expect(input().checked).toBe(false);
    yield* acted(() => {
      Option.getOrThrow(Option.fromUndefinedOr(buttons(copy('eshops.listing.reload'))[0])).click();
    });
    yield* settle;
    expect(input().checked).toBe(true);
    expect(text()).not.toContain(copy('failures.conflict'));
    expect(commands).toHaveLength(1);
  }).pipe(Effect.provide(network)),
);

it.live('saves exact AKROS tariffs without changing listing or warehouse preferences', () =>
  Effect.gen(function* saveParcels() {
    yield* mount();
    expect(tariff('PPL-maxLengthCm')?.value).toBe('120');
    expect(tariff('DPD-maxWeightGrams')?.value).toBe('');
    yield* editTariff('PPL-maxLengthCm', '130');
    yield* editTariff('PPL-grossPriceMinor', '130,29');
    yield* editTariff('DPD-maxWeightGrams', '2.001');
    yield* editTariff('DPD-codMinor', '0');
    yield* editTariff('DPD-freeFromMinor', '2500');
    expect(commands).toEqual([]);
    yield* clickSave();
    yield* networkIdle;
    yield* waitUntil(saved);
    expect(commands).toEqual([
      {
        command: {
          _tag: 'ConfigureStorefrontCatalog',
          mainSourceProductsOnly: true,
          parcelTariffs: {
            DPD: {
              codMinor: 0,
              freeFromMinor: 250_000,
              grossPriceMinor: 15_000,
              maxLengthCm: 170,
              maxWeightGrams: 2001,
            },
            PPL: { codMinor: 4000, freeFromMinor: 300_000, grossPriceMinor: 13_029, maxLengthCm: 130 },
          },
          storefrontAppId: 'akros-storefront',
          warehouseDisplay: 'availability',
        },
        expectedRevision: 17,
      },
    ]);
    expect(save().disabled).toBe(true);
  }).pipe(Effect.provide(network)),
);

it.live('saves a Comgate change only for the selected AKROS service and never enables Toptrans', () =>
  Effect.gen(function* cardSetting() {
    yield* mount();
    expect(tariff('comgate-PPL')?.checked).toBe(true);
    expect(tariff('comgate-DPD')?.checked).toBe(true);
    expect(tariff('comgate-OSOBNI_ODBER')?.checked).toBe(true);
    expect(tariff('comgate-TOPTRANS')).toBeNull();
    yield* acted(() => tariff('comgate-PPL')?.click());
    yield* settle;
    expect(commands).toEqual([]);
    yield* clickSave();
    yield* networkIdle;
    yield* waitUntil(saved);
    expect(commands).toEqual([
      {
        command: {
          _tag: 'ConfigureStorefrontCatalog',
          mainSourceProductsOnly: true,
          onlinePaymentByShipping: { DPD: true, OSOBNI_ODBER: true, PPL: false },
          storefrontAppId: 'akros-storefront',
          warehouseDisplay: 'availability',
        },
        expectedRevision: 17,
      },
    ]);
  }).pipe(Effect.provide(network)),
);

it.live('blocks invalid tariffs even when another setting changed', () =>
  Effect.gen(function* invalidParcels() {
    yield* mount();
    yield* toggle();
    for (const [name, invalid, valid] of [
      ['PPL-maxLengthCm', '0', '120'],
      ['PPL-maxLengthCm', '1000000001', '120'],
      ['DPD-maxWeightGrams', '0.0001', ''],
      ['PPL-codMinor', '-1', '40'],
      ['DPD-freeFromMinor', '', '3000'],
      ['DPD-grossPriceMinor', '1,009', '150'],
    ] as const) {
      yield* editTariff(name, invalid);
      expect(save().disabled).toBe(true);
      yield* editTariff(name, valid);
      expect(save().disabled).toBe(false);
    }
    expect(commands).toEqual([]);
  }).pipe(Effect.provide(network)),
);
