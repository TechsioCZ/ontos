import { ActionAlreadyCommitted, ActionPermissionDenied } from '@app/core-runtime';
import { bindActionTestServices, makeActionTestHarness } from '@app/core-runtime/testing/actions';
import { NodeCrypto } from '@effect/platform-node';
import { Effect, Option, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  ManageSymmyRoutesPayloadSchema,
  ManageSymmyRoutesRejected,
  SymmyExecutorWorkloadKeySchema,
} from '../../shared/actions/manage-symmy-routes.ts';
import type { ManageSymmyRoutesPayload } from '../../shared/actions/manage-symmy-routes.ts';
import { manageSymmyRoutesAction } from '../../src/actions/manage-symmy-routes.action.ts';
import type { manageSymmyRoutesServices } from '../../src/actions/manage-symmy-routes.action.ts';
import { SymmyRouteEnrollmentRefused } from '../../src/ops/symmy-route-enrollment-refused.ts';
import { symmyRuntimePrerequisites } from '../../src/ops/symmy-route-enrollment.ts';
import { symmyManagedRouteId, symmyManagedSourceRouteId } from '../../src/ops/symmy-route-templates.ts';
import { symmyIntegrationRegistration } from '../../vertical.registration.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const adminPrincipalId = '33333333-3333-4333-8333-333333333333';
const integrationPrincipalId = '44444444-4444-4444-8444-444444444444';
const source = { issuerId: 'symmy-akros', sourceNamespace: 'akros-erp' };
const workloadKeyOf = (workloadKey: string) => SymmyExecutorWorkloadKeySchema.make(workloadKey);

type Services = Effect.Success<ReturnType<typeof manageSymmyRoutesServices>>;
type EnableInput = Parameters<Services['enable']>[0];
type DisableInput = Parameters<Services['disable']>[0];
type FeatureInput = Parameters<Services['enableVariantGtin']>[0];

const principal = {
  authBindingId: '55555555-5555-4555-8555-555555555555',
  authContextRef: 'better-auth-session:symmy-routes',
  authMethod: 'session' as const,
  legalEntityId,
  principalId: adminPrincipalId,
  tenantId,
};
const payload = Schema.decodeUnknownSync(ManageSymmyRoutesPayloadSchema)({
  changes: [
    {
      kind: 'enable',
      routeKey: 'priceLists',
      settings: { priceReadSource: { ownerModuleId: 'external.symmy', sourceSystemRef: 'symmy-akros' }, source },
    },
    { kind: 'enable', routeKey: 'productsBatch', settings: { retentionDays: 30, source } },
    { expectedChangeToken: 7, kind: 'disable', routeKey: 'adminRegions' },
  ],
  integrationPrincipalId,
  reason: 'Connect Symmy to the company',
});

/** Store stand-ins that record what the Action asks of them and answer as an applied change. */
const recordingServices = () => {
  const enabled: EnableInput[] = [];
  const disabled: DisableInput[] = [];
  const features: FeatureInput[] = [];
  const steps: string[] = [];
  const services: Services = {
    disable: (input) => {
      disabled.push(input);
      steps.push(`disable ${input.reference.routeKey}`);
      return Effect.succeed({
        changeToken: input.expectedChangeToken + 1,
        executors: [],
        executorWorkloads: [],
        outcome: 'deactivated' as const,
        requiredBindings: [],
        routeId: input.reference.routeId,
        routeKey: input.reference.routeKey,
        sourcePeers: [],
      });
    },
    enable: (input) => {
      enabled.push(input);
      steps.push(`enable ${input.request.routeKey}`);
      const [first, ...rest] = symmyRuntimePrerequisites(input.request);
      const receipt = {
        changeToken: enabled.length,
        executors: [],
        // The products route's write workload is the one the executor did not hold yet.
        executorWorkloads:
          input.request.routeKey === 'productsBatch' && input.request.legalEntityId !== undefined
            ? [
                {
                  change: 'granted' as const,
                  legalEntityId: input.request.legalEntityId,
                  workloadKey: workloadKeyOf('catalog.write'),
                },
              ]
            : [],
        outcome: 'enrolled' as const,
        requiredBindings: [],
        routeId: input.request.routeId,
        routeKey: input.request.routeKey,
        sourcePeers: [],
      };
      return Effect.succeed(
        first === undefined ? receipt : { ...receipt, runtimePrerequisites: [first, ...rest] as const },
      );
    },
    enableVariantGtin: (input) => {
      features.push(input);
      steps.push('enable variant GTIN');
      return Effect.succeed({
        changeToken: input.expectedChangeToken + 1,
        executors: [],
        executorWorkloads: [],
        outcome: 'replaced' as const,
        requiredBindings: [],
        routeId: input.reference.routeId,
        routeKey: input.reference.routeKey,
        sourcePeers: [],
      });
    },
    lockExecutorWorkloads: () =>
      Effect.sync(() => {
        steps.push('lock executor workloads');
      }),
    withdrawExecutorWorkloads: (attribution) =>
      Effect.sync(() => {
        steps.push(`withdraw executor workloads (${attribution.reason})`);
        return [{ change: 'withdrawn' as const, workloadKey: workloadKeyOf('region.read') }];
      }),
  };
  return { disabled, enabled, features, services, steps };
};

const run = (
  access: 'allowed' | 'denied',
  services: Services,
  key: string,
  input: ManageSymmyRoutesPayload = payload,
) =>
  Effect.gen(function* runManageSymmyRoutes() {
    const harness = yield* makeActionTestHarness({
      access,
      ownerRegistration: symmyIntegrationRegistration,
      services: [bindActionTestServices(manageSymmyRoutesAction, services)],
    });
    const outcome = yield* harness.runtime
      .runAction({
        payload: input,
        principal,
        registration: manageSymmyRoutesAction,
        transport: { correlationId: `symmy-routes-${key}`, idempotencyKey: `symmy-routes-${key}` },
      })
      .pipe(Effect.result);
    return { harness, outcome };
  });

describe('integration.symmy.manage-symmy-routes', () => {
  it('is a critical, protected administrator capability of the selected company with an idempotency key', () => {
    const { descriptor } = manageSymmyRoutesAction;
    expect(descriptor.accessDeclaration).toMatchObject({
      key: 'integration.symmy.symmy-routes.manage',
      kind: 'admin',
      risk: 'critical',
    });
    expect(descriptor.entrypoint.authorization).toEqual({ kind: 'protected' });
    expect(descriptor.legalEntityScope).toBe('required');
    expect(descriptor.idempotency).toBe('required');
  });

  it.layer(NodeCrypto.layer)((suite) => {
    suite.effect('refuses a principal without the Symmy route permission before any route is read or written', () =>
      Effect.gen(function* nonAdministrator() {
        const { disabled, enabled, services } = recordingServices();
        const { harness, outcome } = yield* run('denied', services, 'denied');
        expect(Result.isFailure(outcome) && Schema.is(ActionPermissionDenied)(outcome.failure)).toBe(true);
        expect(harness.snapshot().permissionDenials).toHaveLength(1);
        expect(harness.snapshot().stages).not.toContain('handler_executed');
        expect(enabled).toHaveLength(0);
        expect(disabled).toHaveLength(0);
      }),
    );

    suite.effect('enrolls every route in the caller Tenant and company, with its retention and price read source', () =>
      Effect.gen(function* administrator() {
        const { disabled, enabled, services, steps } = recordingServices();
        const { outcome } = yield* run('allowed', services, 'allowed');
        expect(Result.isSuccess(outcome)).toBe(true);
        // The executor lock comes before every route's enrollment lock; what a disabled route alone needed is withdrawn
        // once, after every change.
        expect(steps).toEqual([
          'lock executor workloads',
          'enable priceLists',
          'enable productsBatch',
          'disable adminRegions',
          'withdraw executor workloads (Connect Symmy to the company)',
        ]);
        expect(Result.isSuccess(outcome) ? outcome.success : undefined).toMatchObject({
          executorWorkloads: [
            { change: 'granted', legalEntityId, workloadKey: 'catalog.write' },
            { change: 'withdrawn', workloadKey: 'region.read' },
          ],
        });
        const scope = { legalEntityId, principalId: integrationPrincipalId, tenantId };
        expect(enabled.map(({ request }) => [request.tenantId, request.legalEntityId, request.principalId])).toEqual([
          [tenantId, legalEntityId, integrationPrincipalId],
          [tenantId, legalEntityId, integrationPrincipalId],
        ]);
        const [lists, products] = enabled;
        expect(lists?.change).toEqual({ kind: 'enroll' });
        expect(Option.getOrUndefined(lists?.priceReadSource ?? Option.none())).toEqual({
          ownerModuleId: 'external.symmy',
          sourceSystemRef: 'symmy-akros',
        });
        expect(Option.isNone(lists?.retentionPolicy ?? Option.none())).toBe(true);
        expect(products?.request.lifecyclePolicy).toEqual({ policyId: 'symmy-productsBatch', revision: '30d' });
        const policy = Option.getOrUndefined(products?.retentionPolicy ?? Option.none());
        expect(policy).toMatchObject({
          governanceLegalEntityId: legalEntityId,
          retentionMs: 30 * 86_400_000,
          routeId: products?.request.routeId,
          tenantId,
        });
        expect(disabled).toEqual([
          expect.objectContaining({
            expectedChangeToken: 7,
            reference: expect.objectContaining({
              legalEntityId,
              routeId: symmyManagedRouteId(scope, 'adminRegions'),
              tenantId,
            }),
          }),
        ]);
        expect(disabled[0]?.attribution.operatorRef.startsWith(`${adminPrincipalId}@`)).toBe(true);
      }),
    );

    suite.effect('reports the unchecked TAX handover for the logical customer source, not the physical route', () =>
      Effect.gen(function* customerVat() {
        const scope = { legalEntityId, principalId: integrationPrincipalId, tenantId };
        const input = yield* Schema.decodeUnknownEffect(ManageSymmyRoutesPayloadSchema)({
          changes: [{ kind: 'enable', routeKey: 'customersBatch', settings: { retentionDays: 30, source } }],
          integrationPrincipalId,
          reason: 'Enable customer imports',
        });
        const { outcome } = yield* run('allowed', recordingServices().services, 'customer-vat', input);
        expect(Result.isSuccess(outcome) ? outcome.success.routes : undefined).toMatchObject([
          {
            routeId: symmyManagedRouteId(scope, 'customersBatch'),
            runtimePrerequisites: [
              {
                checked: 'not_checked',
                configuration: 'ONTOS_TAX_BUYER_VAT_STATUS_SOURCES',
                runtime: 'tax',
                sourceRouteId: symmyManagedSourceRouteId(scope, 'customersBatch'),
              },
            ],
          },
        ]);
      }),
    );

    suite.effect(
      'adds a standalone feature to the named physical route without template enable or tenant withdrawal',
      () =>
        Effect.gen(function* standaloneFeature() {
          const recorded = recordingServices();
          const input = yield* Schema.decodeUnknownEffect(ManageSymmyRoutesPayloadSchema)({
            changes: [
              {
                expectedChangeToken: 99,
                kind: 'enable-variant-gtin',
                nextRouteRevision: 'v6',
                routeId: '66666666-6666-4666-8666-666666666666',
                routeKey: 'productsBatch',
              },
            ],
            integrationPrincipalId,
            reason: 'Reviewed native GTIN addition',
          });
          const { harness, outcome } = yield* run('allowed', recorded.services, 'gtin-feature', input);
          expect(Result.isSuccess(outcome)).toBe(true);
          expect(recorded.steps).toEqual(['lock executor workloads', 'enable variant GTIN']);
          expect(recorded.enabled).toHaveLength(0);
          expect(recorded.disabled).toHaveLength(0);
          expect(recorded.features).toEqual([
            expect.objectContaining({
              expectedChangeToken: 99,
              nextRouteRevision: 'v6',
              reference: {
                legalEntityId,
                principalId: integrationPrincipalId,
                routeId: '66666666-6666-4666-8666-666666666666',
                routeKey: 'productsBatch',
                tenantId,
              },
            }),
          ]);
          const replay = yield* harness.runtime
            .runAction({
              payload: input,
              principal,
              registration: manageSymmyRoutesAction,
              transport: { correlationId: 'symmy-routes-gtin-feature', idempotencyKey: 'symmy-routes-gtin-feature' },
            })
            .pipe(Effect.result);
          // Without savedReply, normal Core replay stops at the committed receipt, before this handler runs again.
          expect(Result.isFailure(replay) && Schema.is(ActionAlreadyCommitted)(replay.failure)).toBe(true);
          expect(recorded.features).toHaveLength(1);
        }),
    );

    suite.effect('answers the refusals of every change at once, with the workloads still to grant', () =>
      Effect.gen(function* everyRefusal() {
        const { services } = recordingServices();
        const { outcome } = yield* run(
          'allowed',
          {
            ...services,
            enable: ({ request }) =>
              Effect.fail(
                new SymmyRouteEnrollmentRefused({
                  refusals: [
                    {
                      code: 'integration_binding_missing',
                      detail: `${request.routeKey} needs its workload`,
                      workloads: [`integration.symmy-${request.routeKey}`],
                    },
                  ],
                }),
              ),
          },
          'every-refusal',
        );
        const failure = Result.isFailure(outcome) ? outcome.failure : undefined;
        expect(Schema.is(ManageSymmyRoutesRejected)(failure)).toBe(true);
        expect(failure).toMatchObject({
          refusals: [
            { code: 'integration_binding_missing', workloads: ['integration.symmy-priceLists'] },
            { code: 'integration_binding_missing', workloads: ['integration.symmy-productsBatch'] },
          ],
        });
      }),
    );

    suite.effect('answers every refusal of the enrollment and commits nothing', () =>
      Effect.gen(function* refusedChange() {
        const { services } = recordingServices();
        const { harness, outcome } = yield* run(
          'allowed',
          {
            ...services,
            enable: () =>
              Effect.fail(
                new SymmyRouteEnrollmentRefused({
                  refusals: [
                    { code: 'integration_principal_not_active', detail: 'The integration principal is not_found' },
                  ],
                }),
              ),
          },
          'refused',
        );
        const failure = Result.isFailure(outcome) ? outcome.failure : undefined;
        expect(Schema.is(ManageSymmyRoutesRejected)(failure)).toBe(true);
        expect(failure).toMatchObject({
          code: 'route_enrollment_refused',
          // Both enables are refused; the disable after them is decided too and rolled back with them.
          refusals: [{ code: 'integration_principal_not_active' }, { code: 'integration_principal_not_active' }],
        });
        expect(harness.snapshot().committed).toHaveLength(0);
      }),
    );
  });
});
