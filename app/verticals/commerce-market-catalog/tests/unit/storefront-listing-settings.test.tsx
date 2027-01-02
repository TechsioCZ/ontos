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
import { AkrosParcelSettingsSchema, quoteAkrosShipping } from '@app/merchandise-storefront-contracts/akros-shipping';
import type { AkrosShipment } from '@app/merchandise-storefront-contracts/akros-shipping';
import { StorefrontCatalogSettingsSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { StorefrontCatalogSettings } from '@app/merchandise-storefront-contracts/merchandise-model';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { HttpApiBuilder, HttpApiMiddleware } from '@modern-js/bff-effect/effect-edge';
import { Toaster, toaster } from '@techsio/ui-kit/molecules/toast';
import { Effect, Layer, Option, Predicate, Schema } from 'effect';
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
const mount = (
  canManageCatalog = true,
  appId = 'akros-storefront',
  storefrontCatalogSettings: StorefrontCatalogSettings = {},
) =>
  Effect.gen(function* mountStorefrontSetting() {
    yield* pinTestDocument;
    yield* mountInRoute(
      <>
        <StorefrontListingSetting
          appId={appId}
          refresh={Effect.void}
          settings={{ canManageCatalog, revision: 17, storefrontCatalogSettings }}
        />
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
const scope = (carrier: 'PPL' | 'DPD', value: 'shipment' | 'parcel') =>
  document.querySelector<HTMLInputElement>(`input[name="${carrier}-weightLimitScope"][value="${value}"]`);
const saveTariffs = Effect.gen(function* saveTariffs() {
  const count = commands.length;
  yield* clickSave();
  yield* networkIdle;
  yield* waitUntil(() => commands.length > count && saved());
  const command = commands.at(-1)?.command;
  return yield* Schema.decodeUnknownEffect(AkrosParcelSettingsSchema)(
    Predicate.isTagged(command, 'ConfigureStorefrontCatalog') ? command.parcelTariffs : undefined,
  );
});
const shipment = (unitWeightGrams: number) => ({
  discountedGoodsGrossMinor: 1000,
  lines: [{ lengthCm: 100, quantity: 1, unitWeightGrams }],
});

beforeEach(() => {
  commands.length = 0;
  answer = Effect.succeed(committed);
  toaster.remove();
});

afterEach(() => {
  unmountAll();
  toaster.remove();
});

it.live('saves only the selected shop’s order emails, including an explicit empty choice', () =>
  Effect.gen(function* saveOrderEmails() {
    yield* Layer.build(network);
    const catalog = yield* Schema.decodeUnknownEffect(StorefrontCatalogSettingsSchema)({
      'n1-storefront': { mainSourceProductsOnly: false, orderEmails: ['CONFIRMED'] },
    });
    yield* mount(true, 'akros-storefront', catalog);
    const created = Option.getOrThrow(Option.fromNullOr(tariff('order-email-akros-storefront-ORDER_CREATED')));
    expect(created.checked).toBe(true);
    expect(tariff('order-email-akros-storefront-CONFIRMED')?.checked).toBe(false);
    expect(tariff('order-email-akros-storefront-SHIPPED')).toBeNull();
    yield* acted(() => created.click());
    yield* clickSave();
    yield* networkIdle;
    yield* waitUntil(saved);
    expect(commands[0]?.command).toMatchObject({ orderEmails: [], storefrontAppId: 'akros-storefront' });
    unmountAll();
    yield* mount(false, 'n1-storefront', catalog);
    expect(tariff('order-email-n1-storefront-CONFIRMED')?.checked).toBe(true);
    expect(tariff('order-email-n1-storefront-ORDER_CREATED')?.checked).toBe(false);
    expect(tariff('order-email-n1-storefront-CONFIRMED')?.disabled).toBe(true);
  }),
);

it.live('lists only main products by default on AKROS and SroubShop and on no other e-shop', () =>
  Effect.gen(function* defaults() {
    yield* Layer.build(network);
    for (const [appId, checked] of [
      ['akros-storefront', true],
      ['sroubshop-storefront', true],
      ['n1-storefront', false],
    ] as const) {
      yield* mount(true, appId);
      expect(input().checked).toBe(checked);
      expect(tariff('PPL-maxLengthCm') !== null).toBe(appId === 'akros-storefront');
      expect(scope('PPL', 'shipment')?.checked ?? false).toBe(appId === 'akros-storefront');
      expect(tariff('comgate-PPL') !== null).toBe(appId === 'akros-storefront');
      expect(text().includes(copy('eshops.warehouses.label'))).toBe(appId !== 'n1-storefront');
      unmountAll();
    }
  }),
);

it.live('sends the changed checkbox only after Save', () =>
  Effect.gen(function* explicitSave() {
    yield* Layer.build(network);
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
  }),
);

for (const warehouseDisplay of ['quantity', 'hidden']) {
  it.live(`saves ${warehouseDisplay} without changing the listing`, () =>
    Effect.gen(function* saveWarehouses() {
      yield* Layer.build(network);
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
    }),
  );
}

it.live('reports an approval proposal without claiming the preference was saved', () =>
  Effect.gen(function* proposedSave() {
    yield* Layer.build(network);
    answer = Effect.succeed(proposal);
    yield* mount();
    yield* toggle();
    yield* clickSave();
    yield* networkIdle;
    yield* waitUntil(() => text().includes(copy('eshops.listing.proposed')));
    expect(saved()).toBe(false);
    expect(input().checked).toBe(false);
    expect(commands).toHaveLength(1);
  }),
);

it.live('offers no Save action without catalog management permission', () =>
  Effect.gen(function* readOnlySetting() {
    yield* Layer.build(network);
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
  }),
);

it.live('keeps a conflicting draft and lets the person reload the saved version', () =>
  Effect.gen(function* conflictingSave() {
    yield* Layer.build(network);
    answer = Effect.fail(
      yield* Schema.decodeUnknownEffect(ManageCatalogActionConflictProblemSchema)({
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
  }),
);

it.live('saves exact AKROS tariffs without changing listing or warehouse preferences', () =>
  Effect.gen(function* saveParcels() {
    yield* Layer.build(network);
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
  }),
);

it.live('applies the inclusive weight limit from each saved tariff, including a change from 20 to 21 kg', () =>
  Effect.gen(function* weightBoundary() {
    yield* Layer.build(network);
    yield* mount();
    yield* editTariff('PPL-maxWeightGrams', '20');
    const first = yield* saveTariffs;
    const ppl = { ...first.PPL, method: 'PPL' as const };
    expect(quoteAkrosShipping(ppl, shipment(19_900))?.requiresReview).toBe(false);
    expect(quoteAkrosShipping(ppl, shipment(20_000))?.requiresReview).toBe(false);
    expect(quoteAkrosShipping(ppl, shipment(20_100))).toBeNull();
    yield* editTariff('PPL-maxWeightGrams', '21');
    const second = yield* saveTariffs;
    expect(quoteAkrosShipping({ ...second.PPL, method: 'PPL' }, shipment(20_100))?.requiresReview).toBe(false);
    expect(second.DPD).toEqual(first.DPD);
  }),
);

it.live('saves separate shipment and parcel limits and requires complete packing evidence for a parcel quote', () =>
  Effect.gen(function* weightScope() {
    yield* Layer.build(network);
    yield* mount();
    yield* editTariff('PPL-maxWeightGrams', '20');
    yield* editTariff('DPD-maxWeightGrams', '20');
    yield* acted(() => scope('DPD', 'parcel')?.click());
    expect(scope('PPL', 'shipment')?.checked).toBe(true);
    const tariffs = yield* saveTariffs;
    expect(tariffs.DPD.weightLimitScope).toBe('parcel');
    expect(tariffs.PPL.weightLimitScope).toBeUndefined();
    const quote = (method: 'PPL' | 'DPD', lines: AkrosShipment['lines']) =>
      quoteAkrosShipping({ ...tariffs[method], method }, { discountedGoodsGrossMinor: 1000, lines });
    const item = { lengthCm: 100, quantity: 1, unitWeightGrams: 12_000 };
    const first = { ...item, parcelId: 'packed-a' };
    const second = { ...item, parcelId: 'packed-b' };
    expect(quote('PPL', [first, second])).toBeNull();
    expect(quote('DPD', [first, second])?.requiresReview).toBe(false);
    expect(quote('DPD', [first, first])).toBeNull();
    expect(quote('DPD', [item, item])?.requiresReview).toBe(true);
    expect(quote('DPD', [first, item])?.requiresReview).toBe(true);
    expect(quote('DPD', [first, { lengthCm: 100, parcelId: second.parcelId, quantity: 1 }])?.requiresReview).toBe(true);
    expect(quote('PPL', [{ ...first, lengthCm: 121 }])).toBeNull();
    expect(quote('DPD', [{ ...first, lengthCm: 121 }])?.requiresReview).toBe(false);

    unmountAll();
    const catalog = yield* Schema.decodeUnknownEffect(StorefrontCatalogSettingsSchema)({
      'akros-storefront': { mainSourceProductsOnly: true, parcelTariffs: tariffs },
    });
    yield* mount(true, 'akros-storefront', catalog);
    expect(scope('DPD', 'parcel')?.checked).toBe(true);
    expect(save().disabled).toBe(true);
    yield* acted(() => scope('DPD', 'shipment')?.click());
    expect(save().disabled).toBe(false);
    yield* acted(() => scope('PPL', 'parcel')?.click());
    yield* editTariff('PPL-maxWeightGrams', '');
    const changed = yield* saveTariffs;
    expect(changed.DPD.weightLimitScope).toBe('shipment');
    expect(changed.PPL.weightLimitScope).toBe('parcel');
    expect(changed.PPL.maxWeightGrams).toBeUndefined();
    const split = { discountedGoodsGrossMinor: 1000, lines: [first, second] };
    expect(quoteAkrosShipping({ ...changed.DPD, method: 'DPD' }, split)).toBeNull();
    expect(quoteAkrosShipping({ ...changed.PPL, method: 'PPL' }, split)?.requiresReview).toBe(true);
    expect(
      Schema.is(AkrosParcelSettingsSchema)({ ...changed, PPL: { ...changed.PPL, weightLimitScope: 'line' } }),
    ).toBe(false);
  }),
);

it.live('saves a Comgate change only for the selected AKROS service and never enables Toptrans', () =>
  Effect.gen(function* cardSetting() {
    yield* Layer.build(network);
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
  }),
);

it.live('blocks invalid tariffs even when another setting changed', () =>
  Effect.gen(function* invalidParcels() {
    yield* Layer.build(network);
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
  }),
);
