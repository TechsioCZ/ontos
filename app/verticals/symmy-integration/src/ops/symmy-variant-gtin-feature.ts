import { isDeepStrictEqual } from 'node:util';

import { registeredWorkloadCallReceiverIssue } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';

import { symmyAdmissionOwnerOperations } from '../../shared/domain/symmy-admission-owner-operations.ts';
import { SymmyFixtureExecutionPlanSchema } from '../../shared/domain/symmy-job-execution.ts';
import type { SymmyFixtureExecutionPlan } from '../../shared/domain/symmy-job-execution.ts';
import type { symmyJobRoutes } from '../db/schema.ts';
import { confirmGtinOperation, createProductOperation } from '../persistence/symmy-product-plan.ts';
import { symmyIntegrationRegisteredWorkloadCalls } from '../registered-workload-calls.ts';
import { deriveSymmyRouteBindings } from './symmy-route-bindings.ts';
import type { SymmyRequiredBinding, SymmyRouteContract } from './symmy-route-bindings.ts';
import { SymmyRouteEnrollmentRefused } from './symmy-route-enrollment-refused.ts';
import type { SymmyRouteEnrollmentRefusal } from './symmy-route-enrollment-refused.ts';
import {
  SymmyRouteEnrollmentRequestSchema,
  symmyEnrolledInventory,
  symmyRouteInventoryOf,
  symmyRouteRequestRefusals,
} from './symmy-route-enrollment.ts';
import type { SymmyOwnerOperation, SymmyRouteInventory, SymmyRouteReference } from './symmy-route-enrollment.ts';

type RouteRow = typeof symmyJobRoutes.$inferSelect;
type Item = SymmyFixtureExecutionPlan['items'][number];
type AdmissionOperation = (typeof symmyAdmissionOwnerOperations)[number];
interface RetainedAdmissionAuthority {
  readonly bindings: readonly SymmyRequiredBinding[];
  readonly moduleKeys: ReadonlySet<string>;
}
const sameOperation = (left: SymmyOwnerOperation, right: SymmyOwnerOperation) =>
  left.moduleId === right.moduleId &&
  left.entrypointKey === right.entrypointKey &&
  left.schemaVersion === right.schemaVersion;
const refuse = (detail: string, code: SymmyRouteEnrollmentRefusal['code'] = 'invalid_request') =>
  Effect.fail(new SymmyRouteEnrollmentRefused({ refusals: [{ code, detail }] }));
const schemaFailure = (detail: string) => (cause: unknown) =>
  Object.defineProperty(new SymmyRouteEnrollmentRefused({ refusals: [{ code: 'invalid_request', detail }] }), 'cause', {
    enumerable: false,
    value: cause,
  });
const refuseAll = (refusals: readonly SymmyRouteEnrollmentRefusal[]) => {
  const [first, ...rest] = refusals;
  return first === undefined
    ? Effect.void
    : Effect.fail(new SymmyRouteEnrollmentRefused({ refusals: [first, ...rest] }));
};

/** Only these receiver declarations may add authority, at exactly these scopes. */
const gtinDeclarations = [
  { companyScoped: false, declarationKey: 'commerce.catalog.gtin.confirm' },
  { companyScoped: true, declarationKey: 'commerce.catalog.gtin-current.read' },
  { companyScoped: false, declarationKey: 'commerce.catalog.confirm-gtin-recovery.read' },
] as const;
const registeredCallsByDeclaration = new Map(
  symmyIntegrationRegisteredWorkloadCalls.map((call) => [call.declarationKey, call]),
);
/** Validate installed calls even when their workloads already exist and disappear from the additive difference. */
const validateGtinCalls = Effect.fn('SymmyVariantGtinFeature.validateCalls')(function* validateCalls(
  contracts: readonly SymmyRouteContract[],
) {
  const owners = contracts.filter((contract) => contract.manifest.module.id === 'integration.symmy');
  const [owner] = owners;
  if (owners.length !== 1 || owner === undefined) {
    return yield* refuse('The current Symmy GTIN caller is not uniquely installed', 'call_not_declared');
  }
  return yield* Effect.forEach(
    gtinDeclarations,
    Effect.fn('SymmyVariantGtinFeature.installedCall')(function* installedCall({
      declarationKey,
    }: (typeof gtinDeclarations)[number]) {
      const expected = registeredCallsByDeclaration.get(declarationKey);
      const installed = (owner.manifest.registeredWorkloadCalls ?? []).filter(
        (call) => call.declarationKey === declarationKey,
      );
      const [actual] = installed;
      if (
        expected === undefined ||
        installed.length !== 1 ||
        actual === undefined ||
        !isDeepStrictEqual(actual, expected)
      ) {
        return yield* refuse(
          'An installed GTIN call differs from its exact declared operation, workload or scope',
          'call_not_declared',
        );
      }
      const receivers = contracts.filter(
        (contract) =>
          contract.deployment.appId === expected.audience && contract.manifest.module.id === 'commerce.catalog',
      );
      const [receiver] = receivers;
      if (receivers.length !== 1 || registeredWorkloadCallReceiverIssue(expected, receiver) !== undefined) {
        return yield* refuse(
          'An installed GTIN receiver does not publish its exact designated workload and scope',
          'operation_not_published',
        );
      }
      return yield* Effect.void;
    }),
    { concurrency: 1 },
  );
});
const requirementKeys = (bindings: readonly SymmyRequiredBinding[]) =>
  new Set(
    bindings.flatMap((binding) =>
      binding.workloads.map((workload) => `${binding.identity}|${workload}|${String(binding.companyScoped)}`),
    ),
  );

/** Compare workload and scope, not presentation-purpose strings. Nothing else may be added or removed. */
export const symmyVariantGtinBindingDelta = Effect.fn('SymmyVariantGtinFeature.bindingDelta')(function* bindingDelta(
  before: readonly SymmyRequiredBinding[],
  after: readonly SymmyRequiredBinding[],
) {
  const oldKeys = requirementKeys(before);
  const newKeys = requirementKeys(after);
  if ([...oldKeys].some((key) => !newKeys.has(key))) {
    return yield* refuse('A GTIN feature cannot remove or rescope current authority');
  }
  const declarations = gtinDeclarations.map(({ companyScoped, declarationKey }) => ({
    call: registeredCallsByDeclaration.get(declarationKey),
    companyScoped,
  }));
  const allowed = new Set(
    declarations.flatMap(({ call, companyScoped }) =>
      call === undefined
        ? []
        : [
            `executor|${call.workloadKey}|${String(companyScoped)}`,
            ...(call.declarationKey === 'commerce.catalog.confirm-gtin-recovery.read'
              ? []
              : [`integration|${call.workloadKey}|false`]),
          ],
    ),
  );
  if (
    declarations.some(({ call }) => call === undefined) ||
    [...newKeys].some((key) => !oldKeys.has(key) && !allowed.has(key))
  ) {
    return yield* refuse('The installed GTIN feature requires authority outside its three declared receiver workloads');
  }
  return after.flatMap<SymmyRequiredBinding>((binding) => {
    const [first, ...rest] = binding.workloads.filter(
      (workload) => !oldKeys.has(`${binding.identity}|${workload}|${String(binding.companyScoped)}`),
    );
    return binding.identity === 'executor' && first !== undefined ? [{ ...binding, workloads: [first, ...rest] }] : [];
  });
});

/** The exact current physical selector and token are prerequisites, even for an already-enabled route. */
const currentConfiguration = Effect.fn('SymmyVariantGtinFeature.currentConfiguration')(function* currentConfiguration(
  current: RouteRow,
  reference: SymmyRouteReference,
  expectedChangeToken: number,
) {
  if (
    !current.active ||
    current.routeKey !== 'productsBatch' ||
    reference.routeKey !== 'productsBatch' ||
    current.routeId !== reference.routeId ||
    current.tenantId !== reference.tenantId ||
    current.principalId !== reference.principalId ||
    current.legalEntityId === null ||
    current.legalEntityId !== reference.legalEntityId ||
    current.routeCode !== null ||
    reference.routeCode !== undefined
  ) {
    return yield* refuse(
      'The exact active company Product route is not enrolled for this integration principal',
      'route_not_enrolled',
    );
  }
  if (current.changeToken !== expectedChangeToken) {
    return yield* refuse('The route change token is no longer current', 'change_token_not_current');
  }
  if (current.fixturePlan === null) {
    return yield* refuse('The current route has no configuration');
  }
  // The database column is JSONB. Validate its native shape, but never substitute a decoder's stripped projection.
  yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)(current.fixturePlan).pipe(
    Effect.mapError(schemaFailure('The current route configuration is invalid')),
  );
  return current.fixturePlan;
});

const variantTemplate = Effect.fn('SymmyVariantGtinFeature.variantTemplate')(function* variantTemplate(
  raw: SymmyFixtureExecutionPlan,
) {
  const products = raw.items.filter(
    (item) =>
      item.source.entityKind === 'PRODUCT' &&
      item.effects.some((effect) => sameOperation(effect.operation, createProductOperation)),
  );
  const variants = raw.items.filter((item) => item.source.entityKind === 'VARIANT');
  const [product] = products;
  const [variant] = variants;
  if (
    products.length !== 1 ||
    product === undefined ||
    variants.length !== 1 ||
    variant === undefined ||
    raw.items.some(
      (item) =>
        item.source.issuerId !== product.source.issuerId ||
        item.source.sourceNamespace !== product.source.sourceNamespace,
    )
  ) {
    return yield* refuse(
      'GTIN requires one unambiguous native Product creation and one Variant template of the same source',
      'source_identity_mixed',
    );
  }
  return variant;
});

/** The finite shared admission policy is insufficient without the exact current published owner carrier. */
const admissionBinding = Effect.fn('SymmyVariantGtinFeature.admissionBinding')(function* admissionBinding(
  admitted: AdmissionOperation,
  owner: SymmyRouteContract | undefined,
) {
  const publications = [
    ...(owner?.manifest.publicSurface.actions ?? []).flatMap((action) =>
      sameOperation(
        {
          entrypointKey: action.entrypoint.entrypointKey,
          moduleId: admitted.moduleId,
          schemaVersion: action.schemaVersion,
        },
        admitted,
      )
        ? [
            {
              companyAllowed:
                !admitted.requiresCompany ||
                action.legalEntityScope === 'required' ||
                action.legalEntityScope === 'optional',
              entrypoint: action.entrypoint,
              workloads: action.accessWorkload?.workloads ?? [],
            },
          ]
        : [],
    ),
    ...(owner?.manifest.publicSurface.operationContracts ?? []).flatMap((operation) =>
      sameOperation(
        {
          entrypointKey: operation.entrypoint.entrypointKey,
          moduleId: admitted.moduleId,
          schemaVersion: operation.schemaVersion,
        },
        admitted,
      )
        ? [
            {
              companyAllowed: true,
              entrypoint: operation.entrypoint,
              workloads: operation.workloadCarrier?.workloads ?? [],
            },
          ]
        : [],
    ),
  ];
  if (
    publications.length === 0 ||
    publications.some(
      (publication) =>
        !Schema.is(Schema.Struct({ access: Schema.Literal(admitted.access) }))(publication.entrypoint) ||
        !publication.companyAllowed ||
        publication.workloads.length === 0,
    )
  ) {
    return yield* refuse(
      'A retained admission owner operation lacks its exact published access and workload carrier',
      'operation_not_published',
    );
  }
  const [first, ...rest] = [...new Set(publications.flatMap((publication) => publication.workloads))];
  if (first === undefined) {
    return yield* refuse('A retained admission owner operation has no carrier', 'operation_not_published');
  }
  const binding: SymmyRequiredBinding = {
    companyScoped: admitted.requiresCompany,
    identity: 'integration',
    purpose: `${admitted.entrypointKey}@${admitted.schemaVersion}`,
    workloads: [first, ...rest],
  };
  return binding;
});

const retainedAdmission = Effect.fn('SymmyVariantGtinFeature.retainedAdmission')(function* retainedAdmission(
  raw: SymmyFixtureExecutionPlan,
  inventory: SymmyRouteInventory,
  contracts: readonly SymmyRouteContract[],
) {
  const byModule = new Map(contracts.map((contract) => [contract.manifest.module.id, contract]));
  const admittedByEntrypoint = new Map<string, AdmissionOperation>(
    symmyAdmissionOwnerOperations.flatMap((operation) =>
      operation.routeKey === 'productsBatch' ? [[operation.entrypointKey, operation] as const] : [],
    ),
  );
  const initial: RetainedAdmissionAuthority = {
    bindings: [],
    moduleKeys: new Set<string>(),
  };
  return yield* Effect.reduce(
    raw.items.flatMap((item) => item.effects.map((effect) => ({ effect, item }))),
    () => initial,
    Effect.fn('SymmyVariantGtinFeature.retainedEffect')(function* retainedEffect(
      state: typeof initial,
      { effect, item }: { readonly effect: Item['effects'][number]; readonly item: Item },
    ) {
      if (effect.intent !== undefined || effect.originalTarget !== undefined) {
        return yield* refuse(
          'A feature route enrolls operations only, never executable intents or targets',
          'owner_intent_enrolled',
        );
      }
      if (inventory.operations.some((operation) => sameOperation(operation, effect.operation))) {
        return state;
      }
      const admitted = admittedByEntrypoint.get(effect.operation.entrypointKey);
      if (
        admitted === undefined ||
        item.source.entityKind !== 'PRODUCT' ||
        !sameOperation(admitted, effect.operation)
      ) {
        return yield* refuse(
          'A retained operation is neither native nor admitted by the shared gateway policy',
          'operation_not_in_route_inventory',
        );
      }
      const binding = yield* admissionBinding(admitted, byModule.get(admitted.moduleId));
      return { bindings: [...state.bindings, binding], moduleKeys: new Set([...state.moduleKeys, admitted.moduleId]) };
    }),
  );
});

/** Validate bounds, parse only the new branded effect, then append to the original JSON. */
const appendGtin = Effect.fn('SymmyVariantGtinFeature.append')(function* append(
  raw: SymmyFixtureExecutionPlan,
  variant: Item,
  currentRevision: string,
  nextRevision: string,
) {
  const gtins = raw.items.flatMap((item) =>
    item.effects.flatMap((effect) =>
      effect.operation.entrypointKey === confirmGtinOperation.entrypointKey ? [{ effect, item }] : [],
    ),
  );
  if (
    gtins.length > 1 ||
    gtins.some(({ effect, item }) => item !== variant || !sameOperation(effect.operation, confirmGtinOperation))
  ) {
    return yield* refuse(
      'GTIN enrollment must be unique, on the Variant template, at exactly the native operation version',
      'operation_entity_kind_mismatch',
    );
  }
  if (gtins.length === 1) {
    return { changed: false, configuration: raw };
  }
  if (currentRevision === nextRevision) {
    return yield* refuse('A GTIN addition names a new physical route revision', 'revision_not_advanced');
  }
  if (raw.sourceRouteRevision === undefined) {
    return yield* refuse(
      'Changing the physical revision would change the effective logical source revision',
      'source_identity_differs_from_counterpart',
    );
  }
  const used = new Set(variant.effects.map((effect) => String(effect.effectKey)));
  const effectKey = Array.from({ length: 33 }, (_, index) =>
    index === 0 ? 'source-variant-gtin' : `source-variant-gtin-${String(index)}`,
  ).find((key) => !used.has(key));
  if (effectKey === undefined) {
    return yield* refuse('The Variant has no unused GTIN effect key');
  }
  const validated = yield* Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
    ...raw,
    items: raw.items.map((item) =>
      item === variant ? { ...item, effects: [...item.effects, { effectKey, operation: confirmGtinOperation }] } : item,
    ),
  }).pipe(Effect.mapError(schemaFailure('The appended GTIN operation exceeds native plan bounds')));
  const added = validated.items.find((item) => item.itemKey === variant.itemKey)?.effects.at(-1);
  if (added === undefined) {
    return yield* refuse('The validated GTIN addition is missing');
  }
  const patch = (item: Item) => (item === variant ? { ...item, effects: [...item.effects, added] } : item);
  const configuration: SymmyFixtureExecutionPlan = {
    ...raw,
    items: [patch(raw.items[0]), ...raw.items.slice(1).map(patch)],
  };
  const inverse = {
    ...configuration,
    items: configuration.items.map((item, index) =>
      raw.items[index] === variant ? { ...item, effects: item.effects.slice(0, -1) } : item,
    ),
  };
  if (!isDeepStrictEqual(inverse, raw)) {
    return yield* refuse('The feature changes more than its single appended operation');
  }
  return { changed: true, configuration };
});

const nativeProjection = (configuration: SymmyFixtureExecutionPlan, inventory: SymmyRouteInventory) =>
  Schema.decodeUnknownEffect(SymmyFixtureExecutionPlanSchema)({
    ...configuration,
    items: configuration.items.flatMap((item) => {
      const effects = item.effects.filter((effect) =>
        inventory.operations.some((operation) => sameOperation(operation, effect.operation)),
      );
      return effects.length > 0 || (item.unsupportedBranches?.length ?? 0) > 0 ? [{ ...item, effects }] : [];
    }),
  }).pipe(Effect.mapError(schemaFailure('The retained native projection is invalid')));

const featureBindingPlan = (
  configuration: SymmyFixtureExecutionPlan,
  inventory: SymmyRouteInventory,
  contracts: readonly SymmyRouteContract[],
  admission: Effect.Success<ReturnType<typeof retainedAdmission>>,
) => {
  const native = deriveSymmyRouteBindings({
    companyScoped: true,
    contracts,
    enrolled: symmyEnrolledInventory(inventory, configuration),
    inventory,
  });
  return {
    ...native,
    bindings: [...native.bindings, ...admission.bindings],
    moduleKeys: [...new Set([...native.moduleKeys, ...admission.moduleKeys])].toSorted(),
  };
};

/** Pure preparation: no audit record, caller configuration or template substitutes for current native authority. */
export const prepareSymmyVariantGtinFeature = Effect.fn('SymmyVariantGtinFeature.prepare')(function* prepare(input: {
  readonly contracts: readonly SymmyRouteContract[];
  readonly current: RouteRow;
  readonly expectedChangeToken: number;
  readonly nextRouteRevision: string;
  readonly reference: SymmyRouteReference;
}) {
  const { contracts, current, expectedChangeToken, nextRouteRevision, reference } = input;
  const raw = yield* currentConfiguration(current, reference, expectedChangeToken);
  const found = symmyRouteInventoryOf('productsBatch');
  if (Option.isNone(found)) {
    return yield* refuse('The native Product inventory is unavailable', 'route_not_inventoried');
  }
  const inventory = found.value;
  yield* validateGtinCalls(contracts);
  const [variant, admission] = yield* Effect.all([variantTemplate(raw), retainedAdmission(raw, inventory, contracts)], {
    concurrency: 1,
  });
  const { changed, configuration } = yield* appendGtin(raw, variant, current.routeRevision, nextRouteRevision);
  const decoded = yield* Schema.decodeUnknownEffect(SymmyRouteEnrollmentRequestSchema)({
    ...reference,
    configuration,
    lifecyclePolicy: current.lifecyclePolicy,
    mappingVersion: current.mappingVersion,
    routeRevision: changed ? nextRouteRevision : current.routeRevision,
  }).pipe(Effect.mapError(schemaFailure('The current route and requested revision do not form a native enrollment')));
  const request = { ...decoded, configuration };
  const beforeRequest = {
    ...request,
    configuration: yield* nativeProjection(raw, inventory),
    routeRevision: current.routeRevision,
  };
  const afterRequest = { ...request, configuration: yield* nativeProjection(configuration, inventory) };
  yield* refuseAll(symmyRouteRequestRefusals(beforeRequest, inventory));
  yield* refuseAll(symmyRouteRequestRefusals(afterRequest, inventory));
  const beforePlan = featureBindingPlan(raw, inventory, contracts, admission);
  const afterPlan = featureBindingPlan(configuration, inventory, contracts, admission);
  yield* refuseAll([...beforePlan.refusals, ...afterPlan.refusals]);
  for (const { companyScoped, declarationKey } of gtinDeclarations) {
    const expected = registeredCallsByDeclaration.get(declarationKey);
    const designated = afterPlan.bindings.filter(
      (binding) =>
        binding.identity === 'executor' && expected !== undefined && binding.workloads.includes(expected.workloadKey),
    );
    if (designated.length !== 1 || designated[0]?.companyScoped !== companyScoped) {
      return yield* refuse(
        'Every installed GTIN receiver must retain its designated workload and scope',
        'call_not_declared',
      );
    }
  }
  const executorDelta = yield* symmyVariantGtinBindingDelta(beforePlan.bindings, afterPlan.bindings);
  return { afterPlan, beforeConfiguration: raw, beforePlan, changed, configuration, executorDelta, inventory, request };
});
