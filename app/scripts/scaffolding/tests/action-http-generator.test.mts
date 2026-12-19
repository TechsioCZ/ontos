import { NodeServices } from '@effect/platform-node';
import { Cause, Effect, Exit, Option, Predicate, Schema, SchemaAST } from 'effect';
import { expect, it } from 'effect-rstest';
import { mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { runScaffoldEffect } from '../cli.mts';
import { snapshotTree, write } from './fixture-files.mts';
import { linkFixtureDependencies, withCreatedFixture } from './fixture-ownership.mts';
import type { JsonValue, OntosVerticalMetadata } from '../shared.mts';

import {
  decodeActionRegistration,
  inspectAction,
  patchRuntimeRoot,
  renderActionHttpClient,
  renderActionHttpContract,
  renderActionHttpProblems,
  renderActionHttpServer,
} from '../action-http/scaffold.mts';
import {
  GOVERNED_HTTP_HANDLER_LAYER_SLOT_END,
  GOVERNED_HTTP_HANDLER_LAYER_SLOT_START,
  GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
  GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START,
  GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_END,
  createOrUpdateOwnedGeneratedMutationEffect,
  generatedSlotContainsExactEntry,
  readGeneratedSlotEntries,
} from '../shared.mts';

const OWNER_SLUG = 'pricing-policy';
const BOUNDARY_COMMAND = 'microvertical-action-boundary';
const REDEMPTION_POOL = 'layerFrom(gatewayAssertionRedemptionPgClient)';
const OWNER_DIRECTORY = `verticals/${OWNER_SLUG}`;
const OWNER_PACKAGE = '@app/pricing-policy';
const OWNER_PACKAGE_PATH = `${OWNER_DIRECTORY}/package.json`;
const PUBLIC_ACTION_PATH = `${OWNER_DIRECTORY}/shared/actions/change-rate.ts`;
const PRIVATE_ACTION_PATH = `${OWNER_DIRECTORY}/src/actions/change-rate.action.ts`;
const CLIENT_EXPORT = './api/client';
const CLIENT_ANCHOR = "export { Effect, runEffectRequest } from '@modern-js/bff-effect/effect-client';";
const VERTICAL_FLAG = '--vertical';
const FIXTURE_ACTION = 'change-rate';
const RUNTIME_ROOT_PATH = 'api/index.ts';
const ACTION_HTTP_COMMAND = 'action-http';
const AUTHORIZATION_FLAG = '--authorization';
const NODE_MODULE_FLAG = '--input-type=module';
const SHARED_CLIENT_PREFIX = '../src/api/';
const OUTSIDE_CLIENT_PATH = 'outside-owner-client.ts';
const SCHEMA_MODULE_FLAG = '--schema-module';
const RESULT_SCHEMA_FLAG = '--result-schema';
const CANONICAL_SCHEMA_MODULE = 'shared/action-contracts.ts';
const NEXT_ACTION = 'revise-rate';
const PARTY_REGISTRY_SLUG = 'party-registry';

const vertical = {
  appId: OWNER_SLUG,
  directory: '/workspace/verticals/pricing-policy',
  manifestContent: '',
  manifestPath: '/workspace/verticals/pricing-policy/vertical.manifest.ts',
  moduleId: 'pricing.policy',
  packageContent: '{}',
  packageJson: {},
  packageName: OWNER_PACKAGE,
  packagePath: '/workspace/verticals/pricing-policy/package.json',
  registrationContent: '',
  registrationPath: '/workspace/verticals/pricing-policy/vertical.registration.ts',
  slug: OWNER_SLUG,
  topologyEntry: {},
} satisfies OntosVerticalMetadata;
const appRoot = path.resolve(import.meta.dirname, '../../..');

it.effect('keeps an existing owner-bound Commerce Order root valid without requiring a registration alias', () =>
  Effect.gen(function* existingUnaliasedOwnerRoot() {
    const source = yield* Effect.promise(() =>
      readFile(path.join(appRoot, 'verticals/commerce-order/api/index.ts'), 'utf-8'),
    );
    const owner = { ...vertical, slug: 'commerce-order' };
    const patched = patchRuntimeRoot(source, owner, 'commitOrderActionApiLive', 'ledger');
    expect(patched).toContain('GovernedMakeReadRuntimeLive(governedActionDeliveryUnit, commerceOrderRegistration)');
    expect(patchRuntimeRoot(patched, owner, 'commitOrderActionApiLive', 'ledger')).toBe(patched);
  }),
);

it.effect('preserves the actual Symmy owner runtimes with public unaliased Core constructors', () =>
  Effect.gen(function* actualSymmyOwnerRoot() {
    const source = yield* Effect.promise(() =>
      readFile(path.join(appRoot, 'verticals/symmy-integration/api/index.ts'), 'utf-8'),
    );
    const owner = { ...vertical, slug: 'symmy-integration' };
    const patched = patchRuntimeRoot(source, owner, 'admitSymmyJobActionApiLive', 'ledger');
    expect(patched).toBe(source);
    expect(patched).toContain('makeReadRuntimeLive(ultramodernDeliveryUnit, symmyIntegrationRegistration)');
    expect(patched).toContain('makeActionRuntimeLive(ultramodernDeliveryUnit, symmyIntegrationRegistration)');
    expect(patchRuntimeRoot(patched, owner, 'admitSymmyJobActionApiLive', 'ledger')).toBe(patched);
    for (const [original, counterfeit] of [
      [
        "  makeReadRuntimeLive,\n} from '@app/core-runtime';",
        "  makeReadRuntimeLive,\n} from './counterfeit-core.ts';",
      ],
      ["from '../vertical.registration.ts';", "from '../foreign/vertical.registration.ts';"],
      ["from '../shared/ultramodern-build.ts';", "from '../foreign/ultramodern-build.ts';"],
      ['makeReadRuntimeLive,', 'ReadRuntimeLive as makeReadRuntimeLive,'],
      [
        'makeActionRuntimeLive(ultramodernDeliveryUnit, symmyIntegrationRegistration)',
        'makeActionRuntimeLive(ultramodernApiMarker, symmyIntegrationRegistration)',
      ],
      [
        'const governedActionRuntimeLive = customerIntakeActionRuntime.pipe(',
        'const governedActionRuntimeLive = Layer.empty; const decoyActionRuntimeLive = customerIntakeActionRuntime.pipe(',
      ],
      ['yield* Layer.build(governedActionRuntimeCoreLive);', 'yield* Layer.build(foreignActionRuntime);'],
      ['Context.get(baseContext, ActionRuntime)', 'Context.get(foreignContext, ActionRuntime)'],
      ['Context.get(context, ActionRuntime)', 'Context.get(foreignContext, ActionRuntime)'],
      ['return yield* Context.get(context, ActionRuntime)', 'return Context.get(context, ActionRuntime)'],
      [
        'governedActionRuntimeCoreLive.pipe(Layer.provide(Layer.succeed(ActionAuthorizationPreflight, preflight)))',
        'foreignActionRuntime.pipe(Layer.provide(Layer.succeed(ActionAuthorizationPreflight, preflight)))',
      ],
      ['? runPrepared(input)', '? foreignActionRuntime.runAction(input)'],
      ['? runPrepared(input)', '? foreignCondition ? foreignActionRuntime.runAction(input) : runPrepared(input)'],
      [': base.runAction(input)', ': foreignActionRuntime.runAction(input)'],
      ['return runtime;', 'return foreignActionRuntime;'],
      [
        'const baseContext = yield* Layer.build(governedActionRuntimeCoreLive);',
        'const governedActionRuntimeCoreLive = foreignActionRuntime; const baseContext = yield* Layer.build(governedActionRuntimeCoreLive);',
      ],
    ] as const) {
      const changed = source.replace(original, counterfeit);
      expect(changed).not.toBe(source);
      expect(() => patchRuntimeRoot(changed, owner, 'admitSymmyJobActionApiLive', 'ledger'), original).toThrow(
        /owner-bound/u,
      );
    }
  }),
);

it.effect('upgrades only recognized mixed Action support and preserves the actual Symmy fresh Read runtime', () =>
  Effect.gen(function* symmyActionSupportUpgrade() {
    const source = yield* Effect.promise(() =>
      readFile(path.join(appRoot, 'verticals/symmy-integration/api/index.ts'), 'utf-8'),
    );
    const owner = { ...vertical, slug: 'symmy-integration' };
    const patched = patchRuntimeRoot(source, owner, 'executeSymmyRetentionActionApiLive', 'ledger');
    const supportImports = readGeneratedSlotEntries(
      patched,
      GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
      '// </generated-governed-http-handler-support-imports>',
    );
    expect(supportImports).toHaveLength(2);
    const redemptionImport =
      supportImports.find((entry) => entry.includes('GovernedGatewayAssertionRedemptionLive')) ?? '';
    expect(redemptionImport).toContain('gatewayAssertionRedemptionPgClient');
    expect(supportImports.filter((entry) => entry.includes('gatewayAssertionRedemptionPgClient'))).toHaveLength(1);
    const actionEntries = readGeneratedSlotEntries(
      patched,
      GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START,
      GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_END,
    );
    expect(actionEntries).toHaveLength(1);
    expect(actionEntries[0]).toContain('GovernedActionPrincipalVerifierLive.pipe(');
    expect(patched).toContain(
      ').pipe(\n  GovernedReadLayer.provide(governedReadRuntimeLive),\n  // <generated-governed-http-handler-support-layers>',
    );
    expect(patched).toContain('GovernedReadLayer.provide(PgClient.layerFrom(gatewayAssertionRedemptionPgClient))');
    expect(patchRuntimeRoot(patched, owner, 'executeSymmyRetentionActionApiLive', 'ledger')).toBe(patched);
    const legacy =
      'GovernedReadLayer.provide(GovernedReadLayer.mergeAll(GovernedActionPrincipalVerifierLive, GovernedGatewayAssertionRedemptionLive)),';
    const mixed = patched.replace(
      GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START,
      `${GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START}\n  ${legacy}`,
    );
    expect(
      readGeneratedSlotEntries(
        mixed,
        GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START,
        GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_END,
      ),
    ).toHaveLength(2);
    const upgraded = patchRuntimeRoot(mixed, owner, 'executeSymmyRetentionActionApiLive', 'ledger');
    expect(
      readGeneratedSlotEntries(
        upgraded,
        GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START,
        GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_END,
      ),
    ).toHaveLength(1);
    expect(patchRuntimeRoot(upgraded, owner, 'executeSymmyRetentionActionApiLive', 'ledger')).toBe(upgraded);
    for (const [index, changed] of [
      patched.replace(
        redemptionImport,
        redemptionImport.replace(
          'gatewayAssertionRedemptionPgClient',
          'counterfeitPgClient as gatewayAssertionRedemptionPgClient',
        ),
      ),
      patched.replace(
        redemptionImport,
        redemptionImport.replace('./auth/gateway-assertion-redemption.ts', './auth/counterfeit-redemption.ts'),
      ),
      patched.replace(redemptionImport, "import * as Redemption from './auth/gateway-assertion-redemption.ts';"),
      patched.replace(
        redemptionImport,
        redemptionImport.replace(
          'GatewayAssertionRedemptionLive as GovernedGatewayAssertionRedemptionLive',
          'GatewayAssertionRedemptionLive as CounterfeitRedemption',
        ),
      ),
      patched.replace(redemptionImport, `${redemptionImport}\n${redemptionImport}`),
      patched.replace(
        GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START,
        `${GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START}\n  GovernedReadLayer.provide(foreignAuthority),`,
      ),
      patched.replace(
        /GovernedActionPrincipalVerifierLive\.pipe\(\s*GovernedReadLayer\.provide\(governedActionRuntimeLive\),?\s*\)/u,
        'GovernedActionPrincipalVerifierLive.pipe(GovernedReadLayer.provide(foreignActionRuntime))',
      ),
    ].entries()) {
      expect(changed, `${index}`).not.toBe(patched);
      expect(() => patchRuntimeRoot(changed, owner, 'executeSymmyRetentionActionApiLive', 'ledger')).toThrow(
        /unsupported Action runtime support/u,
      );
    }
  }),
);

it('accepts callable Effect union domain schemas and rejects malformed schema descriptors', () => {
  const domainErrorSchema = Schema.Union([
    Schema.Struct({ _tag: Schema.Literal('ProductConflict'), code: Schema.Literal('product_conflict') }),
    Schema.Struct({ _tag: Schema.Literal('ProductUnavailable'), code: Schema.Literal('product_unavailable') }),
  ]);
  const descriptor = {
    actionKey: 'commerce.catalog.create-product',
    domainErrorSchema,
    idempotency: 'required',
    owningModuleKey: 'commerce.catalog',
    payloadSchema: Schema.Struct({ rate: Schema.Number }),
  };
  const valid = decodeActionRegistration({ createProductAction: { descriptor } }, 'createProductAction');
  expect(Option.isSome(valid)).toBe(true);
  if (Option.isSome(valid)) {
    expect(valid.value.descriptor.domainErrorSchema.ast).toEqual(domainErrorSchema.ast);
  }

  const invalid = decodeActionRegistration(
    { createProductAction: { descriptor: { ...descriptor, domainErrorSchema: { ast: 'not an AST' } } } },
    'createProductAction',
  );
  expect(Option.isNone(invalid)).toBe(true);
});

it('composes the production Action runtime with Node platform Crypto beside the database configuration', () => {
  const assemblerImport = "import { assembleEffectBffRuntime } from '@modern-js/bff-effect/assembly';";
  const runtimeRoot = [
    "import { DatabaseConfigLive } from '@app/core-runtime';",
    assemblerImport,
    "import { Layer } from '@modern-js/bff-effect/effect-edge';",
    "import { pricingPolicyReadRuntimeLive } from './pricing-policy-production-layers.ts';",
    '',
    'const productionReadRuntimeLive = pricingPolicyReadRuntimeLive.pipe(',
    '  Layer.provide(Layer.mergeAll(DatabaseConfigLive, NodeCrypto.layer)),',
    ');',
    'const handlers = Layer.mergeAll(',
    `  ${GOVERNED_HTTP_HANDLER_LAYER_SLOT_START}`,
    `  ${GOVERNED_HTTP_HANDLER_LAYER_SLOT_END}`,
    ');',
    '',
  ].join('\n');
  const patched = patchRuntimeRoot(runtimeRoot, vertical, 'changeRateActionApiLive', 'seam');
  expect(patched).toContain(
    'const productionActionRuntimeLive = pricingPolicyActionRuntimeLive.pipe(\n  Layer.provide(Layer.mergeAll(DatabaseConfigLive, NodeCrypto.layer)),\n);\nconst productionReadRuntimeLive',
  );
  expect(patched).toContain(`import { NodeCrypto } from '@effect/platform-node';\n${assemblerImport}`);
  expect(patched).toContain(
    "import { pricingPolicyActionRuntimeLive, pricingPolicyReadRuntimeLive } from './pricing-policy-production-layers.ts';",
  );
  expect(patchRuntimeRoot(patched, vertical, 'changeRateActionApiLive', 'seam')).toBe(patched);
  expect(() =>
    patchRuntimeRoot(runtimeRoot.replace(`${assemblerImport}\n`, ''), vertical, 'changeRateActionApiLive', 'seam'),
  ).toThrow();
});

it('renders one exact typed Action endpoint and exhaustive domain mapping', () => {
  const action = FIXTURE_ACTION;
  const errors = [
    {
      code: 'manual_rate_conflict',
      discriminator: '_tag' as const,
      kind: 'conflict' as const,
      tag: 'ManualRateConflict',
      value: 'ManualRateConflict',
    },
    {
      code: 'manual_rate_unavailable',
      discriminator: '_tag' as const,
      kind: 'unavailable' as const,
      tag: 'ManualRateUnavailable',
      value: 'ManualRateUnavailable',
    },
  ];
  const contract = renderActionHttpContract(vertical, action, errors, false);
  const problems = renderActionHttpProblems(vertical, action, errors);
  expect(contract).toContain("HttpApiEndpoint.post('execute', '/pricing-policy/actions/change-rate'");
  expect(contract).not.toMatch(/actions\/:|catch-all|generic/u);
  expect(contract).toContain('ChangeRatePayloadSchema');
  expect(contract).toContain('ChangeRateResultSchema');
  expect(contract).toContain("export { ChangeRatePayloadSchema } from '../actions/change-rate.ts'");
  expect(contract).not.toContain('export { ChangeRatePayloadSchema, ChangeRateResultSchema }');
  expect(contract).not.toContain('export const ChangeRateActionHeadersSchema');
  expect(contract).toContain('reasons: Schema.String.pipe(Schema.Array, Schema.optionalKey)');
  expect(problems).toContain('failure.reasons ?? []');
  expect(problems).not.toContain('jscpd:ignore-start');
  expect(problems).not.toContain('jscpd:ignore-end');
  expect(problems).toContain('Match.tags({');
  expect(problems).toContain("ManualRateConflict: () => changeRateActionProblem.conflict('manual_rate_conflict')");
  expect(problems).toContain('Match.exhaustive');
});

it('keeps a custom domain Problem out of the identities a multi-code error maps to', () => {
  const errors = [
    {
      code: 'manual_rate_conflict',
      discriminator: 'code' as const,
      kind: 'conflict' as const,
      tag: 'ManualRateConflict',
      value: 'manual_rate_conflict',
    },
    {
      code: 'manual_rate_superseded',
      discriminator: 'code' as const,
      kind: 'conflict' as const,
      tag: 'ManualRateConflict',
      value: 'manual_rate_superseded',
    },
    {
      code: 'manual_rate_not_implemented',
      discriminator: '_tag' as const,
      kind: 'ineligible' as const,
      tag: 'ManualRateNotImplemented',
      value: 'ManualRateNotImplemented',
    },
  ];
  const problems = renderActionHttpProblems(vertical, FIXTURE_ACTION, errors, [
    {
      mapper: 'mapManualRateNotImplementedProblem',
      module: 'shared/manual-rate-problems.ts',
      schema: 'ManualRateNotImplementedProblemSchema',
      specification:
        'ManualRateNotImplemented=shared/manual-rate-problems.ts#ManualRateNotImplementedProblemSchema#mapManualRateNotImplementedProblem',
      tag: 'ManualRateNotImplemented',
    },
  ]);
  expect(problems).toContain(
    "interface DomainProblemIdentity { readonly code: 'manual_rate_conflict' | 'manual_rate_superseded'; readonly kind: 'conflict' }",
  );
  expect(problems).not.toContain("'manual_rate_not_implemented'; readonly kind");
  expect(problems).toContain('ManualRateNotImplemented: (failure) => mapManualRateNotImplementedProblem(failure),');
});

it.live(
  'preserves the existing Action runtime position among owner-specific injected services',
  Effect.fn(function* ownerRuntimeArgumentPosition() {
    const source = yield* Effect.promise(() =>
      readFile(path.join(appRoot, 'verticals/party-registry/api/index.ts'), 'utf-8'),
    );
    const invocation = `const apiRuntime: PartyRegistryApiRuntime = makePartyRegistryApiRuntime(
  productionReadRuntimeLive,
  partyRegistryAresSubjectServiceLive,
  productionSearchProjectionGatewayLive,
  productionActionRuntimeLive,
  gatewayAssertionRedemptionLive,
);`;
    expect(source).toContain(invocation);
    const patched = patchRuntimeRoot(
      source,
      { ...vertical, appId: PARTY_REGISTRY_SLUG, moduleId: 'party.registry', slug: PARTY_REGISTRY_SLUG },
      'executePrivacyMeasureActionApiLive',
      'ledger',
    );
    expect(patched).toContain(invocation);
  }),
);

it('renders exact secondary reason-code mappings without collapsing HTTP semantics', () => {
  const errors = [
    {
      code: 'fulfillment_request_rejected',
      discriminator: 'reasonCode' as const,
      kind: 'conflict' as const,
      tag: 'FulfillmentRequestRejected',
      value: 'REQUEST_CONFLICT',
    },
    {
      code: 'fulfillment_request_rejected',
      discriminator: 'reasonCode' as const,
      kind: 'rateLimited' as const,
      tag: 'FulfillmentRequestRejected',
      value: 'RATE_LIMITED',
    },
    {
      code: 'fulfillment_request_rejected',
      discriminator: 'reasonCode' as const,
      kind: 'ineligible' as const,
      tag: 'FulfillmentRequestRejected',
      value: 'REQUEST_NOT_ELIGIBLE',
    },
  ];
  const contract = renderActionHttpContract(vertical, 'submit-fulfillment-request', errors, false);
  const problems = renderActionHttpProblems(vertical, 'submit-fulfillment-request', errors);

  expect(contract).not.toMatch(/headers:|HeadersSchema/u);
  expect(contract).toContain("SubmitFulfillmentRequestActionConflictProblem', 409");
  expect(contract).toContain("SubmitFulfillmentRequestActionRateLimitedProblem', 429");
  expect(contract).toContain("SubmitFulfillmentRequestActionIneligibleProblem', 422");
  expect(problems).toContain("'REQUEST_CONFLICT': { code: 'fulfillment_request_rejected', kind: 'conflict' }");
  expect(problems).toContain("'RATE_LIMITED': { code: 'fulfillment_request_rejected', kind: 'rateLimited' }");
  expect(problems).toContain('fulfillmentRequestRejectedProblemByReasonCode[failure.reasonCode]');
});

it('renders required idempotency and governed assertion acquisition in the Action client', () => {
  const client = renderActionHttpClient(vertical, FIXTURE_ACTION, true);
  expect(client).toContain('readonly idempotencyKey: string;');
  expect(client).toContain('operationGateway.invoke(');
  expect(client).toContain('(credential, { apiBaseUrl, compositionRevision }) =>');
  expect(client).toContain('readonly compositionRevision?: string;');
  expect(client).toContain('baseUrl: apiBaseUrl,');
  expect(client).toContain('...options,\n    baseUrl: apiBaseUrl,\n    compositionRevision,');
  expect(client).toContain('idempotencyKey: options.idempotencyKey,');
  expect(client).toContain('client.changeRateAction.execute({ payload: encoded })');
  expect(client).not.toContain('headers:');
  expect(client).toContain("defaultApiPrefix: '/pricing-policy-api'");
});

it('renders exhaustive Match narrowing for discriminated-union Action payloads', () => {
  const payloadSchema = Schema.Union([
    Schema.Struct({ operation: Schema.Literal('RESERVE'), reason: Schema.String }),
    Schema.Struct({ operation: Schema.Literal('COMMIT'), reservationToken: Schema.String }),
    Schema.Struct({ operation: Schema.Literal('RELEASE'), reservationToken: Schema.String }),
  ]);
  const client = renderActionHttpClient(vertical, 'reserve-market-retirement', true, payloadSchema);

  expect(client).toContain("import { Effect, Match, Redacted, Schema } from 'effect';");
  expect(client).toContain("Match.when({ operation: 'COMMIT' }, (commitPayload) =>");
  expect(client).toContain("Match.when({ operation: 'RELEASE' }, (releasePayload) =>");
  expect(client).toContain("Match.when({ operation: 'RESERVE' }, (reservePayload) =>");
  expect(client).toContain('Match.exhaustive');
  expect(client).not.toContain('payload: encoded,');
});

it.live(
  'accepts Action registrations with real Effect domain error Schemas',
  Effect.fn(function* acceptsRealDomainErrorSchema() {
    const root = yield* Effect.promise(() => mkdtemp(path.join(tmpdir(), 'ontos-action-http-schema-')));
    yield* Effect.addFinalizer(() => Effect.promise(() => rm(root, { force: true, recursive: true })));
    yield* Effect.promise(() => symlink(path.join(appRoot, 'node_modules'), path.join(root, 'node_modules'), 'dir'));
    const actionPath = path.join(root, 'valid-action.ts');
    yield* Effect.promise(() =>
      writeFile(
        actionPath,
        `import { Schema } from 'effect';

export class FixtureConflict extends Schema.TaggedError<FixtureConflict>()('FixtureConflict', {
  code: Schema.Literal('fixture_conflict'),
  reason: Schema.String,
}) {}

export class FixtureUnavailable extends Schema.TaggedError<FixtureUnavailable>()('FixtureUnavailable', {
  code: Schema.Literal('fixture_unavailable'),
  reason: Schema.String,
}) {}

export const validAction = {
  descriptor: {
    actionKey: 'fixture.valid-action',
    domainErrorSchema: Schema.Union([FixtureConflict, FixtureUnavailable]),
    idempotency: 'required',
    owningModuleKey: 'fixture',
    payloadSchema: Schema.Struct({ fixtureId: Schema.String }),
  },
};
`,
        'utf-8',
      ),
    );
    const inspected = yield* inspectAction(actionPath, 'validAction');
    expect(inspected.descriptor.actionKey).toBe('fixture.valid-action');
    expect(Predicate.isFunction(inspected.descriptor.domainErrorSchema)).toBe(true);
    expect(Schema.isSchema(inspected.descriptor.domainErrorSchema)).toBe(true);
    expect(SchemaAST.isAST(inspected.descriptor.domainErrorSchema.ast)).toBe(true);
  }),
);

it.live(
  'rejects Action registrations whose domain error value only imitates a Schema',
  Effect.fn(function* rejectsImitatedDomainErrorSchema() {
    const root = yield* Effect.promise(() => mkdtemp(path.join(tmpdir(), 'ontos-action-http-invalid-schema-')));
    yield* Effect.addFinalizer(() => Effect.promise(() => rm(root, { force: true, recursive: true })));
    const actionPath = path.join(root, 'invalid-action.ts');
    yield* Effect.promise(() =>
      writeFile(
        actionPath,
        `export const invalidAction = {
  descriptor: {
    actionKey: 'fixture.invalid-action',
    domainErrorSchema: { ast: {} },
    idempotency: 'required',
    owningModuleKey: 'fixture',
    payloadSchema: { ast: {} },
  },
};
`,
        'utf-8',
      ),
    );

    const inspected = yield* Effect.exit(inspectAction(actionPath, 'invalidAction'));
    expect(Exit.isFailure(inspected)).toBe(true);
  }),
);

it.live(
  'updates only exactly owned generated artifacts and remains idempotent',
  Effect.fn(
    function* ownedGeneratedArtifactTest() {
      const root = yield* Effect.promise(() => mkdtemp(path.join(tmpdir(), 'ontos-action-http-')));
      const target = path.join(root, 'owned.ts');
      const header = '// @generated by OntOS Codesmith Action HTTP v1\n';
      const owns = (source: string) => source.startsWith(header);
      yield* Effect.addFinalizer(() => Effect.promise(() => rm(root, { force: true, recursive: true })));

      yield* Effect.promise(() => writeFile(target, `${header}export const stale = true;\n`, 'utf-8'));
      const update = yield* createOrUpdateOwnedGeneratedMutationEffect(
        target,
        `${header}export const current = true;\n`,
        owns,
      );
      expect(Option.isSome(update)).toBe(true);
      if (Option.isSome(update)) {
        const mutation = update.value;
        if (mutation.kind === 'update') {
          yield* Effect.promise(() => writeFile(target, mutation.content, 'utf-8'));
        }
      }
      const repeated = yield* createOrUpdateOwnedGeneratedMutationEffect(
        target,
        `${header}export const current = true;\n`,
        owns,
      );
      expect(Option.isNone(repeated)).toBe(true);

      yield* Effect.promise(() => writeFile(target, 'export const developerOwned = true;\n', 'utf-8'));
      const refused = yield* Effect.exit(
        createOrUpdateOwnedGeneratedMutationEffect(target, `${header}export const next = true;\n`, owns),
      );
      expect(Exit.isFailure(refused)).toBe(true);
      if (Exit.isFailure(refused)) {
        expect(String(Cause.squash(refused.cause))).toContain('refusing to overwrite');
      }
    },
    Effect.scoped,
    Effect.provide(NodeServices.layer),
  ),
);

const jsonText = (value: JsonValue) => `${JSON.stringify(value, null, 2)}\n`;
const ownerPackage = (clientTarget: JsonValue, shared: boolean) => ({
  dependencies: {},
  exports: { './api': './shared/api.ts', [CLIENT_EXPORT]: clientTarget },
  modernjs: {
    apiRuntime: 'effect',
    appId: OWNER_SLUG,
    preset: 'presetUltramodern',
    role: shared ? 'api-only' : 'module-federation-remote',
    topology: '../../topology/reference-topology.json',
  },
  name: OWNER_PACKAGE,
  private: true,
  scripts: {
    build: 'modern build --deploy-target node && modern deploy --skip-build --deploy-target node',
    'cloudflare:build':
      'modern build --deploy-target cloudflare && modern deploy --skip-build --deploy-target cloudflare',
  },
  type: 'module',
  version: '0.1.0',
});
const ownerClientTarget = (shared: boolean) =>
  shared ? `./shared/${OWNER_SLUG}-client.ts` : `./src/api/${OWNER_SLUG}-client.ts`;
const scaffoldFixture = Effect.fn(function* scaffoldFixture(
  root: string,
  command: Parameters<typeof runScaffoldEffect>[0],
  args: readonly string[],
) {
  return yield* runScaffoldEffect(command, args, { workspaceRoot: root }).pipe(Effect.provide(NodeServices.layer));
});
const scaffoldHttp = (root: string) =>
  scaffoldFixture(root, ACTION_HTTP_COMMAND, [VERTICAL_FLAG, OWNER_SLUG, '--action', FIXTURE_ACTION]);
const initializePublishedClientFixture = (root: string, shared: boolean) =>
  Effect.gen(function* initializePublishedClientFixtureProgram() {
    yield* write(root, 'package.json', jsonText({ name: 'published-client-fixture', private: true, type: 'module' }));
    yield* write(root, OWNER_PACKAGE_PATH, jsonText(ownerPackage(ownerClientTarget(shared), shared)));
    yield* write(
      root,
      `${OWNER_DIRECTORY}/tsconfig.json`,
      jsonText({ compilerOptions: { composite: true }, include: ['src', 'shared'], references: [] }),
    );
    yield* write(
      root,
      'topology/reference-topology.json',
      jsonText({
        verticals: [
          {
            deliveryUnit: { buildMarker: 'published-client-fixture' },
            domain: 'pricing',
            id: OWNER_SLUG,
            kind: 'vertical',
            package: OWNER_PACKAGE,
            path: OWNER_DIRECTORY,
            ...(shared
              ? { renderer: 'none', surfaceProfile: 'api-only' }
              : { moduleFederation: { name: 'verticalPricingPolicy', role: 'remote' } }),
          },
        ],
      }),
    );
    if (!shared) {
      yield* write(root, `${OWNER_DIRECTORY}/module-federation.config.ts`, 'export default { exposes: {} };\n');
    }
    yield* write(
      root,
      `${OWNER_DIRECTORY}/shared/ultramodern-build.ts`,
      "export const ultramodernApiMarker = { appId: 'pricing-policy', buildMarker: 'published-client-fixture' };\nexport const ultramodernDeliveryUnit = { appId: 'pricing-policy', buildMarker: 'published-client-fixture' };\n",
    );
    yield* write(
      root,
      `${OWNER_DIRECTORY}/shared/api.ts`,
      `import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';
import { Schema } from 'effect';
export const pricingPolicyApi = HttpApi.make('PricingPolicyApi').add(HttpApiGroup.make('fixture').add(
  HttpApiEndpoint.get('readiness', '/readiness', { success: Schema.Struct({ ok: Schema.Boolean }) }),
));
`,
    );
    yield* write(
      root,
      `${OWNER_DIRECTORY}/api/index.ts`,
      `import { defineEffectBff, Effect, HttpApiBuilder, Layer } from '@modern-js/bff-effect/effect-edge';
import type { EffectRuntimeLayer } from '@modern-js/bff-effect/effect-edge';
import { pricingPolicyApi } from '../shared/api.ts';
const handlers = HttpApiBuilder.group(pricingPolicyApi, 'fixture', handlers => handlers.handle('readiness', () => Effect.succeed({ ok: true })));
const layer = HttpApiBuilder.layer(pricingPolicyApi).pipe(
  Layer.provide(handlers),
) satisfies EffectRuntimeLayer;
export default defineEffectBff({ api: pricingPolicyApi, layer });
`,
    );
    yield* write(
      root,
      `${OWNER_DIRECTORY}/${ownerClientTarget(shared).slice(2)}`,
      `import { makeEffectHttpApiClient } from '@modern-js/bff-effect/effect-client';
import { pricingPolicyApi } from '${shared ? './api.ts' : '../../shared/api.ts'}';
${CLIENT_ANCHOR}
export const createPricingPolicyClient = options => makeEffectHttpApiClient(pricingPolicyApi, options);
`,
    );
    yield* linkFixtureDependencies(root, appRoot, {
      '@app/core-runtime': 'packages/core-runtime',
      '@app/gateway-principal-verifier': 'packages/gateway-principal-verifier',
      '@app/shared-contracts': 'packages/shared-contracts',
      '@effect/platform-node': 'node_modules/@effect/platform-node',
      '@modern-js/bff-effect': 'node_modules/@modern-js/bff-effect',
      effect: 'node_modules/effect',
    });
    yield* linkFixtureDependencies(root, root, { [OWNER_PACKAGE]: OWNER_DIRECTORY });
    yield* scaffoldFixture(root, 'module-contract', [VERTICAL_FLAG, OWNER_SLUG, '--module', 'pricing.policy']);
    const runtime = yield* Effect.promise(() => readFile(path.join(root, OWNER_DIRECTORY, RUNTIME_ROOT_PATH), 'utf-8'));
    expect(runtime).toContain("handlers.handle('readiness'");
    expect(runtime).toContain(') satisfies EffectRuntimeLayer;');
    expect(runtime).toContain('governedReadApiHandlersLive');
    expect(runtime).toContain('GovernedReadLayer.provide(governedReadApiHandlersLive)');
    const patchedRuntime = patchRuntimeRoot(runtime, vertical, 'changeRateActionApiLive', 'seam');
    expect(patchedRuntime).toMatch(
      /GovernedMakeReadRuntimeLive\(\s*governedActionDeliveryUnit,\s*governedOwnerRegistration,?\s*\)/u,
    );
    expect(patchedRuntime).toContain('GovernedReadLayer.provide(governedActiveApplicationCompositionLive)');
    expect(patchedRuntime.match(/const governedApplicationCompositionSourceLive =/gu)).toHaveLength(1);
    expect(patchedRuntime.match(/const governedActiveApplicationCompositionLive =/gu)).toHaveLength(1);
    expect(patchRuntimeRoot(patchedRuntime, vertical, 'changeRateActionApiLive', 'seam')).toBe(patchedRuntime);
    // First generation of a ledger-backed owner: the empty support slot receives the redemption layer with its pool.
    const ledgerRuntime = patchRuntimeRoot(runtime, vertical, 'changeRateActionApiLive', 'ledger');
    expect(ledgerRuntime.split(REDEMPTION_POOL).length - 1).toBe(1);
    expect(ledgerRuntime).toContain("import { PgClient as GovernedPgClient } from '@effect/sql-pg';");
    expect(ledgerRuntime).toContain("import { Reactivity as GovernedReactivity } from 'effect/reactivity';");
    expect(ledgerRuntime).toContain('GovernedReadLayer.mergeAll(GovernedDatabaseConfigLive, GovernedReactivity.layer)');
    expect(patchRuntimeRoot(ledgerRuntime, vertical, 'changeRateActionApiLive', 'ledger')).toBe(ledgerRuntime);
    // An audience that redeems on its own request identity cannot use the generated shared-config pool.
    expect(() =>
      patchRuntimeRoot(runtime, { ...vertical, appId: PARTY_REGISTRY_SLUG }, 'changeRateActionApiLive', 'ledger'),
    ).toThrow(/own request identity/u);
    // The same root without a ledger keeps no pool: the generated wiring returns to the fail-closed seam.
    const seamAgain = patchRuntimeRoot(ledgerRuntime, vertical, 'changeRateActionApiLive', 'seam');
    expect(seamAgain).not.toContain(REDEMPTION_POOL);
    expect(seamAgain).not.toContain('GovernedPgClient');

    yield* scaffoldFixture(root, 'action', [
      VERTICAL_FLAG,
      OWNER_SLUG,
      '--action',
      FIXTURE_ACTION,
      '--legal-entity-scope',
      'required',
      AUTHORIZATION_FLAG,
      'protected',
    ]);
    // A generated Action starts the artifact. Its public schemas are then owned once and imported by the private descriptor.
    yield* write(
      root,
      PUBLIC_ACTION_PATH,
      `import { Schema } from 'effect';
export const ChangeRatePayloadSchema = Schema.Struct({ rate: Schema.Number });
export type ChangeRatePayload = typeof ChangeRatePayloadSchema.Encoded;
export const ChangeRateResultSchema = Schema.Struct({ accepted: Schema.Boolean });
`,
    );
    const generated = yield* Effect.promise(() => readFile(path.join(root, PRIVATE_ACTION_PATH), 'utf-8'));
    const privateSchemas =
      'const ChangeRatePayloadSchema = Schema.Struct({});\n\nconst ChangeRateResultSchema = Schema.Struct({});';
    expect(generated).toContain(privateSchemas);
    yield* write(
      root,
      PRIVATE_ACTION_PATH,
      generated.replace(
        privateSchemas,
        "import { ChangeRatePayloadSchema, ChangeRateResultSchema } from '../../shared/actions/change-rate.ts';",
      ),
    );
    yield* scaffoldFixture(root, BOUNDARY_COMMAND, [VERTICAL_FLAG, OWNER_SLUG]);
  });
const withPublishedClientFixture = (shared: boolean) => (run: (root: string) => Effect.Effect<void, unknown>) =>
  withCreatedFixture(Effect.promise(() => mkdtemp(path.join(tmpdir(), 'ontos-published-action-client-'))))((root) =>
    initializePublishedClientFixture(root, shared).pipe(Effect.andThen(run(root))),
  );

for (const proposable of [false, true]) {
  it.live(
    `proposal-only preserves an owner-named result when proposable=${proposable}`,
    Effect.fn(function* ownerNamedResultProgram() {
      yield* withPublishedClientFixture(true)(
        Effect.fn(function* ownerNamedResultFixture(root) {
          const contractPath = `${OWNER_DIRECTORY}/shared/apis/change-rate-action.ts`;
          // Render without importing the fixture: an earlier import would cache the old schema names
          // and conceal a validation bug after the files below change.
          yield* write(root, contractPath, renderActionHttpContract(vertical, FIXTURE_ACTION, [], false));
          yield* write(
            root,
            `${OWNER_DIRECTORY}/api/change-rate-action-server.ts`,
            renderActionHttpServer(vertical, FIXTURE_ACTION, false),
          );
          yield* write(
            root,
            `${OWNER_DIRECTORY}/src/api/change-rate-action-client.ts`,
            renderActionHttpClient(vertical, FIXTURE_ACTION, true),
          );
          for (const file of [PUBLIC_ACTION_PATH, PRIVATE_ACTION_PATH, contractPath]) {
            const source = yield* Effect.promise(() => readFile(path.join(root, file), 'utf-8'));
            expect(source).toContain('ChangeRateResultSchema');
            yield* write(root, file, source.replaceAll('ChangeRateResultSchema', 'SharedRateResultSchema'));
          }
          if (!proposable) {
            const source = yield* Effect.promise(() => readFile(path.join(root, PRIVATE_ACTION_PATH), 'utf-8'));
            const modes = "modes: ['run', 'propose', 'approve'],";
            expect(source).toContain(modes);
            expect(source).toContain("kind: 'action',");
            // Like the retail-portal binding, administration is run-only even at sensitive risk.
            yield* write(
              root,
              PRIVATE_ACTION_PATH,
              source.replace(modes, "modes: ['run'],").replace("kind: 'action',", "kind: 'admin',"),
            );
          }
          const before = yield* snapshotTree(root, ['node_modules']);
          const upgrade = () =>
            scaffoldFixture(root, ACTION_HTTP_COMMAND, [
              VERTICAL_FLAG,
              OWNER_SLUG,
              '--action',
              FIXTURE_ACTION,
              '--proposal-only',
            ]);
          yield* upgrade();
          const after = yield* snapshotTree(root, ['node_modules']);
          if (proposable) {
            expect(after[contractPath]).toContain('success: [ActionProposalAcceptedSchema, SharedRateResultSchema]');
            expect(after[contractPath]).not.toContain('ChangeRateResultSchema');
          } else {
            expect(after).toEqual(before);
          }
          yield* upgrade();
          expect(yield* snapshotTree(root, ['node_modules'])).toEqual(after);
        }),
      );
    }),
  );
}

it.live(
  'Action HTTP accepts typed exported registrations without requiring one constructor spelling',
  Effect.fn(function* typedActionRegistrationProgram() {
    yield* withPublishedClientFixture(true)(
      Effect.fn(function* typedActionRegistrationFixture(root) {
        const source = yield* Effect.promise(() => readFile(path.join(root, PRIVATE_ACTION_PATH), 'utf-8'));
        const declaration = 'export const changeRateAction = defineAction(';
        expect(source).toContain(declaration);
        yield* write(
          root,
          PRIVATE_ACTION_PATH,
          `${source.replace(declaration, 'const registeredChangeRate = defineAction(')}
export const changeRateAction: typeof registeredChangeRate = registeredChangeRate;
`,
        );
        yield* scaffoldHttp(root);
        const server = yield* Effect.promise(() =>
          readFile(path.join(root, OWNER_DIRECTORY, 'api/change-rate-action-server.ts'), 'utf-8'),
        );
        expect(server).toContain('registration: changeRateAction');
      }),
    );
  }),
);

it.live(
  'Action HTTP accepts public schema aliases exported from another shared contract',
  Effect.fn(function* aliasedPublicSchemasProgram() {
    yield* withPublishedClientFixture(true)(
      Effect.fn(function* aliasedPublicSchemasFixture(root) {
        yield* write(
          root,
          `${OWNER_DIRECTORY}/shared/actions/rate-schemas.ts`,
          `import { Schema } from 'effect';
export const InputSchema = Schema.Struct({ rate: Schema.Number });
export const OutputSchema = Schema.Struct({ accepted: Schema.Boolean });
`,
        );
        yield* write(
          root,
          PUBLIC_ACTION_PATH,
          `export {
  InputSchema as ChangeRatePayloadSchema,
  OutputSchema as ChangeRateResultSchema,
} from './rate-schemas.ts';
`,
        );
        yield* scaffoldHttp(root);
        const contract = yield* Effect.promise(() =>
          readFile(path.join(root, OWNER_DIRECTORY, 'shared/apis/change-rate-action.ts'), 'utf-8'),
        );
        expect(contract).toContain('ChangeRatePayloadSchema');
        expect(contract).toContain('ChangeRateResultSchema');
      }),
    );
  }),
);

it.live(
  'adopts canonical shared schemas without duplicating or replacing the existing Action',
  Effect.fn(function* adoptsCanonicalSchemas() {
    yield* withPublishedClientFixture(false)(
      Effect.fn(function* adoptFixture(root) {
        const privateAction = yield* Effect.promise(() => readFile(path.join(root, PRIVATE_ACTION_PATH), 'utf-8'));
        const canonicalPath = `${OWNER_DIRECTORY}/shared/action-contracts.ts`;
        const publicSource = yield* Effect.promise(() => readFile(path.join(root, PUBLIC_ACTION_PATH), 'utf-8'));
        yield* write(root, canonicalPath, publicSource.replaceAll('ChangeRateResultSchema', 'SharedRateResultSchema'));
        yield* write(
          root,
          PRIVATE_ACTION_PATH,
          privateAction
            .replace("from '../../shared/actions/change-rate.ts'", "from '../../shared/action-contracts.ts'")
            .replace(
              'ChangeRatePayloadSchema, ChangeRateResultSchema',
              'ChangeRatePayloadSchema, SharedRateResultSchema as ChangeRateResultSchema',
            ),
        );
        yield* Effect.promise(() => rm(path.join(root, PUBLIC_ACTION_PATH)));
        const adoptedPrivate = yield* Effect.promise(() => readFile(path.join(root, PRIVATE_ACTION_PATH), 'utf-8'));
        const args = [
          VERTICAL_FLAG,
          OWNER_SLUG,
          '--action',
          FIXTURE_ACTION,
          SCHEMA_MODULE_FLAG,
          CANONICAL_SCHEMA_MODULE,
          RESULT_SCHEMA_FLAG,
          'SharedRateResultSchema',
        ];
        yield* scaffoldFixture(root, ACTION_HTTP_COMMAND, args);
        const projection = yield* Effect.promise(() => readFile(path.join(root, PUBLIC_ACTION_PATH), 'utf-8'));
        expect(projection).toContain(
          "export { SharedRateResultSchema as ChangeRateResultSchema } from '../action-contracts.ts'",
        );
        expect(projection).not.toContain('Schema.Struct');
        expect(yield* Effect.promise(() => readFile(path.join(root, PRIVATE_ACTION_PATH), 'utf-8'))).toBe(
          adoptedPrivate,
        );
        const boundRuntime = yield* Effect.promise(() =>
          readFile(path.join(root, OWNER_DIRECTORY, 'api/index.ts'), 'utf-8'),
        );
        expect(boundRuntime).toMatch(
          /GovernedMakeActionRuntimeLive\(\s*governedActionDeliveryUnit,\s*governedOwnerRegistration,?\s*\)/u,
        );
        expect(boundRuntime).toMatch(
          /GovernedMakeReadRuntimeLive\(\s*governedActionDeliveryUnit,\s*governedOwnerRegistration,?\s*\)/u,
        );
        expect(boundRuntime).toContain('GovernedReadLayer.provide(governedActiveApplicationCompositionLive)');
        expect(boundRuntime.match(/const governedApplicationCompositionSourceLive =/gu)).toHaveLength(1);
        expect(boundRuntime.match(/const governedActiveApplicationCompositionLive =/gu)).toHaveLength(1);
        expect(
          boundRuntime.match(/ActiveApplicationCompositionConfigLive as GovernedApplicationCompositionConfigLive/gu),
        ).toHaveLength(1);
        const first = yield* snapshotTree(root, ['node_modules']);
        yield* scaffoldFixture(root, ACTION_HTTP_COMMAND, args);
        expect(yield* snapshotTree(root, ['node_modules'])).toEqual(first);
      }),
    );
  }),
);

it.live(
  'rejects unsafe schema adoption and unrelated projections without partial writes',
  Effect.fn(function* rejectsUnsafeSchemaAdoption() {
    yield* withPublishedClientFixture(false)(
      Effect.fn(function* rejectFixture(root) {
        yield* write(
          root,
          `${OWNER_DIRECTORY}/shared/action-contracts.ts`,
          "import { Schema } from 'effect';\nexport const ChangeRatePayloadSchema = Schema.Struct({ rate: Schema.Number });\nexport const ChangeRateResultSchema = Schema.Struct({ accepted: Schema.Boolean });\n",
        );
        yield* write(root, 'outside-schemas.ts', 'export const escaped = true;\n');
        yield* Effect.promise(() =>
          symlink(
            path.join(root, 'outside-schemas.ts'),
            path.join(root, OWNER_DIRECTORY, 'shared', 'escaped-schemas.ts'),
          ),
        );
        for (const extra of [
          [SCHEMA_MODULE_FLAG, 'shared/escaped-schemas.ts'],
          [SCHEMA_MODULE_FLAG, '../private.ts'],
          [SCHEMA_MODULE_FLAG, 'shared/../src/actions/change-rate.action.ts'],
          [SCHEMA_MODULE_FLAG, 'src/actions/change-rate.action.ts'],
          [SCHEMA_MODULE_FLAG, CANONICAL_SCHEMA_MODULE, RESULT_SCHEMA_FLAG, 'MissingSchema'],
          [SCHEMA_MODULE_FLAG, CANONICAL_SCHEMA_MODULE],
          [RESULT_SCHEMA_FLAG, 'ChangeRateResultSchema'],
        ]) {
          const before = yield* snapshotTree(root, ['node_modules']);
          const outcome = yield* Effect.exit(
            scaffoldFixture(root, ACTION_HTTP_COMMAND, [
              VERTICAL_FLAG,
              OWNER_SLUG,
              '--action',
              FIXTURE_ACTION,
              ...extra,
            ]),
          );
          expect(Exit.isFailure(outcome)).toBe(true);
          expect(yield* snapshotTree(root, ['node_modules'])).toEqual(before);
        }
      }),
    );
  }),
);

it.live(
  'Action HTTP composes a complete API-only module with one real Action runtime binding',
  Effect.fn(function* completeActionRuntimeProgram() {
    for (const withRead of [false, true]) {
      yield* withPublishedClientFixture(true)(
        Effect.fn(function* completeActionRuntimeFixture(root) {
          if (withRead) {
            yield* scaffoldFixture(root, 'module-api', [
              VERTICAL_FLAG,
              OWNER_SLUG,
              '--name',
              'read-rate',
              AUTHORIZATION_FLAG,
              'authenticated_principal',
            ]);
            const existing = yield* Effect.promise(() =>
              readFile(path.join(root, OWNER_DIRECTORY, RUNTIME_ROOT_PATH), 'utf-8'),
            );
            const support =
              'GovernedReadLayer.provide(GovernedReadLayer.mergeAll(GovernedActionPrincipalVerifierLive, GovernedGatewayAssertionRedemptionLive)),';
            expect(
              readGeneratedSlotEntries(
                existing,
                GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START,
                GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_END,
              ),
            ).toHaveLength(1);
            expect(
              generatedSlotContainsExactEntry(
                existing,
                GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START,
                GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_END,
                support,
              ),
            ).toBe(true);
          }
          yield* scaffoldHttp(root);
          const runtime = yield* Effect.promise(() =>
            readFile(path.join(root, OWNER_DIRECTORY, RUNTIME_ROOT_PATH), 'utf-8'),
          );
          const loaded = spawnSync(
            process.execPath,
            [
              NODE_MODULE_FLAG,
              '--eval',
              `await import('./${OWNER_DIRECTORY}/api/index.ts'); console.log('complete-module-imported');`,
            ],
            { cwd: root, encoding: 'utf-8', timeout: 20_000 },
          );
          expect(loaded.error).toBeUndefined();
          expect(loaded.signal).toBeNull();
          expect(loaded.status, loaded.stderr).toBe(0);
          expect(loaded.stdout).toContain('complete-module-imported');
          expect(runtime).toMatch(
            /const governedActionRuntimeLive = GovernedMakeActionRuntimeLive\(\s*governedActionDeliveryUnit,\s*governedOwnerRegistration,?\s*\)\.pipe\(/u,
          );
          expect(runtime).toContain(
            'GovernedActionPrincipalVerifierLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive))',
          );
          expect(runtime).toContain(
            'changeRateActionApiLive.pipe(GovernedReadLayer.provide(governedActionRuntimeLive))',
          );
          const afterFirst = yield* snapshotTree(root, ['node_modules']);
          yield* scaffoldHttp(root);
          expect(yield* snapshotTree(root, ['node_modules'])).toEqual(afterFirst);
        }),
      );
    }
    for (const { entry, marker, slot } of [
      {
        entry: "import { unsafe } from './private-owner.ts';",
        marker: GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
        slot: 'unknown import',
      },
      {
        entry:
          "import { ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive } from './auth/action-principal.ts';\nimport { ActionPrincipalVerifierLive as GovernedActionPrincipalVerifierLive } from './auth/action-principal.ts';",
        marker: GOVERNED_HTTP_HANDLER_SUPPORT_IMPORT_SLOT_START,
        slot: 'duplicate import',
      },
      {
        entry: 'GovernedReadLayer.provide(unsafeRuntime),',
        marker: GOVERNED_HTTP_HANDLER_SUPPORT_LAYER_SLOT_START,
        slot: 'unknown layer',
      },
    ]) {
      yield* withPublishedClientFixture(true)(
        Effect.fn(function* editedRuntimeSupportFixture(root) {
          const runtime = yield* Effect.promise(() =>
            readFile(path.join(root, OWNER_DIRECTORY, RUNTIME_ROOT_PATH), 'utf-8'),
          );
          yield* write(root, `${OWNER_DIRECTORY}/api/index.ts`, runtime.replace(marker, `${marker}\n${entry}`));
          const before = yield* snapshotTree(root, ['node_modules']);
          const outcome = yield* Effect.exit(scaffoldHttp(root));
          expect(Exit.isFailure(outcome), slot).toBe(true);
          expect(yield* snapshotTree(root, ['node_modules'])).toEqual(before);
        }),
      );
    }
  }),
);

it.live(
  'Action HTTP follows the published API-only and MF client roots with real exported module linkage',
  Effect.fn(function* publishedActionClientLinkage() {
    for (const shared of [true, false]) {
      yield* withPublishedClientFixture(shared)(
        Effect.fn(function* publishedClientOwnerFixture(root) {
          const publishedPath = `${OWNER_DIRECTORY}/${ownerClientTarget(shared).slice(2)}`;
          const originalPackage = yield* Effect.promise(() => readFile(path.join(root, OWNER_PACKAGE_PATH), 'utf-8'));
          yield* scaffoldHttp(root);
          const clientRoot = yield* Effect.promise(() => readFile(path.join(root, publishedPath), 'utf-8'));
          const expectedExport = `export { executeChangeRate, executeChangeRateWithAuthorization } from '${shared ? SHARED_CLIENT_PREFIX : './'}change-rate-action-client.ts';`;
          expect(clientRoot).toContain(expectedExport);
          expect(clientRoot).toContain(
            `export type { ChangeRateActionClientOptions } from '${shared ? SHARED_CLIENT_PREFIX : './'}change-rate-action-client.ts';`,
          );
          expect(clientRoot).not.toContain('export *');
          const afterFirst = yield* snapshotTree(root, ['node_modules']);
          yield* scaffoldHttp(root);
          expect(yield* snapshotTree(root, ['node_modules'])).toEqual(afterFirst);
          expect(clientRoot.split(expectedExport).length - 1).toBe(1);
          const original = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ exports: Schema.Record(Schema.String, Schema.String) }),
          )(JSON.parse(originalPackage));
          const after = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ exports: Schema.Record(Schema.String, Schema.String) }),
          )(JSON.parse(yield* Effect.promise(() => readFile(path.join(root, OWNER_PACKAGE_PATH), 'utf-8'))));
          expect(after.exports[CLIENT_EXPORT]).toBe(original.exports[CLIENT_EXPORT]);
          const linked = spawnSync(
            process.execPath,
            [
              '--experimental-strip-types',
              NODE_MODULE_FLAG,
              '--eval',
              `
import { executeChangeRate, executeChangeRateWithAuthorization, createPricingPolicyClient } from '@app/pricing-policy/api/client';
console.log(JSON.stringify([typeof executeChangeRate, typeof executeChangeRateWithAuthorization, typeof createPricingPolicyClient]));
`,
            ],
            { cwd: root, encoding: 'utf-8', timeout: 20_000 },
          );
          expect(linked.error).toBeUndefined();
          expect(linked.signal).toBeNull();
          expect(linked.status, linked.stderr).toBe(0);
          expect(JSON.parse(linked.stdout.trim())).toEqual(['function', 'function', 'function']);
          if (shared) {
            expect(Object.hasOwn(afterFirst, `${OWNER_DIRECTORY}/src/api/${OWNER_SLUG}-client.ts`)).toBe(false);
          }
        }),
      );
    }
  }),
);

const assertHttpRefused = Effect.fn(function* assertHttpRefused(root: string) {
  const before = yield* snapshotTree(root, ['node_modules']);
  const failed = yield* Effect.exit(scaffoldHttp(root));
  expect(Exit.isFailure(failed)).toBe(true);
  expect(yield* snapshotTree(root, ['node_modules'])).toEqual(before);
});

it.live(
  'rejects unbound Core Read roots before and after Action HTTP generation without partial writes',
  Effect.fn(function* rejectsUnboundReadRoots() {
    for (const shared of [true, false]) {
      yield* withPublishedClientFixture(shared)(
        Effect.fn(function* unboundReadFixture(root) {
          const runtimePath = `${OWNER_DIRECTORY}/${RUNTIME_ROOT_PATH}`;
          for (const actionAlreadyMounted of [false, true]) {
            if (actionAlreadyMounted) {
              yield* scaffoldHttp(root);
            }
            const runtime = yield* Effect.promise(() => readFile(path.join(root, runtimePath), 'utf-8'));
            for (const binding of ['ReadRuntimeLive', 'GovernedReadRuntimeLive']) {
              const unbound = runtime
                .replace(
                  'makeReadRuntimeLive as GovernedMakeReadRuntimeLive',
                  binding === 'ReadRuntimeLive' ? binding : `ReadRuntimeLive as ${binding}`,
                )
                .replace(
                  /GovernedMakeReadRuntimeLive\(\s*governedActionDeliveryUnit,\s*governedOwnerRegistration,?\s*\)/u,
                  binding,
                );
              expect(unbound).not.toBe(runtime);
              expect(unbound).toContain(`const governedReadRuntimeLive = ${binding}.pipe(`);
              expect(() => patchRuntimeRoot(unbound, vertical, 'changeRateActionApiLive', 'seam')).toThrow(
                'requires the canonical owner-bound Read runtime',
              );
              yield* write(root, runtimePath, unbound);
              yield* assertHttpRefused(root);
              yield* write(root, runtimePath, runtime);
            }
          }
          const before = yield* snapshotTree(root, ['node_modules']);
          yield* scaffoldHttp(root);
          expect(yield* snapshotTree(root, ['node_modules'])).toEqual(before);
        }),
      );
    }
  }),
);

it.live(
  'rejects counterfeit owner constructor provenance before and after Action HTTP generation',
  Effect.fn(function* counterfeitOwnerRuntimeConstruction() {
    yield* withPublishedClientFixture(true)(
      Effect.fn(function* counterfeitOwnerRuntimeFixture(root) {
        const file = `${OWNER_DIRECTORY}/${RUNTIME_ROOT_PATH}`;
        for (const actionAlreadyMounted of [false, true]) {
          if (actionAlreadyMounted) {
            yield* scaffoldHttp(root);
          }
          const runtime = yield* Effect.promise(() => readFile(path.join(root, file), 'utf-8'));
          for (const [original, counterfeit] of [
            ["from '@app/core-runtime';", "from './counterfeit-core.ts';"],
            ["from '../vertical.registration.ts';", "from '../foreign/vertical.registration.ts';"],
            [
              'ultramodernDeliveryUnit as governedActionDeliveryUnit',
              'ultramodernApiMarker as governedActionDeliveryUnit',
            ],
            [
              'pricingPolicyRegistration as governedOwnerRegistration',
              'foreignRegistration as governedOwnerRegistration',
            ],
          ] as const) {
            const changed = runtime.replace(original, counterfeit);
            expect(changed).not.toBe(runtime);
            expect(() => patchRuntimeRoot(changed, vertical, 'changeRateActionApiLive', 'seam')).toThrow(
              /owner-bound/u,
            );
            yield* write(root, file, changed);
            yield* assertHttpRefused(root);
            yield* write(root, file, runtime);
          }
        }
      }),
    );
  }),
);

it.live(
  'Action HTTP preserves canonical named owner client exports',
  Effect.fn(function* canonicalNamedClientExports() {
    for (const shared of [true, false]) {
      yield* withPublishedClientFixture(shared)(
        Effect.fn(function* namedOwnerFixture(root) {
          yield* scaffoldHttp(root);
          const relative = `${OWNER_DIRECTORY}/${ownerClientTarget(shared).slice(2)}`;
          const client = yield* Effect.promise(() => readFile(path.join(root, relative), 'utf-8'));
          const target = `${shared ? SHARED_CLIENT_PREFIX : './'}change-rate-action-client.ts`;
          const star = `export * from '${target}';`;
          const generated = `export { executeChangeRate, executeChangeRateWithAuthorization } from '${target}';\nexport type { ChangeRateActionClientOptions } from '${target}';`;
          const named = `export {
  executeChangeRateWithAuthorization,
  executeChangeRate,
} from '${target}';
export type { ChangeRateActionClientOptions } from '${target}';`;
          expect(client).toContain(generated);
          for (const legacy of [star, `export  *\n from "${target}" ;`]) {
            yield* write(root, relative, client.replace(generated, legacy));
            yield* scaffoldHttp(root);
            expect(yield* Effect.promise(() => readFile(path.join(root, relative), 'utf-8'))).toBe(client);
          }
          const preserved = client.replace(generated, named);
          yield* write(root, relative, preserved);
          const before = yield* snapshotTree(root, ['node_modules']);
          yield* scaffoldHttp(root);
          expect(yield* snapshotTree(root, ['node_modules'])).toEqual(before);
          expect(yield* Effect.promise(() => readFile(path.join(root, relative), 'utf-8'))).toBe(preserved);
          const loaded = spawnSync(
            process.execPath,
            [
              NODE_MODULE_FLAG,
              '--eval',
              "import { executeChangeRate, executeChangeRateWithAuthorization } from '@app/pricing-policy/api/client'; console.log(JSON.stringify([typeof executeChangeRate, typeof executeChangeRateWithAuthorization]));",
            ],
            { cwd: root, encoding: 'utf-8', timeout: 20_000 },
          );
          expect(loaded.error).toBeUndefined();
          expect(loaded.signal).toBeNull();
          expect(loaded.status, loaded.stderr).toBe(0);
          expect(JSON.parse(loaded.stdout)).toEqual(['function', 'function']);
          for (const invalid of [
            named.replace('executeChangeRate,', 'executeChangeRate as executeOtherRate,'),
            named.replace('ChangeRateActionClientOptions', 'OtherActionClientOptions'),
            `${named}\n${star}`,
            named.replace(target, `${shared ? SHARED_CLIENT_PREFIX : './'}other-action-client.ts`),
          ]) {
            yield* write(root, relative, client.replace(generated, invalid));
            const invalidBefore = yield* snapshotTree(root, ['node_modules']);
            const result = yield* Effect.exit(scaffoldHttp(root));
            expect(Exit.isFailure(result)).toBe(true);
            expect(yield* snapshotTree(root, ['node_modules'])).toEqual(invalidBefore);
          }
          yield* write(root, relative, preserved);
          const generatedClientPath = `${OWNER_DIRECTORY}/src/api/change-rate-action-client.ts`;
          const generatedClient = yield* Effect.promise(() => readFile(path.join(root, generatedClientPath), 'utf-8'));
          yield* write(
            root,
            generatedClientPath,
            generatedClient.replace(
              '// @ontos-action-http-owner pricing.policy',
              '// @ontos-action-http-owner foreign.owner',
            ),
          );
          const wrongOwnerBefore = yield* snapshotTree(root, ['node_modules']);
          expect(Exit.isFailure(yield* Effect.exit(scaffoldHttp(root)))).toBe(true);
          expect(yield* snapshotTree(root, ['node_modules'])).toEqual(wrongOwnerBefore);
          yield* write(root, generatedClientPath, generatedClient);
          yield* write(root, OUTSIDE_CLIENT_PATH, generatedClient);
          yield* Effect.promise(() => rm(path.join(root, generatedClientPath)));
          yield* Effect.promise(() =>
            symlink(path.join(root, OUTSIDE_CLIENT_PATH), path.join(root, generatedClientPath)),
          );
          const linkedBefore = yield* snapshotTree(root, ['node_modules']);
          expect(Exit.isFailure(yield* Effect.exit(scaffoldHttp(root)))).toBe(true);
          expect(yield* snapshotTree(root, ['node_modules'])).toEqual(linkedBefore);
          expect(yield* Effect.promise(() => readlink(path.join(root, generatedClientPath)))).toBe(
            path.join(root, OUTSIDE_CLIENT_PATH),
          );
          yield* Effect.promise(() => rm(path.join(root, generatedClientPath)));
          yield* write(root, generatedClientPath, generatedClient);
          const canonicalNamed = `export { executeChangeRateWithAuthorization, executeChangeRate } from '${target}';\nexport type { ChangeRateActionClientOptions } from '${target}';`;
          yield* write(root, relative, client.replace(generated, canonicalNamed));
          yield* scaffoldFixture(root, 'action', [
            VERTICAL_FLAG,
            OWNER_SLUG,
            '--action',
            NEXT_ACTION,
            '--legal-entity-scope',
            'required',
            AUTHORIZATION_FLAG,
            'protected',
          ]);
          yield* write(
            root,
            `${OWNER_DIRECTORY}/shared/actions/revise-rate.ts`,
            `import { Schema } from 'effect';
export const ReviseRatePayloadSchema = Schema.Struct({ rate: Schema.Number });
export type ReviseRatePayload = typeof ReviseRatePayloadSchema.Encoded;
export const ReviseRateResultSchema = Schema.Struct({ accepted: Schema.Boolean });
`,
          );
          const nextPrivatePath = `${OWNER_DIRECTORY}/src/actions/revise-rate.action.ts`;
          const nextPrivate = yield* Effect.promise(() => readFile(path.join(root, nextPrivatePath), 'utf-8'));
          const privateSchemas =
            'const ReviseRatePayloadSchema = Schema.Struct({});\n\nconst ReviseRateResultSchema = Schema.Struct({});';
          expect(nextPrivate).toContain(privateSchemas);
          yield* write(
            root,
            nextPrivatePath,
            nextPrivate.replace(
              privateSchemas,
              "import { ReviseRatePayloadSchema, ReviseRateResultSchema } from '../../shared/actions/revise-rate.ts';",
            ),
          );
          yield* scaffoldFixture(root, ACTION_HTTP_COMMAND, [VERTICAL_FLAG, OWNER_SLUG, '--action', NEXT_ACTION]);
          const withNew = yield* Effect.promise(() => readFile(path.join(root, relative), 'utf-8'));
          expect(withNew).toContain(canonicalNamed);
          expect(withNew).not.toContain(star);
          expect(withNew).toContain(
            `export { executeReviseRate, executeReviseRateWithAuthorization } from '${shared ? SHARED_CLIENT_PREFIX : './'}revise-rate-action-client.ts';`,
          );
          const appended = yield* snapshotTree(root, ['node_modules']);
          yield* scaffoldFixture(root, ACTION_HTTP_COMMAND, [VERTICAL_FLAG, OWNER_SLUG, '--action', NEXT_ACTION]);
          expect(yield* snapshotTree(root, ['node_modules'])).toEqual(appended);
        }),
      );
    }
  }),
);

it.live(
  'Action HTTP refuses missing, private, conditional and escaping published roots before writes',
  Effect.fn(function* invalidPublishedActionRoots() {
    const targets: readonly (JsonValue | undefined)[] = [
      undefined,
      './src/actions/change-rate.action.ts',
      '../outside-client.ts',
      '/outside-owner-client.ts',
      './shared/other-owner-client.ts',
      'shared/pricing-policy-client.ts',
      { node: './shared/pricing-policy-client.ts' },
    ];
    yield* withPublishedClientFixture(true)(
      Effect.fn(function* invalidPublishedRootFixture(root) {
        const packageBefore = yield* Effect.promise(() => readFile(path.join(root, OWNER_PACKAGE_PATH), 'utf-8'));
        const parsed = yield* Schema.decodeUnknownEffect(Schema.Json)(JSON.parse(packageBefore));
        const packageValue = yield* Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json))(parsed);
        for (const target of targets) {
          const exports = target === undefined ? {} : { [CLIENT_EXPORT]: target };
          yield* write(root, OWNER_PACKAGE_PATH, jsonText({ ...packageValue, exports }));
          yield* assertHttpRefused(root);
        }
        yield* write(root, OWNER_PACKAGE_PATH, packageBefore);
        const publishedPath = path.join(root, OWNER_DIRECTORY, ownerClientTarget(true).slice(2));
        const source = yield* Effect.promise(() => readFile(publishedPath, 'utf-8'));
        yield* Effect.promise(() => rm(publishedPath));
        yield* assertHttpRefused(root);
        const foreign = OUTSIDE_CLIENT_PATH;
        yield* write(root, foreign, source);
        yield* Effect.promise(() => symlink(path.join(root, foreign), publishedPath));
        yield* assertHttpRefused(root);
        expect(yield* Effect.promise(() => readlink(publishedPath))).toBe(path.join(root, foreign));
        expect(yield* Effect.promise(() => readFile(path.join(root, foreign), 'utf-8'))).toBe(source);
      }),
    );
  }),
);

it.live(
  'Action HTTP keeps public-schema and generated-client slot validation fail closed',
  Effect.fn(function* actionHttpPrerequisiteGuards() {
    yield* withPublishedClientFixture(true)(
      Effect.fn(function* actionHttpGuardFixture(root) {
        const contract = yield* Effect.promise(() => readFile(path.join(root, PUBLIC_ACTION_PATH), 'utf-8'));
        yield* Effect.promise(() => rm(path.join(root, PUBLIC_ACTION_PATH)));
        yield* assertHttpRefused(root);
        yield* write(
          root,
          PUBLIC_ACTION_PATH,
          "export { ChangeRatePayloadSchema, ChangeRateResultSchema } from '../../src/actions/change-rate.action.ts';\n",
        );
        yield* assertHttpRefused(root);
        yield* write(root, PUBLIC_ACTION_PATH, contract);
        const published = `${OWNER_DIRECTORY}/${ownerClientTarget(true).slice(2)}`;
        const client = yield* Effect.promise(() => readFile(path.join(root, published), 'utf-8'));
        yield* write(root, published, client.replace(CLIENT_ANCHOR, ''));
        yield* assertHttpRefused(root);
        yield* write(
          root,
          published,
          `${client}\n// <generated-action-http-client-exports>\nexport * from './change-rate-action-client.ts';\n// </generated-action-http-client-exports>\n`,
        );
        yield* assertHttpRefused(root);
      }),
    );
  }),
);

const CUSTOM_PROBLEM_FLAG = '--domain-problem';
const CUSTOM_PROBLEM_MODULE = 'shared/domain-problems.ts';
const CUSTOM_PROBLEM_SCHEMA = 'ChangeRateOriginalProblemSchema';
const CUSTOM_PROBLEM_TAG_PREFIX = 'ChangeRateNotImplemented=';
const CUSTOM_PROBLEM_SPEC =
  'ChangeRateNotImplemented=shared/domain-problems.ts#ChangeRateOriginalProblemSchema#mapChangeRateOriginalProblem';
const customProblemSource = `import { Schema } from 'effect';
import { makeProblemDetailsSchema } from '@app/shared-contracts/problem-details';
const originalProblem = makeProblemDetailsSchema('ChangeRateOriginalProblem', 503, { original: Schema.String });
const checkedProblem = makeProblemDetailsSchema('ChangeRateCheckedProblem', 503).check(Schema.makeFilter(() => true).annotate({ httpApiStatus: 409 }).and(Schema.makeFilter(() => true), { httpApiStatus: 503 }));
export const ChangeRateOriginalProblemSchema = Schema.Union([originalProblem, makeProblemDetailsSchema('ChangeRateConflictProblem', 409, { original: Schema.String }), checkedProblem]);
export const OtherProblemSchema = makeProblemDetailsSchema('ChangeRateOtherProblem', 422);
export const mapOtherProblem = failure => OtherProblemSchema.make({ detail: failure.code, status: 422, title: 'Rejected', type: 'https://ontos.dev/problems/other' });
export const InvalidProblemSchema = Schema.Struct({ _tag: Schema.Literal('Invalid'), status: Schema.Literal(200), detail: Schema.String, title: Schema.String, type: Schema.String });
export const InvalidProblemUnionSchema = Schema.Union([originalProblem, InvalidProblemSchema]);
export const MissingStatusAnnotationSchema = Schema.Struct({ _tag: Schema.Literal('MissingStatus'), status: Schema.Literal(503), detail: Schema.String, title: Schema.String, type: Schema.String });
export const MismatchedStatusSchema = originalProblem.annotate({ httpApiStatus: 409 });
export const ClearedStatusSchema = originalProblem.annotate({ httpApiStatus: undefined });
export const InvalidCheckedStatusSchema = originalProblem.check(Schema.makeFilter(() => true).annotate({ httpApiStatus: 503 }).and(Schema.makeFilter(() => true), { httpApiStatus: 409 }));
export const InvalidCheckedStatusUnionSchema = Schema.Union([originalProblem, InvalidCheckedStatusSchema]);
export const invalidMapper = 3;
export const mapChangeRateOriginalProblem = failure => originalProblem.make({ original: failure.reason, detail: 'Original effect pending', status: 503, title: 'Pending', type: 'https://ontos.dev/problems/original-pending' });
`;

it.live(
  'adopts and preserves exact custom domain Problem schema/mapper projections across regeneration',
  Effect.fn(function* preserveDomainProblem() {
    yield* withPublishedClientFixture(false)(
      Effect.fn(function* customFixture(root) {
        yield* write(root, `${OWNER_DIRECTORY}/${CUSTOM_PROBLEM_MODULE}`, customProblemSource);
        const actionSource = yield* Effect.promise(() => readFile(path.join(root, PRIVATE_ACTION_PATH), 'utf-8'));
        yield* write(
          root,
          PRIVATE_ACTION_PATH,
          actionSource.replace(
            'domainErrorSchema: ChangeRateNotImplemented,',
            "domainErrorSchema: Schema.Union([ChangeRateNotImplemented, Schema.Struct({ _tag: Schema.Literal('ChangeRateOtherFailure'), code: Schema.Literal('other_failure') })]),",
          ),
        );
        const flags = [
          VERTICAL_FLAG,
          OWNER_SLUG,
          '--action',
          FIXTURE_ACTION,
          CUSTOM_PROBLEM_FLAG,
          CUSTOM_PROBLEM_SPEC,
          CUSTOM_PROBLEM_FLAG,
          'ChangeRateOtherFailure=shared/domain-problems.ts#OtherProblemSchema#mapOtherProblem',
        ];
        yield* scaffoldFixture(root, ACTION_HTTP_COMMAND, flags);
        const contract = yield* Effect.promise(() =>
          readFile(path.join(root, OWNER_DIRECTORY, 'shared/apis/change-rate-action.ts'), 'utf-8'),
        );
        const problems = yield* Effect.promise(() =>
          readFile(path.join(root, OWNER_DIRECTORY, 'api/change-rate-action-problems.ts'), 'utf-8'),
        );
        expect(contract).toContain('typeof ChangeRateOriginalProblemSchema.Type');
        expect(contract).toContain(`@ontos-action-http-domain-problem ${CUSTOM_PROBLEM_SPEC}`);
        expect(contract).toContain(
          "import { ChangeRateOriginalProblemSchema, OtherProblemSchema } from '../domain-problems.ts';",
        );
        expect(contract).not.toContain('export { ChangeRateOriginalProblemSchema');
        expect(contract).not.toContain('export { OtherProblemSchema');
        expect(contract).toContain("export { ChangeRatePayloadSchema } from '../actions/change-rate.ts';");
        expect(contract).toContain('export const ChangeRateActionInvalidProblemSchema');
        expect(contract).toContain('  OtherProblemSchema,');
        expect(contract).toContain('  ChangeRateOriginalProblemSchema,');
        expect(contract).toContain('typeof OtherProblemSchema.Type');
        expect(contract.lastIndexOf('\nimport ')).toBeLessThan(contract.indexOf('\nexport '));
        expect(problems).toContain(
          "import { mapChangeRateOriginalProblem, mapOtherProblem } from '../shared/domain-problems.ts';",
        );
        expect(contract).not.toContain(String.raw`\n`);
        expect(problems).toContain('ChangeRateNotImplemented: (failure) => mapChangeRateOriginalProblem(failure)');
        const before = yield* snapshotTree(root, ['node_modules']);
        yield* scaffoldFixture(root, ACTION_HTTP_COMMAND, flags);
        expect(yield* snapshotTree(root, ['node_modules'])).toEqual(before);
        const omitted = yield* Effect.exit(scaffoldHttp(root));
        expect(Exit.isFailure(omitted)).toBe(true);
        expect(yield* snapshotTree(root, ['node_modules'])).toEqual(before);
      }),
    );
  }),
);

it.live(
  'rejects private/traversing/escaped/invalid/unknown-tag custom Problems before any writes',
  Effect.fn(function* rejectDomainProblems() {
    yield* withPublishedClientFixture(false)(
      Effect.fn(function* invalidCustomFixture(root) {
        yield* write(root, `${OWNER_DIRECTORY}/${CUSTOM_PROBLEM_MODULE}`, customProblemSource);
        yield* write(root, 'outside-problem.ts', customProblemSource);
        yield* Effect.promise(() =>
          symlink(path.join(root, 'outside-problem.ts'), path.join(root, OWNER_DIRECTORY, 'shared/escaped-problem.ts')),
        );
        yield* write(
          root,
          `${OWNER_DIRECTORY}/shared/private-problem.ts`,
          "export { missing } from '../src/actions/change-rate.action.ts';\n",
        );
        for (const specification of [
          CUSTOM_PROBLEM_SPEC.replace(CUSTOM_PROBLEM_TAG_PREFIX, 'ActionPermissionDenied='),
          CUSTOM_PROBLEM_SPEC.replace(CUSTOM_PROBLEM_MODULE, 'src/private.ts'),
          CUSTOM_PROBLEM_SPEC.replace(CUSTOM_PROBLEM_MODULE, 'shared/../src/private.ts'),
          CUSTOM_PROBLEM_SPEC.replace(CUSTOM_PROBLEM_MODULE, 'shared/escaped-problem.ts'),
          CUSTOM_PROBLEM_SPEC.replace(CUSTOM_PROBLEM_MODULE, 'shared/private-problem.ts'),
          CUSTOM_PROBLEM_SPEC.replace(CUSTOM_PROBLEM_SCHEMA, 'MissingSchema'),
          CUSTOM_PROBLEM_SPEC.replace(CUSTOM_PROBLEM_SCHEMA, 'InvalidProblemSchema'),
          CUSTOM_PROBLEM_SPEC.replace(CUSTOM_PROBLEM_SCHEMA, 'InvalidProblemUnionSchema'),
          CUSTOM_PROBLEM_SPEC.replace(CUSTOM_PROBLEM_SCHEMA, 'MissingStatusAnnotationSchema'),
          CUSTOM_PROBLEM_SPEC.replace(CUSTOM_PROBLEM_SCHEMA, 'MismatchedStatusSchema'),
          CUSTOM_PROBLEM_SPEC.replace(CUSTOM_PROBLEM_SCHEMA, 'ClearedStatusSchema'),
          CUSTOM_PROBLEM_SPEC.replace(CUSTOM_PROBLEM_SCHEMA, 'InvalidCheckedStatusSchema'),
          CUSTOM_PROBLEM_SPEC.replace(CUSTOM_PROBLEM_SCHEMA, 'InvalidCheckedStatusUnionSchema'),
          CUSTOM_PROBLEM_SPEC.replace(CUSTOM_PROBLEM_TAG_PREFIX, '*='),
          CUSTOM_PROBLEM_SPEC.replace('mapChangeRateOriginalProblem', 'invalidMapper'),
        ]) {
          const before = yield* snapshotTree(root, ['node_modules']);
          const result = yield* Effect.exit(
            scaffoldFixture(root, ACTION_HTTP_COMMAND, [
              VERTICAL_FLAG,
              OWNER_SLUG,
              '--action',
              FIXTURE_ACTION,
              CUSTOM_PROBLEM_FLAG,
              specification,
            ]),
          );
          expect(Exit.isFailure(result)).toBe(true);
          expect(yield* snapshotTree(root, ['node_modules'])).toEqual(before);
        }
      }),
    );
  }),
);

it.live(
  'rejects a declared Core error tag as an owner custom projection before writes',
  Effect.fn(function* rejectCoreProjection() {
    yield* withPublishedClientFixture(false)(
      Effect.fn(function* declaredCoreFixture(root) {
        yield* write(root, `${OWNER_DIRECTORY}/${CUSTOM_PROBLEM_MODULE}`, customProblemSource);
        const actionSource = yield* Effect.promise(() => readFile(path.join(root, PRIVATE_ACTION_PATH), 'utf-8'));
        yield* write(
          root,
          PRIVATE_ACTION_PATH,
          actionSource.replace(
            'domainErrorSchema: ChangeRateNotImplemented,',
            "domainErrorSchema: Schema.Struct({ _tag: Schema.Literal('ActionPermissionDenied'), code: Schema.Literal('action_permission_denied') }),",
          ),
        );
        const beforeCoreOverride = yield* snapshotTree(root, ['node_modules']);
        const coreOverride = yield* Effect.exit(
          scaffoldFixture(root, ACTION_HTTP_COMMAND, [
            VERTICAL_FLAG,
            OWNER_SLUG,
            '--action',
            FIXTURE_ACTION,
            CUSTOM_PROBLEM_FLAG,
            CUSTOM_PROBLEM_SPEC.replace(CUSTOM_PROBLEM_TAG_PREFIX, 'ActionPermissionDenied='),
          ]),
        );
        expect(Exit.isFailure(coreOverride)).toBe(true);
        expect(yield* snapshotTree(root, ['node_modules'])).toEqual(beforeCoreOverride);
      }),
    );
  }),
);

const LEDGER_MIGRATION = `CREATE SCHEMA "pricing_policy";
--> statement-breakpoint
GRANT USAGE ON SCHEMA "pricing_policy" TO ontos_runtime;
--> statement-breakpoint
CREATE TABLE "pricing_policy"."gateway_assertion_redemptions" (
\t"audience" text NOT NULL,
\t"expires_at" timestamp with time zone NOT NULL,
\t"issuer" text NOT NULL,
\t"jti" uuid NOT NULL,
\tCONSTRAINT "pricing_policy_gateway_redemptions_identity_uk" UNIQUE("issuer","audience","jti")
);
--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "pricing_policy"."gateway_assertion_redemptions" TO ontos_runtime;
`;
const LEDGER_MIGRATION_PATH = `${OWNER_DIRECTORY}/drizzle/0000_redemption/migration.sql`;
const FACADE_PATH = `${OWNER_DIRECTORY}/api/auth/gateway-assertion-redemption.ts`;
const REDEMPTION_RUNTIME_PATH = `${OWNER_DIRECTORY}/src/auth/gateway-assertion-redemption-runtime.ts`;

/** Imports the composed owner host module in a child process: its layers and imports must evaluate. */
const importComposedHost = (root: string) => {
  const loaded = spawnSync(
    process.execPath,
    [
      NODE_MODULE_FLAG,
      '--eval',
      `await import('./${OWNER_DIRECTORY}/${RUNTIME_ROOT_PATH}'); console.log('composed-host-imported');`,
    ],
    { cwd: root, encoding: 'utf-8', timeout: 20_000 },
  );
  expect(loaded.status, loaded.stderr).toBe(0);
  expect(loaded.stdout).toContain('composed-host-imported');
};

/** The ledger-backed host as one plan left it: facade, runtime, its PgClient dependency and exactly one pool. */
const expectLedgerHost = (tree: Readonly<Record<string, string>>) => {
  const rootPath = `${OWNER_DIRECTORY}/${RUNTIME_ROOT_PATH}`;
  expect(tree[FACADE_PATH]).toContain('GatewayAssertionRedemptionDatabaseLive');
  expect(tree[FACADE_PATH]).toContain('gatewayAssertionRedemptionPgClient');
  expect(tree[REDEMPTION_RUNTIME_PATH]).toContain('ON CONFLICT (issuer, audience, jti) DO NOTHING');
  expect(tree[REDEMPTION_RUNTIME_PATH]).toContain(
    'DELETE FROM "pricing_policy"."gateway_assertion_redemptions" AS redemption',
  );
  expect(tree[OWNER_PACKAGE_PATH]).toContain('"@effect/sql-pg"');
  expect((tree[rootPath] ?? '').split(REDEMPTION_POOL).length - 1).toBe(1);
  expect(tree[rootPath]).toContain('GovernedReadLayer.provide(GatewayAssertionRedemptionDatabaseLive)');
  expect(tree[rootPath]).toContain('GovernedReadLayer.mergeAll(GovernedDatabaseConfigLive, GovernedReactivity.layer)');
};

it.live(
  'upgrades a no-ledger generated host to the ledger-backed redemption host in one plan, idempotently',
  Effect.fn(function* redemptionHostUpgradeProgram() {
    yield* withPublishedClientFixture(true)(
      Effect.fn(function* redemptionHostUpgradeFixture(root) {
        yield* scaffoldHttp(root);
        const rootPath = `${OWNER_DIRECTORY}/${RUNTIME_ROOT_PATH}`;
        const facadePath = `${OWNER_DIRECTORY}/api/auth/gateway-assertion-redemption.ts`;
        const seam = yield* snapshotTree(root, ['node_modules']);
        expect(seam[rootPath]).not.toContain(REDEMPTION_POOL);
        expect(seam[facadePath]).toContain('GatewayAssertionRedemptionUnavailableError');

        yield* write(root, LEDGER_MIGRATION_PATH, LEDGER_MIGRATION);
        yield* scaffoldFixture(root, BOUNDARY_COMMAND, [VERTICAL_FLAG, OWNER_SLUG]);
        const upgraded = yield* snapshotTree(root, ['node_modules']);
        expectLedgerHost(upgraded);
        yield* linkFixtureDependencies(root, appRoot, { '@effect/sql-pg': 'node_modules/@effect/sql-pg' });
        importComposedHost(root);

        // Both generators agree: rerunning either leaves the upgraded host unchanged, with no second provider.
        yield* scaffoldFixture(root, BOUNDARY_COMMAND, [VERTICAL_FLAG, OWNER_SLUG]);
        yield* scaffoldHttp(root);
        expect(yield* snapshotTree(root, ['node_modules'])).toEqual(upgraded);
      }),
    );
  }),
);

it.live(
  'upgrades the host through the Action HTTP generator first: facade, runtime, dependency and root in one plan',
  Effect.fn(function* actionFirstUpgradeProgram() {
    yield* withPublishedClientFixture(true)(
      Effect.fn(function* actionFirstUpgradeFixture(root) {
        yield* scaffoldHttp(root);
        yield* linkFixtureDependencies(root, appRoot, { '@effect/sql-pg': 'node_modules/@effect/sql-pg' });
        // The no-ledger seam answers every consume as unavailable through the generated facade layer.
        const seamConsume = spawnSync(
          process.execPath,
          [
            NODE_MODULE_FLAG,
            '--eval',
            `import { Effect, Layer } from 'effect';
import { GatewayAssertionRedemptionService } from '@app/core-runtime/auth/gateway-assertion-redemption';
const { GatewayAssertionRedemptionLive } = await import('./${FACADE_PATH}');
const outcome = await Effect.runPromise(
  GatewayAssertionRedemptionService.pipe(
    Effect.flatMap((redemption) => redemption.consume({ audience: 'pricing-policy', expiresAtEpochSeconds: 0, issuer: 'shell', jti: '00000000-0000-4000-8000-000000000001' })),
    Effect.flip,
    Effect.provide(GatewayAssertionRedemptionLive),
  ),
);
console.log(outcome._tag);`,
          ],
          { cwd: root, encoding: 'utf-8', timeout: 20_000 },
        );
        expect(seamConsume.status, seamConsume.stderr).toBe(0);
        expect(seamConsume.stdout.trim()).toBe('GatewayAssertionRedemptionUnavailableError');

        // The owner adds the ledger and reruns the Action HTTP generator before the boundary generator.
        yield* write(root, LEDGER_MIGRATION_PATH, LEDGER_MIGRATION);
        yield* scaffoldHttp(root);
        const upgraded = yield* snapshotTree(root, ['node_modules']);
        expectLedgerHost(upgraded);
        importComposedHost(root);

        yield* scaffoldFixture(root, BOUNDARY_COMMAND, [VERTICAL_FLAG, OWNER_SLUG]);
        yield* scaffoldHttp(root);
        expect(yield* snapshotTree(root, ['node_modules'])).toEqual(upgraded);
      }),
    );
  }),
);
