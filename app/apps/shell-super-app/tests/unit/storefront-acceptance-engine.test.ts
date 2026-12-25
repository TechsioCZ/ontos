import { NodeServices } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { assert, expect, it } from 'effect-rstest';

import { detectCapabilities } from '../support/storefront-acceptance/capabilities.ts';
import { checkoutRepository, memoryRepository } from '../support/storefront-acceptance/repository.ts';
import { preRunOutcome, runScenarios } from '../support/storefront-acceptance/runner.ts';
import type { ScenarioRunner } from '../support/storefront-acceptance/runner.ts';
import { scenarioRegistry } from '../support/storefront-acceptance/scenarios.ts';
import { ScenarioDefinitionSchema, check } from '../support/storefront-acceptance/scenario.ts';
import type { Artifact } from '../support/storefront-acceptance/scenario.ts';
import { D24_OPENAPI, detectUpstream, upstreamBlocks } from '../support/storefront-acceptance/upstream.ts';
import { withheldRows } from '../support/storefront-acceptance/withheld.ts';

const foundation = 'packages/storefront-foundation/src';
const application = 'apps/storefront-reference';
const registry = 'verticals/storefront-registry/src';
const artifact: Artifact = { file: 'exchanges/x-001.json', kind: 'HTTP_EXCHANGE', sha256: 'a'.repeat(64) };

interface PublishedPath {
  readonly get: { readonly parameters: readonly { readonly name: string }[] };
}
const plain: PublishedPath = { get: { parameters: [{ name: 'language' }] } };
const openApi = (paths: Readonly<Record<string, PublishedPath>>) => JSON.stringify({ paths });

const definition = (id: string) => {
  const row = scenarioRegistry.find((entry) => entry.id === id);
  assert(row !== undefined, `No scenario ${id}`);
  return row;
};

const guardPlugin = `import { storefrontGuardPlugin } from './storefront-server.ts';
export default defineServerConfig({ plugins: [storefrontGuardPlugin()] });`;
const guardServer = `export const storefrontGuardPlugin = () => ({ setup(api) { api.modifyServerConfig(() => { middlewares.push({ handler: serveStorefrontRequest }); }); } });`;
const hostIndex = 'export { HostAdmission, normalizeHost, resolveIngress } from "./host-admission.ts";';
const claimAction = 'export const claimStorefrontHostAction = defineAction({ name: "claim" });';

const present = (files: Readonly<Record<string, string>>) =>
  detectCapabilities(memoryRepository(files)).pipe(Effect.map(({ present: found }) => [...found].toSorted()));

it.effect(
  'a tree with only ports and a guard that is not wired detects the early lanes and none of the later ones',
  () =>
    Effect.gen(function* ports() {
      expect(
        yield* present({
          [`${application}/server/modern.server.ts`]: 'export default {};',
          [`${application}/src/bff/storefront-guard.ts`]: 'export const guardStorefrontRequest = 1;',
          [`${application}/src/routes/layout.tsx`]: '',
          [`${application}/src/routes/page.tsx`]: '',
          [`${foundation}/address/address-store.ts`]: 'export class AddressStore {}',
          [`${foundation}/d24/d24-reader.ts`]: 'export class D24Reader {}',
          [`${foundation}/host/host-admission.ts`]: 'export class HostAdmission {}',
          [`${foundation}/routing/index.ts`]: 'export { resolveRouteTarget } from "./resolve-route-target.ts";',
          [`${foundation}/routing/resolve-route-target.ts`]: 'export {}',
        }),
      ).toEqual(['a2.route-targets', 'c1.confidential-path']);
    }),
);

it.effect('a lane that lands flips exactly its own feature, found by wiring and exports and not by a file name', () =>
  Effect.gen(function* landed() {
    expect(
      yield* present({
        [`${application}/server/modern.server.ts`]: guardPlugin,
        [`${application}/server/storefront-server.ts`]: guardServer,
        [`${application}/src/routes/product/page.tsx`]: '',
        [`${foundation}/address/postgres-store.test.ts`]: 'Layer.effect(Nothing)',
        [`${foundation}/host/index.ts`]: hostIndex,
        [`${registry}/actions/claim-storefront-host.action.ts`]: claimAction,
        [`${registry}/api/storefront-addresses.read.ts`]:
          "export const storefrontAddressesRead = defineRead({name:'read_storefront_addresses'});",
      }),
    ).toEqual(['a1.host-admission', 'b1.address-store', 'c1.guard-wired', 'c2.rendered-pages']);
  }),
);

it.effect('a comment that names the wiring never satisfies a detector', () =>
  Effect.gen(function* commented() {
    expect(
      yield* present({
        [`${application}/server/modern.server.ts`]: `// plugins: [storefrontGuardPlugin()]\n/* import { storefrontGuardPlugin } from 'x'; */`,
        [`${application}/server/storefront-server.ts`]: '// middlewares.push(serveStorefrontRequest)',
        [`${foundation}/address/live.ts`]: '// Layer.effect(AddressStore, make)',
        [`${foundation}/host/index.ts`]: '// export { HostAdmission, normalizeHost, resolveIngress }',
        [`${registry}/actions/claim-storefront-host.action.ts`]:
          '// export const claimStorefrontHostAction = defineAction(',
      }),
    ).toEqual([]);
  }),
);

it.effect(
  'a guard that is imported but not listed in the plugins, or listed without the pre-middleware, is not wired',
  () =>
    Effect.gen(function* unwired() {
      expect(
        yield* present({
          [`${application}/server/modern.server.ts`]: `import { storefrontGuardPlugin } from './storefront-server.ts';\nexport default defineServerConfig({ plugins: [] });`,
          [`${application}/server/storefront-server.ts`]: guardServer,
        }),
      ).toEqual([]);
      expect(
        yield* present({
          [`${application}/server/modern.server.ts`]: guardPlugin,
          [`${application}/server/storefront-server.ts`]: 'export const storefrontGuardPlugin = () => ({});',
        }),
      ).toEqual([]);
    }),
);

it.effect(
  'the host admission is the merged module and the Registry action, and a host binding needs a non-test Layer',
  () =>
    Effect.gen(function* admission() {
      expect(yield* present({ [`${foundation}/host/host-admission.ts`]: 'export class HostAdmission {}' })).toEqual([]);
      expect(yield* present({ [`${foundation}/host/index.ts`]: hostIndex })).toEqual([]);
      expect(
        yield* present({
          [`${foundation}/host/registry-admission.ts`]: 'export const live = Layer.effect(HostAdmission, make);',
          [`${foundation}/testing/host.ts`]: 'Layer.succeed(HostAdmission, double)',
        }),
      ).toEqual(['a1.host-binding-wired']);
      expect(yield* present({ [`${foundation}/testing/host.ts`]: 'Layer.succeed(HostAdmission, double)' })).toEqual([]);
    }),
);

it.effect('test sources and testing doubles never count as a feature', () =>
  Effect.gen(function* doubles() {
    expect(
      yield* present({
        [`${foundation}/address/testing-double.test.ts`]: 'Layer.effect(AddressStore, make)',
        [`${foundation}/testing/address.ts`]: 'Layer.effect(AddressStore, make)',
      }),
    ).toEqual([]);
  }),
);

const composition = `${application}/src/entry.storefront-backend.ts`;
const gateModule = `${foundation}/d24/disclosure-gate.ts`;
const gateImport =
  "import { D24DisclosureGate, D24HostAdmission } from '@app/storefront-foundation/d24'; import { registryPageLayer } from '@app/storefront-foundation/resolution';";
const wiredSources = {
  [composition]: `${gateImport}\nexport const ports = Layer.mergeAll(D24HostAdmission, D24DisclosureGate, registryPageLayer);`,
  [gateModule]: 'export const D24DisclosureGate = Layer.effect(DisclosureGate, make);',
};

it.effect('a library adapter is not a wired deployment: the composition root decides', () =>
  Effect.gen(function* composed() {
    expect(yield* present(wiredSources)).toEqual(['c1.resolution-wired']);
    expect(
      yield* present({
        ...wiredSources,
        [composition]: 'export const ports = unwiredResolutionPorts;',
      }),
    ).toEqual([]);
    // Without the production disclosure gate, or with one the application declares for itself, nothing is wired.
    expect(
      yield* present({
        ...wiredSources,
        [composition]: 'export const ports = Layer.mergeAll(D24HostAdmission, allowEverything, registryPageLayer);',
      }),
    ).toEqual([]);
    expect(
      yield* present({
        ...wiredSources,
        [composition]: `const D24DisclosureGate = allowEverything;\nexport const ports = Layer.mergeAll(D24HostAdmission, D24DisclosureGate, registryPageLayer);`,
      }),
    ).toEqual([]);
  }),
);

it.effect('localized reads and Search count where the running services mount them', () =>
  Effect.gen(function* mounted() {
    const ingress = 'verticals/commerce-storefront-api/api/ingress';
    const resources = {
      [`${ingress}/contents-ingress.ts`]: "publicRead({ routeKey: 'contents.read' }, readArticle)",
      [`${ingress}/products-ingress.ts`]: "publicRead({ routeKey: 'products.detail' }, readProductDetail)",
    };
    expect(yield* present(resources)).toEqual([]);
    expect(
      yield* present({
        ...resources,
        [`${ingress}/contents-ingress.ts`]:
          "publicRead({ routeKey: 'contents.read' }, readArticle); publicRead({ routeKey: 'contents.list' }, readHomepage)",
      }),
    ).toEqual(['d1.public-lookup']);
    expect(
      yield* present({
        'verticals/commerce-search/src/query/links.ts': 'Effect.serviceOption(StorefrontAddressesLookupService)',
      }),
    ).toEqual([]);
    expect(
      yield* present({
        'verticals/commerce-search/api/index.ts': 'Layer.provide(StorefrontAddressesLookupService.layer)',
      }),
    ).toEqual(['d3.search-handoff']);
  }),
);

it.effect('a catch-all page route renders pages, and the redirect and price modules count as they landed', () =>
  Effect.gen(function* landedModules() {
    expect(yield* present({ [`${application}/src/routes/address.tsx`]: '' })).toEqual(['c2.rendered-pages']);
    expect(
      yield* present({
        [`${registry}/actions/change-storefront-address.action.ts`]:
          'export const changeStorefrontAddressAction = defineAction({});',
      }),
    ).toEqual(['b2.address-changes']);
    expect(yield* present({ [`${application}/src/storefront/price-view.tsx`]: '' })).toEqual(['c5.display-price']);
  }),
);

it.effect('the current checkout wires the guard and has the merged host admission, by its own files', () =>
  Effect.gen(function* current() {
    const { present: found } = yield* checkoutRepository.pipe(Effect.flatMap(detectCapabilities));
    expect(found.has('c1.guard-wired')).toBe(true);
    expect(found.has('c1.confidential-path')).toBe(true);
    expect(found.has('a1.host-admission')).toBe(true);
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect('the current checkout wires Registry resolution without an application consumer server', () =>
  Effect.gen(function* currentGaps() {
    const { present: found } = yield* checkoutRepository.pipe(Effect.flatMap(detectCapabilities));
    expect(found.has('d1.public-lookup')).toBe(true);
    expect(found.has('d1.registry-reader')).toBe(true);
    for (const capability of [
      'b2.address-changes',
      'c1.resolution-wired',
      'c2.rendered-pages',
      'c5.display-price',
      'b1.address-store',
      'd3.search-handoff',
    ] as const) {
      expect(found.has(capability), capability).toBe(true);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

const deployedWith = (paths: Readonly<Record<string, PublishedPath>>) => openApi(paths);
const versioned = (paths: Readonly<Record<string, PublishedPath>>) =>
  memoryRepository({ [D24_OPENAPI]: openApi(paths) });

it.effect('an unpublished D24 operation blocks, and the evidence says the deployed document was read in this run', () =>
  Effect.gen(function* blocked() {
    const paths = { '/storefront/v1/contents': plain, '/storefront/v1/products': plain };
    const { findings } = yield* detectUpstream(versioned(paths), deployedWith(paths));
    expect(findings.get('category-public-read')).toMatchObject({ blocked: true, evidence: { kind: 'OPENAPI_ABSENT' } });
    expect(findings.get('category-public-read')?.evidence.detail).toContain('deployed');
    expect(findings.get('scoped-content-read')?.blocked).toBe(true);
    expect(findings.get('b2b-browse')?.blocked).toBe(true);
    expect(findings.get('availability-evidence')?.blocked).toBe(true);
    expect(findings.get('media-bytes')).toMatchObject({ blocked: false, evidence: { kind: 'DECLARED' } });
    expect(findings.get('media-bytes')?.evidence.detail).toContain('/core/media/public/');
    expect(findings.get('media-bytes')?.evidence.detail).toContain('Last confirmed');
  }),
);

it.effect('published routes without a composed observation stay NOT_RUN, including Core images outside D24', () =>
  Effect.gen(function* missingObservations() {
    const repository = yield* checkoutRepository;
    const capabilities = yield* detectCapabilities(repository);
    const { findings } = yield* detectUpstream(repository, yield* repository.read(D24_OPENAPI));
    const withheld = withheldRows(true);
    for (const [id, reason] of [
      ['E1-06.listing-page', '#2373'],
      ['E1-07.media', 'Core Media'],
      ['E1-10.media', 'og:image'],
      ['E1-13', '403'],
      ['E1-15.positive', 'B2B'],
      ['E1-16.availability', 'Inventory'],
      ['DS-1695', '#2367'],
    ] as const) {
      const outcome = preRunOutcome(definition(id), capabilities, findings, false, withheld.get(id));
      expect(outcome, id).toMatchObject({ reason: expect.stringContaining(reason), status: 'NOT_RUN' });
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect(
  'the deployed document decides, not the checkout file: an operation only the deployment publishes lifts the block',
  () =>
    Effect.gen(function* lifted() {
      const deployed = {
        '/storefront/v1/contents': { get: { parameters: [{ name: 'contentScope' }] } },
        '/storefront/v1/product-categories': plain,
      };
      const result = yield* detectUpstream(versioned({ '/storefront/v1/products': plain }), deployedWith(deployed));
      expect(result.findings.get('category-public-read')?.blocked).toBe(false);
      expect(result.findings.get('scoped-content-read')?.blocked).toBe(false);
      expect(result.drift).toEqual(
        expect.arrayContaining([
          '/storefront/v1/product-categories is deployed only',
          '/storefront/v1/products is versioned only',
        ]),
      );
    }),
);

it.effect('a deployed document that is unreadable is an error of the run, never a block', () =>
  Effect.gen(function* unreadable() {
    const notJson = yield* detectUpstream(versioned({}), '<html>not json</html>').pipe(Effect.flip);
    expect(notJson.message).toContain('The deployed OpenAPI document');
    const missingFile = yield* detectUpstream(memoryRepository({}), deployedWith({})).pipe(Effect.flip);
    expect(missingFile.message).toContain(D24_OPENAPI);
  }),
);

it.effect('every declared block states when it was last confirmed', () =>
  Effect.sync(() => {
    for (const block of Object.values(upstreamBlocks)) {
      if (block.detect.kind === 'declared') {
        expect(block.detect.confirmedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
      }
    }
  }),
);

const noUpstream = () => detectUpstream(versioned({}), deployedWith({})).pipe(Effect.map(({ findings }) => findings));

it.effect('a blocked upstream wins over a missing feature and names the operation and its owner issues', () =>
  Effect.gen(function* precedence() {
    const upstream = yield* noUpstream();
    const capabilities = yield* detectCapabilities(memoryRepository({}));
    const outcome = preRunOutcome(definition('E1-06.category'), capabilities, upstream, true);
    expect(outcome).toMatchObject({ ownerIssues: [451, 700, 1422, 2373], status: 'BLOCKED_UPSTREAM' });
    expect(outcome?.status === 'BLOCKED_UPSTREAM' ? outcome.operation : '').toContain('product-categories');
  }),
);

it.effect('a scenario whose feature is missing is NOT_RUN and names the lane that builds it', () =>
  Effect.gen(function* missing() {
    const upstream = yield* noUpstream();
    const capabilities = yield* detectCapabilities(memoryRepository({}));
    const outcome = preRunOutcome(definition('E1-12'), capabilities, upstream, true);
    expect(outcome).toMatchObject({
      missing: expect.arrayContaining(['b2.address-changes', 'b1.address-store']),
      status: 'NOT_RUN',
    });
    expect(outcome?.status === 'NOT_RUN' ? outcome.reason : '').toContain('lanes b2, b1, a1');
  }),
);

const runnable = Schema.decodeUnknownSync(ScenarioDefinitionSchema)({
  evidence: [{ kind: 'EXCHANGE', label: 'a read', method: 'GET', origin: 'EDGE', path: '^/', statuses: [200] }],
  family: 'H',
  fixtures: [],
  id: 'H-99',
  issues: [1577],
  kind: 'HARNESS',
  owners: ['e0'],
  requires: [],
  route: 'GET /',
  title: 'runnable',
  upstream: [],
});

const runWith = (runner: ScenarioRunner<null, string, never> | null) =>
  Effect.gen(function* runOne() {
    const upstream = yield* noUpstream();
    const capabilities = yield* detectCapabilities(memoryRepository({}));
    return yield* runScenarios({
      capabilities,
      context: null,
      registry: [runnable],
      runners: runner === null ? [] : [runner],
      substitutionsOf: () => ['registry-sql'],
      upstream,
    });
  });

const held = check('a read answers', true, '200', '200');

it.effect('a runner whose checks all held is PASS; one with a check that did not hold is FAIL with its artifact', () =>
  Effect.gen(function* verdicts() {
    const pass = yield* runWith({ id: 'H-99', run: () => Effect.succeed({ artifacts: [artifact], checks: [held] }) });
    expect(pass.results[0]?.outcome).toMatchObject({
      artifacts: [artifact],
      status: 'PASS',
      substitutions: ['registry-sql'],
    });
    const fail = yield* runWith({
      id: 'H-99',
      run: () =>
        Effect.succeed({
          artifacts: [artifact],
          checks: [held, check('a hidden Product is refused', false, '404', '200')],
        }),
    });
    expect(fail.results[0]?.outcome).toMatchObject({ status: 'FAIL' });
    expect(fail.results[0]?.outcome.status === 'FAIL' ? fail.results[0].outcome.violations : []).toEqual([
      'a hidden Product is refused: expected 404, observed 200',
    ]);
  }),
);

it.effect('a runner with no artifact cannot pass: the scenario is NOT_RUN and the harness defect is listed', () =>
  Effect.gen(function* noArtifact() {
    const run = yield* runWith({ id: 'H-99', run: () => Effect.succeed({ artifacts: [], checks: [held] }) });
    expect(run.results[0]?.outcome.status).toBe('NOT_RUN');
    expect(run.defects.map(({ id }) => id)).toEqual(['H-99']);
  }),
);

it.effect('a runner that asserted nothing cannot pass: an exchange without a check observed nothing', () =>
  Effect.gen(function* noCheck() {
    const run = yield* runWith({ id: 'H-99', run: () => Effect.succeed({ artifacts: [artifact], checks: [] }) });
    expect(run.results[0]?.outcome.status).toBe('NOT_RUN');
    expect(run.defects[0]?.message).toContain('asserted nothing');
  }),
);

it.effect('a runner that fails to complete is NOT_RUN with a defect, never FAIL or PASS', () =>
  Effect.gen(function* crashed() {
    const run = yield* runWith({ id: 'H-99', run: () => Effect.fail('the world did not boot') });
    expect(run.results[0]?.outcome.status).toBe('NOT_RUN');
    expect(run.defects[0]?.message).toContain('the world did not boot');
  }),
);

it.effect('a scenario without a runner is NOT_RUN and says where its runner goes', () =>
  Effect.gen(function* unrun() {
    const run = yield* runWith(null);
    expect(run.results[0]?.outcome).toMatchObject({ status: 'NOT_RUN' });
    expect(run.defects).toEqual([]);
    expect(run.results[0]?.outcome.status === 'NOT_RUN' ? run.results[0].outcome.reason : '').toContain(
      'runners/H-99.ts',
    );
  }),
);
