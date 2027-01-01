// @rstest-environment happy-dom
// The AKROS search rules over the real generated Action client; the merchandise owner answers in process.
import { acted, buttons, text, unmountAll, waitUntil } from '@app/admin-ui/testing/module-ui';
import {
  ManageCatalogActionApi,
  ManageCatalogActionInvalidProblemSchema,
  ManageCatalogActionSchemaErrorMiddleware,
} from '@app/merchandise/apis/manage-catalog-action';
import type { ManageCatalogPayloadSchema } from '@app/merchandise/apis/manage-catalog-action';
import { ApplyCommandResultSchema } from '@app/merchandise/contracts/apply-command';
import { StorefrontCatalogSettingsSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { SearchRule } from '@app/merchandise-storefront-contracts/search-rules';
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
import { SearchRulesSection } from '../../src/market-admin/search-rules.tsx';
import { moduleText, mountInRoute } from '../support/module-ui.ts';

const committed = Schema.decodeUnknownSync(ApplyCommandResultSchema)({ entityIds: [], revision: 18 });
const commands: (typeof ManageCatalogPayloadSchema.Encoded)[] = [];
const OwnerApi = ManageCatalogActionApi.prefix('/merchandise-api');
const network = browserNetwork(
  shellGatewayIssuer({ merchandise: '/merchandise-api' }).application,
  serveApi(
    OwnerApi,
    HttpApiBuilder.group(OwnerApi, 'manageCatalogAction', (group) =>
      group.handle('execute', ({ payload }) =>
        Effect.sync(() => {
          commands.push(payload);
          return committed;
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
const copy = (path: string) => czech(`commerce-market-catalog.searchRules.${path}`);
const synonyms: SearchRule = { kind: 'EQUIVALENT', terms: ['vrut', 'šroub do dřeva'] };
const typo: SearchRule = { from: 'vrtu', kind: 'ONE_WAY', to: 'vrut' };

const mount = (searchRules: readonly SearchRule[], canManageCatalog = true) =>
  Effect.gen(function* mountRules() {
    yield* pinTestDocument;
    const storefrontCatalogSettings = yield* Schema.decodeUnknownEffect(StorefrontCatalogSettingsSchema)({
      'akros-storefront': { mainSourceProductsOnly: false, searchRules },
    });
    yield* mountInRoute(
      <>
        <SearchRulesSection
          refresh={Effect.void}
          settings={{ canManageCatalog, revision: 17, storefrontCatalogSettings }}
        />
        <Toaster />
      </>,
    );
  });
const click = (label: string, position = 0) =>
  acted(() => Option.getOrThrow(Option.fromUndefinedOr(buttons(label)[position])).click());
const type = (selector: string, value: string) =>
  acted(() => {
    const field = Option.getOrThrow(
      Option.fromNullOr(document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)),
    );
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
const savedRules = (message: string) =>
  Effect.gen(function* readSaved() {
    yield* networkIdle;
    yield* waitUntil(() => text().includes(copy(message)));
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({
      command: {
        _tag: 'ConfigureStorefrontCatalog',
        mainSourceProductsOnly: false,
        storefrontAppId: 'akros-storefront',
      },
      expectedRevision: 17,
    });
    const command = commands[0]?.command;
    return command !== undefined && 'searchRules' in command ? command.searchRules : undefined;
  });

beforeEach(() => {
  commands.length = 0;
  toaster.remove();
});
afterEach(() => {
  unmountAll();
  toaster.remove();
});

it.live('adds synonyms, one term per line, after refusing a single term', () =>
  Effect.gen(function* addSynonyms() {
    yield* Layer.build(network);
    yield* mount([typo]);
    yield* click(copy('add'));
    yield* type('#search-rule-terms', 'vrut\n');
    yield* click(copy('save'));
    yield* waitUntil(() => text().includes(copy('termsError')));
    expect(commands).toEqual([]);
    yield* type('#search-rule-terms', 'vrut\n šroub do dřeva \n');
    yield* click(copy('save'));
    expect(yield* savedRules('saved')).toEqual([typo, synonyms]);
  }),
);

const expectRefusal = (rules: readonly SearchRule[], terms: string, message: string) =>
  Effect.gen(function* refuseSave() {
    yield* Layer.build(network);
    yield* mount(rules);
    yield* click(copy('add'));
    yield* type('#search-rule-terms', terms);
    yield* click(copy('save'));
    yield* waitUntil(() => text().includes(message));
    expect(commands).toEqual([]);
  });

it.live('refuses a term of one letter', () => expectRefusal([], 'matice\na', copy('termsError')));

it.live('refuses a rule the list already holds', () =>
  expectRefusal([synonyms], 'Šroub do dřeva\nVRUT', copy('problems.duplicate')),
);

it.live('refuses a rule over the number of rules', () =>
  expectRefusal(
    Array.from({ length: 200 }, (_, index) => ({ ...typo, from: `preklep${index}` })),
    'matice\nmatka',
    'Pravidel může být nejvýše 200.',
  ),
);

it.live('refuses a rule over the number of combinations', () =>
  expectRefusal(
    Array.from({ length: 62 }, (_, index) => ({ ...typo, from: `preklep${index}`, to: 'slovo0' })),
    Array.from({ length: 8 }, (_, index) => `slovo${index}`).join('\n'),
    'víc než 500 dvojic výrazů',
  ),
);

it.live('changes a typo correction in place', () =>
  Effect.gen(function* editTypo() {
    yield* Layer.build(network);
    yield* mount([typo, synonyms]);
    expect(text()).toContain('vrtu → vrut');
    expect(text()).toContain('vrut = šroub do dřeva');
    yield* click(copy('edit'));
    yield* type('#search-rule-from', 'vrot');
    yield* click(copy('save'));
    expect(yield* savedRules('saved')).toEqual([{ ...typo, from: 'vrot' }, synonyms]);
  }),
);

it.live('removes a rule only after the confirmation', () =>
  Effect.gen(function* removeRule() {
    yield* Layer.build(network);
    yield* mount([typo, synonyms]);
    yield* click(copy('remove'), 1);
    expect(commands).toEqual([]);
    yield* click(copy('removeConfirm'));
    expect(yield* savedRules('removed')).toEqual([typo]);
  }),
);

it.live('only lists the rules without the permission to manage the catalogue', () =>
  Effect.gen(function* readOnly() {
    yield* Layer.build(network);
    yield* mount([typo], false);
    expect(text()).toContain('vrtu → vrut');
    for (const label of ['add', 'edit', 'remove']) {
      expect(buttons(copy(label))).toEqual([]);
    }
  }),
);
