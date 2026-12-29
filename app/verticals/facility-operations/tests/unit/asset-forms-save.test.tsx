// @rstest-environment happy-dom
// Asset forms map typed values, money and suggested defaults into owner commands.
import { saveLabelsFor } from '@app/admin-ui';
import { acted, buttons, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import { RecordsApi, RecordsResponseSchema } from '@app/property-portfolio/contracts/records';
import {
  browserNetwork,
  networkIdle,
  pinTestDocument,
  serveApi,
  shellGatewayIssuer,
} from '@app/shared-contracts/testing/http-double';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { Effect, Layer, Option, Predicate, Schema } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'effect-rstest';
import { createElement } from 'react';
import { applyCommandActionSchemaErrorLive } from '../../api/apply-command-action-problems.ts';
import { ApplyCommandResultSchema } from '../../shared/actions/apply-command.ts';
import { OpsCommandSchema } from '../../shared/agendas.ts';
import type { OpsCommand } from '../../shared/agendas.ts';
import { ApplyCommandActionApi } from '../../shared/apis/apply-command-action.ts';
import { runCommand } from '../../src/ui/use-agenda.ts';
import { mountInRoute } from '../support/module-ui.ts';
import { AssetSchema, AssetsStateSchema, DepreciationPlanSchema } from '../../shared/domain/assets.ts';
import type { AssetsState } from '../../shared/domain/assets.ts';
import {
  ArchiveForm,
  AssetCardCreateForm,
  DisposeForm,
  EntryForm,
  EventForm,
  FollowUpForm,
  InventoryCreateForm,
  PlanForm,
  ServiceForm,
  TemplateForm,
  ValueChangeForm,
} from '../../src/routes/[lang]/provoz/majetek/asset-forms.tsx';
import type { AssetSubmit } from '../../src/routes/[lang]/provoz/majetek/form-kit.tsx';

const labels = saveLabelsFor('cs');
const OwnerActionApi = ApplyCommandActionApi.prefix('/facility-operations-api');
const PropertyRecordsApi = RecordsApi.prefix('/property-portfolio-api');
const propertyRecords = Schema.decodeUnknownSync(RecordsResponseSchema)({
  assets: [],
  properties: [],
  revision: 0,
  units: [],
});
const created = Schema.decodeUnknownSync(ApplyCommandResultSchema)({ entityIds: ['created-1'], revision: 2 });
let received: OpsCommand[] = [];
const network = browserNetwork(
  shellGatewayIssuer({
    'facility-operations': '/facility-operations-api',
    'property-portfolio': '/property-portfolio-api',
  }).application,
  serveApi(
    OwnerActionApi,
    HttpApiBuilder.group(OwnerActionApi, 'applyCommandAction', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.gen(function* recordCommand() {
          received.push(yield* Schema.decodeUnknownEffect(OpsCommandSchema)(payload.command).pipe(Effect.orDie));
          return created;
        }),
      ),
    ).pipe(Layer.provide(applyCommandActionSchemaErrorLive)),
  ),
  serveApi(
    PropertyRecordsApi,
    HttpApiBuilder.group(PropertyRecordsApi, 'records', (group) =>
      group.handle('execute', () => Effect.succeed(propertyRecords)),
    ),
  ),
);

const recordingRunner = () => {
  const sent: OpsCommand[] = [];
  received = sent;
  return { run: (command: OpsCommand) => runCommand(command, 0), sent };
};
type RecordingRunner = ReturnType<typeof recordingRunner>;

const mountPanel = (element: ReturnType<typeof createElement>) =>
  mountInRoute(element, {
    path: 'provoz/majetek',
    url: '/cs/provoz/majetek',
  });
const saveButton = (): HTMLButtonElement => Option.getOrThrow(Option.fromUndefinedOr(buttons(labels.save)[0]));
const typeInto = (selector: string, value: string) =>
  acted(() => {
    const field = Option.getOrThrow(
      Option.fromNullOr(document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)),
    );
    Reflect.set(Object.getPrototypeOf(field), 'value', value, field);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
const saveSent = (runner: RecordingRunner, count: number) =>
  acted(() => saveButton().click()).pipe(
    Effect.andThen(waitUntil(() => runner.sent.length >= count)),
    Effect.andThen(waitUntil(() => saveButton().textContent.trim() === labels.save)),
    Effect.andThen(networkIdle),
  );

const tenantId = '70000000-0000-4000-8000-000000000020';
const actor = { principalId: '72000000-0000-4000-8000-000000000021', tenantId };
const at = '2026-10-20T08:00:00Z';
const asset = Schema.decodeUnknownSync(AssetSchema)({
  acquisitionValueMinor: 12_000_000,
  category: 'Klimatizace',
  createdAt: at,
  createdBy: actor,
  id: 'asset-1',
  inventoryNumber: 'MJ-2024-017',
  kind: 'equipment',
  name: 'Venkovní jednotka',
  updatedAt: at,
  updatedBy: actor,
});
const plan = Schema.decodeUnknownSync(DepreciationPlanSchema)({
  baseMinor: 12_000_000,
  createdAt: at,
  createdBy: actor,
  entries: [],
  history: [],
  id: 'plan-1',
  interval: 'yearly',
  method: 'Rovnoměrný',
  startDate: '2024-03-01',
  status: 'confirmed',
  type: 'accounting',
  years: 5,
});
const state: AssetsState = Schema.decodeUnknownSync(AssetsStateSchema)({
  assets: [Schema.encodeSync(AssetSchema)(asset)],
});

const saved: string[] = [];
const submitThrough = (runner: RecordingRunner): AssetSubmit => ({
  onSaved: () => {
    saved.push('saved');
  },
  run: runner.run,
});

beforeEach(() => {
  saved.length = 0;
});

afterEach(() => {
  unmountAll();
});

/** One form, typed and saved: the command it sent and the panel's feedback. */
const typedAndSaved = (
  form: ReturnType<typeof createElement>,
  typing: readonly (readonly [string, string])[],
  runner: RecordingRunner,
) =>
  Effect.gen(function* scenario() {
    yield* mountPanel(form);
    for (const [selector, value] of typing) {
      yield* typeInto(selector, value);
    }
    yield* saveSent(runner, 1);
    expect(runner.sent).toHaveLength(1);
    expect(saved).toEqual(['saved']);
    return runner.sent[0];
  });

describe('assets forms save once on Uložit', () => {
  it.live('a new asset card', () =>
    Effect.gen(function* scenario() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      const runner = recordingRunner();
      const sent = yield* typedAndSaved(
        createElement(AssetCardCreateForm, { onSubmit: submitThrough(runner), state }),
        [
          ['#asset-inventory-number', 'MJ-2026-001'],
          ['#asset-name', 'Kotel'],
          ['#asset-category', 'Vytápění'],
        ],
        runner,
      );
      expect(Predicate.isTagged(sent, 'AssetCreate')).toBe(true);
      expect(sent).toMatchObject({ inventoryNumber: 'MJ-2026-001', name: 'Kotel' });
    }),
  );

  it.live('a value change, an event, a disposal and a service visit', () =>
    Effect.gen(function* scenario() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      const values = recordingRunner();
      const assetValueChange = yield* typedAndSaved(
        createElement(ValueChangeForm, { asset, onSubmit: submitThrough(values) }),
        [
          ['#value-new', '90 000'],
          ['#value-reason', 'Znalecký posudek'],
        ],
        values,
      );
      expect(Predicate.isTagged(assetValueChange, 'AssetValueChange')).toBe(true);
      expect(assetValueChange).toMatchObject({ newValueMinor: 9_000_000, reason: 'Znalecký posudek' });
      unmountAll();
      saved.length = 0;
      const events = recordingRunner();
      const assetEventRecord = yield* typedAndSaved(
        createElement(EventForm, { asset, onSubmit: submitThrough(events) }),
        [['#event-note', 'Výměna kompresoru']],
        events,
      );
      expect(Predicate.isTagged(assetEventRecord, 'AssetEventRecord')).toBe(true);
      expect(assetEventRecord).toMatchObject({ note: 'Výměna kompresoru' });
      unmountAll();
      saved.length = 0;
      const disposals = recordingRunner();
      const assetDispose = yield* typedAndSaved(
        createElement(DisposeForm, { asset, onSubmit: submitThrough(disposals) }),
        [['#dispose-reason', 'Neopravitelná závada']],
        disposals,
      );
      expect(Predicate.isTagged(assetDispose, 'AssetDispose')).toBe(true);
      expect(assetDispose).toMatchObject({ kind: 'retirement', reason: 'Neopravitelná závada' });
      unmountAll();
      saved.length = 0;
      const services = recordingRunner();
      const assetServiceRecord = yield* typedAndSaved(
        createElement(ServiceForm, { asset, onSubmit: submitThrough(services) }),
        [['#service-title', 'Roční revize']],
        services,
      );
      expect(Predicate.isTagged(assetServiceRecord, 'AssetServiceRecord')).toBe(true);
      expect(assetServiceRecord).toMatchObject({ kind: 'revision', title: 'Roční revize' });
    }),
  );

  it.live('a depreciation plan, a plan entry and a template', () =>
    Effect.gen(function* scenario() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      const plans = recordingRunner();
      const assetDepreciationPlanCreate = yield* typedAndSaved(
        createElement(PlanForm, { asset, onSubmit: submitThrough(plans), state, type: 'accounting' }),
        [['#plan-years', '5']],
        plans,
      );
      expect(Predicate.isTagged(assetDepreciationPlanCreate, 'AssetDepreciationPlanCreate')).toBe(true);
      expect(assetDepreciationPlanCreate).toMatchObject({ baseMinor: 12_000_000, years: 5 });
      unmountAll();
      saved.length = 0;
      const entries = recordingRunner();
      const assetDepreciationEntryRecord = yield* typedAndSaved(
        createElement(EntryForm, { asset, onSubmit: submitThrough(entries), plan }),
        [['#entry-amount', '24 000']],
        entries,
      );
      expect(Predicate.isTagged(assetDepreciationEntryRecord, 'AssetDepreciationEntryRecord')).toBe(true);
      expect(assetDepreciationEntryRecord).toMatchObject({ amountMinor: 2_400_000, planId: plan.id });
      unmountAll();
      saved.length = 0;
      const templates = recordingRunner();
      const assetDepreciationTemplateCreate = yield* typedAndSaved(
        createElement(TemplateForm, { onSubmit: submitThrough(templates) }),
        [
          ['#template-name', 'Klimatizace 5 let'],
          ['#template-years', '5'],
        ],
        templates,
      );
      expect(Predicate.isTagged(assetDepreciationTemplateCreate, 'AssetDepreciationTemplateCreate')).toBe(true);
      expect(assetDepreciationTemplateCreate).toMatchObject({ name: 'Klimatizace 5 let', years: 5 });
    }),
  );

  it.live('an inventory count and its follow-up', () =>
    Effect.gen(function* scenario() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      const inventories = recordingRunner();
      const assetInventoryCreate = yield* typedAndSaved(
        createElement(InventoryCreateForm, { onSubmit: submitThrough(inventories), state }),
        [['#inventory-title', 'Inventura 2026']],
        inventories,
      );
      expect(Predicate.isTagged(assetInventoryCreate, 'AssetInventoryCreate')).toBe(true);
      expect(assetInventoryCreate).toMatchObject({ assetIds: [asset.id], title: 'Inventura 2026' });
      unmountAll();
      saved.length = 0;
      // The follow-up opens with a suggested title and date: Uložit sends it as it is.
      const followUps = recordingRunner();
      yield* mountPanel(
        createElement(FollowUpForm, {
          assetId: asset.id,
          assetName: asset.name,
          inventoryId: 'inventory-1',
          onSubmit: submitThrough(followUps),
        }),
      );
      expect(saveButton().disabled).toBe(false);
      yield* saveSent(followUps, 1);
      expect(followUps.sent).toEqual([
        expect.objectContaining({ _tag: 'AssetInventoryFollowUp', assetId: asset.id, inventoryId: 'inventory-1' }),
      ]);
    }),
  );

  it.live('an archive reason that opens filled in', () =>
    Effect.gen(function* scenario() {
      yield* Layer.build(network);
      yield* pinTestDocument;
      const runner = recordingRunner();
      yield* mountPanel(createElement(ArchiveForm, { asset, onSubmit: submitThrough(runner) }));
      yield* saveSent(runner, 1);
      expect(runner.sent).toEqual([expect.objectContaining({ _tag: 'AssetArchive', assetId: asset.id })]);
      expect(saved).toEqual(['saved']);
    }),
  );
});
