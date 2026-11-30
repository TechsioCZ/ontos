import { NodeCrypto, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { GatewayContextResponseSchema } from '../../../../packages/shared-contracts/src/gateway-context.ts';
import {
  CreateApplicabilityBindingResultSchema,
  CreateRuleResultSchema,
  CreateRuleRevisionResultSchema,
  EndApplicabilityBindingResultSchema,
  ReplaceApplicabilityBindingResultSchema,
  RetireRuleResultSchema,
} from '../../../../verticals/assortment/shared/actions/policy-administration.ts';
import { AssortmentConfigurationResponseSchema } from '../../../../verticals/assortment/shared/domain/governed-read-contracts.ts';
import { makeCommerceExternalIdentityDeployment } from '../../api/auth/commerce-external-identity-deployment.ts';
import { makeAuthDatabase } from '../../api/auth/db/client.ts';
import { makeGatewayIssuerLayer } from '../../api/auth/gateway-issuer.ts';
import { makeShellAuthenticationApiRuntime } from '../../api/index.ts';
import { makeInstalledModuleCatalogLoader } from '../../api/modules/installed-module-catalog.ts';
import { makeCompositionSnapshot } from '../fixtures/application-composition.ts';
import { templateDatabaseLayer, withAccessAdminCase } from '../support/access-admin-real-gate-fixture.ts';
import { seedCatalogProducts } from '../support/commerce-storefront-products.ts';
import {
  diagnostics,
  expectProblem,
  expectProducts,
  makeWorld,
  productRequests,
  send,
  uuid,
} from '../support/commerce-storefront-world.ts';
import type { World } from '../support/commerce-storefront-world.ts';
import { makeAuthenticationServiceDouble } from '../support/impersonation-service-doubles.ts';

/*
 * Staff management of shop-wide Assortment visibility, end to end (#628, #700, #701): one staff person holding only the
 * policy roles, their own API key, gateway contexts of the production Shell, its module transport, and the real
 * Assortment and Catalog processes. Nothing but those commands writes a policy row. After each step the storefront's
 * anonymous Product list is what proves the effect.
 */

const tenantCommands = [
  'commerce.assortment.rule.create',
  'commerce.assortment.rule-revision.create',
  'commerce.assortment.rule.retire',
];
const catalogProofs = [
  'commerce.catalog.assortment-product-classification-batch-v1.read',
  'commerce.catalog.assortment-category-existence-v1.read',
];
const companyCommands = [
  'commerce.assortment.applicability-binding.create',
  'commerce.assortment.applicability-binding.end',
  'commerce.assortment.applicability-binding.replace',
  'commerce.assortment.applicability-binding.customer-subject',
  'commerce.assortment.applicability-binding.policy-detail',
  'commerce.assortment.applicability-binding-replacement.customer-subject',
  'commerce.assortment.applicability-binding-replacement.policy-detail',
  'commerce.assortment.configuration.read',
];

const ContextSchema = Schema.fromJsonString(GatewayContextResponseSchema);
const RuleSchema = Schema.fromJsonString(Schema.toEncoded(CreateRuleResultSchema));
const RevisionSchema = Schema.fromJsonString(Schema.toEncoded(CreateRuleRevisionResultSchema));
const BindingSchema = Schema.fromJsonString(Schema.toEncoded(CreateApplicabilityBindingResultSchema));
const EndedSchema = Schema.fromJsonString(Schema.toEncoded(EndApplicabilityBindingResultSchema));
const ReplacedSchema = Schema.fromJsonString(Schema.toEncoded(ReplaceApplicabilityBindingResultSchema));
const RetiredSchema = Schema.fromJsonString(Schema.toEncoded(RetireRuleResultSchema));
const ConfigurationSchema = Schema.fromJsonString(AssortmentConfigurationResponseSchema);
const RefusalSchema = Schema.fromJsonString(Schema.Struct({ code: Schema.optionalKey(Schema.String) }));

/** The references staff keep from what each command answers, exactly as they send them back. */
type RuleRef = (typeof RuleSchema.Type)['stableRuleRef'];
type RevisionRef = (typeof RevisionSchema.Type)['ruleRevisionRef'];
type BindingRef = (typeof BindingSchema.Type)['applicabilityBindingRef'];

type Selector =
  | { readonly kind: 'ALL' }
  | { readonly categoryId: string; readonly kind: 'CATEGORY' }
  | { readonly kind: 'PRODUCT'; readonly productId: string };

const attribution = { provenanceRef: 'staff:visibility-e2e', reason: 'Staff visibility end-to-end proof' };

/** The database clock now: never later than the operation time of the command that states it afterwards. */
const databaseNow = (world: World) =>
  world.accessCase.admin
    .unsafe<{ readonly at: string }>(
      `select to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at`,
    )
    .pipe(
      Effect.map(([row]) => row?.at ?? ''),
      Effect.orDie,
    );

/** The staff person's HTTP requests, exactly as the runbook states them. */
const staffRequests = (world: World, secret: string) => {
  const catalogRef = (resourceType: string, resourceId: string) => ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType,
    tenantId: world.tenantA,
  });
  const selectorOf = (selector: Selector) => {
    if (selector.kind === 'ALL') {
      return { kind: selector.kind };
    }
    return selector.kind === 'PRODUCT'
      ? { kind: selector.kind, productRef: catalogRef('commerce.catalog.product', selector.productId) }
      : { categoryRef: catalogRef('commerce.catalog.product-category', selector.categoryId), kind: selector.kind };
  };
  const scopeOf = (company: string) => ({
    channelRef: {
      moduleId: 'commerce.channel',
      resourceId: 'B2C',
      resourceType: 'commerce.channel.channel',
      tenantId: world.tenantA,
    },
    sellingLegalEntityRef: {
      moduleId: 'core.identity',
      resourceId: company,
      resourceType: 'core.identity.legal-entity',
      tenantId: world.tenantA,
    },
  });

  /** One gateway context for the next request, without a company for Rule commands, then the request itself. */
  const post = Effect.fn('StaffVisibility.post')(function* post(
    path: string,
    body: Schema.JsonObject,
    company: string | undefined,
  ) {
    const context = yield* send(`${world.shellOrigin}/shell-super-app-api/auth/api-key/gateway-context`, {
      body: JSON.stringify({
        audience: 'assortment',
        compositionRevision: world.compositionRevision,
        ...(company !== undefined && { legalEntityId: company }),
      }),
      headers: { 'content-type': 'application/json', 'x-api-key': secret },
      method: 'POST',
    });
    if (context.status !== 200) {
      return context;
    }
    const { apiBaseUrl, compositionRevision, token } = Schema.decodeUnknownSync(ContextSchema)(context.text);
    return yield* send(`${world.shellOrigin}${apiBaseUrl}${path}`, {
      body: JSON.stringify(body),
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'idempotency-key': yield* uuid,
        'x-correlation-id': 'd24-staff',
        'x-ontos-composition-revision': compositionRevision,
      },
      method: 'POST',
    });
  });
  const command = (name: string, body: Schema.JsonObject, company?: string) =>
    post(`/assortment/actions/${name}`, body, company);

  const createRule = (effect: 'ALLOW' | 'DENY', selector: Selector) =>
    uuid.pipe(
      Effect.flatMap((id) =>
        command('create-rule', {
          ...attribution,
          effect,
          purpose: 'VISIBILITY',
          selector: selectorOf(selector),
          stableCode: `staff.${id}`,
        }),
      ),
    );
  const revise = (stableRuleRef: RuleRef, effect: 'ALLOW' | 'DENY', selector: Selector) =>
    command('create-rule-revision', {
      ...attribution,
      effect,
      expectedLatestRevision: 1,
      purpose: 'VISIBILITY',
      selector: selectorOf(selector),
      stableRuleRef,
    });
  const bind = (ruleRevisionRef: RevisionRef, company = world.companyA, effectiveFrom?: string) =>
    databaseNow(world).pipe(
      Effect.flatMap((now) =>
        command(
          'create-applicability-binding',
          {
            ...attribution,
            audience: { kind: 'SHARED' },
            commercialScope: scopeOf(company),
            effectiveFrom: effectiveFrom ?? now,
            ruleRevisionRef,
          },
          company,
        ),
      ),
    );
  const read = (resource: BindingRef | RuleRef, company = world.companyA) =>
    post('/reads/configuration', { resource }, company);
  const end = (applicabilityBindingRef: BindingRef, basis: string, effectiveAt?: string) =>
    databaseNow(world).pipe(
      Effect.flatMap((now) =>
        command(
          'end-applicability-binding',
          {
            ...attribution,
            applicabilityBindingRef,
            effectiveAt: effectiveAt ?? now,
            expectedBasisFingerprint: basis,
          },
          world.companyA,
        ),
      ),
    );
  const replace = (existingBindingRef: BindingRef, basis: string, proposedRuleRevisionRef: RevisionRef) =>
    databaseNow(world).pipe(
      Effect.flatMap((now) =>
        command(
          'replace-applicability-binding',
          {
            ...attribution,
            effectiveAt: now,
            existingBindingRef,
            expectedExistingBasisFingerprint: basis,
            proposedAudience: { kind: 'SHARED' },
            proposedCommercialScope: scopeOf(world.companyA),
            proposedEffectiveFrom: now,
            proposedRuleRevisionRef,
          },
          world.companyA,
        ),
      ),
    );
  const retire = (stableRuleRef: RuleRef, basis: string) =>
    databaseNow(world).pipe(
      Effect.flatMap((effectiveAt) =>
        command('retire-rule', { ...attribution, effectiveAt, expectedBasisFingerprint: basis, stableRuleRef }),
      ),
    );
  return { bind, createRule, end, read, replace, retire, revise };
};

type Staff = ReturnType<typeof staffRequests>;
type Answer = Effect.Success<ReturnType<Staff['createRule']>>;

const accepted = Effect.fn('StaffVisibility.accepted')(function* accepted<Value, Encoded>(
  world: World,
  answer: Answer,
  schema: Schema.Codec<Value, Encoded>,
) {
  const log = answer.status === 200 ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status: 200 });
  return Schema.decodeUnknownSync(schema)(answer.text);
});

const refused = Effect.fn('StaffVisibility.refused')(function* refused(
  world: World,
  answer: Answer,
  status: number,
  code?: string,
) {
  const log = answer.status === status ? '' : yield* diagnostics(world);
  expect({ status: answer.status, text: answer.text }, log).toMatchObject({ status });
  if (code !== undefined) {
    expect(Schema.decodeUnknownSync(RefusalSchema)(answer.text).code, answer.text).toBe(code);
  }
});

/** Publishes one Rule and its whole-shop Binding. */
const publish = Effect.fn('StaffVisibility.publish')(function* publish(
  world: World,
  staff: Staff,
  effect: 'ALLOW' | 'DENY',
  selector: Selector,
) {
  const rule = yield* accepted(world, yield* staff.createRule(effect, selector), RuleSchema);
  const { applicabilityBindingRef } = yield* accepted(
    world,
    yield* staff.bind(rule.initialRuleRevisionRef),
    BindingSchema,
  );
  return { ...rule, applicabilityBindingRef };
});

/** The basis a staff person reads back before ending, replacing or retiring. */
const basisOf = Effect.fn('StaffVisibility.basisOf')(function* basisOf(
  world: World,
  staff: Staff,
  resource: BindingRef | RuleRef,
) {
  const { configuration } = yield* accepted(world, yield* staff.read(resource), ConfigurationSchema);
  const fingerprint =
    configuration.kind === 'BINDING' || configuration.kind === 'RULE'
      ? configuration.value.basisFingerprint
      : undefined;
  return fingerprint ?? (yield* Effect.die('The record states no basis fingerprint'));
});

const unhide = Effect.fn('StaffVisibility.unhide')(function* unhide(world: World, staff: Staff, binding: BindingRef) {
  const { ended } = yield* accepted(
    world,
    yield* staff.end(binding, yield* basisOf(world, staff, binding)),
    EndedSchema,
  );
  expect(ended).toBe(true);
});

const productIdOf = ({ productId }: { readonly productId: string }) => productId;

/** What a visitor of the storefront is answered: the listed Products, or that no list can be given at all. */
const anonymousList = (world: World, bearer: string) => {
  const list = productRequests(world, bearer).list();
  return {
    listed: Effect.gen(function* listedProducts() {
      const { items } = yield* expectProducts(world, yield* list);
      return items.map(productIdOf);
    }),
    unlisted: Effect.gen(function* unlistedProducts() {
      yield* expectProblem(world, yield* list, 503, 'ASSORTMENT_VERIFICATION_UNAVAILABLE');
    }),
  };
};

/** Three Catalog-ready Products, each with one Category of its own, in the id order the public list answers. */
const threeProducts = Effect.fn('StaffVisibility.threeProducts')(function* threeProducts(world: World) {
  const [first, second, third] = yield* seedCatalogProducts(world.accessCase, { count: 3, tenantId: world.tenantA });
  if (first === undefined || second === undefined || third === undefined) {
    return yield* Effect.die('Catalog did not produce three Products');
  }
  return [first, second, third] as const;
});

it.layer(templateDatabaseLayer, { excludeTestServices: true, timeout: '240 seconds' })(
  'staff management of storefront visibility',
  (suite) => {
    suite.effect(
      'publishes, hides, unhides, replaces and retires through HTTP, and the anonymous list follows each step',
      () =>
        withAccessAdminCase((accessCase) =>
          Effect.scoped(
            Effect.gen(function* staffVisibility() {
              const world = yield* makeWorld(accessCase, {
                makeAuthDatabase,
                makeAuthenticationServiceDouble,
                makeCommerceExternalIdentityDeployment,
                makeCompositionSnapshot,
                makeGatewayIssuerLayer,
                makeInstalledModuleCatalogLoader,
                makeShellAuthenticationApiRuntime,
              });
              const person = accessCase.ids.get('member')?.principalId ?? '';
              const key = yield* world.bindKey(person, world.tenantA);
              const staff = staffRequests(world, key.secret);
              const [first, second, third] = yield* threeProducts(world);
              const { listed, unlisted } = anonymousList(world, yield* world.accessToken(world.storefront));
              const everything = [first.productId, second.productId, third.productId];
              yield* unlisted;

              // Without a role, nothing is published; a company command is no more permitted than a Rule command.
              yield* refused(world, yield* staff.createRule('ALLOW', { kind: 'ALL' }), 403);
              yield* accessCase.assignRole({ capabilityKeys: tenantCommands, persona: 'member' });
              yield* accessCase.assignRole({
                capabilityKeys: companyCommands,
                legalEntityId: world.companyA,
                persona: 'member',
              });

              // "Show all": no Catalog permission is needed for it.
              const allow = yield* publish(world, staff, 'ALLOW', { kind: 'ALL' });
              expect(yield* listed).toStrictEqual(everything);

              // Hiding one Product asks Catalog as the staff person, who first lacks Catalog's permissions.
              const hideSecond = { kind: 'PRODUCT', productId: second.productId } as const;
              yield* refused(world, yield* staff.createRule('DENY', hideSecond), 403);
              yield* accessCase.assignRole({ capabilityKeys: catalogProofs, persona: 'member' });
              const productDeny = yield* publish(world, staff, 'DENY', hideSecond);
              expect(yield* listed).toStrictEqual([first.productId, third.productId]);

              // A target Catalog does not know publishes nothing.
              const unknownProduct = { kind: 'PRODUCT', productId: yield* uuid } as const;
              yield* refused(world, yield* staff.createRule('DENY', unknownProduct), 403);
              const unknownCategory = { categoryId: yield* uuid, kind: 'CATEGORY' } as const;
              yield* refused(world, yield* staff.createRule('DENY', unknownCategory), 403);

              const categoryDeny = yield* publish(world, staff, 'DENY', {
                categoryId: third.categoryId,
                kind: 'CATEGORY',
              });
              expect(yield* listed).toStrictEqual([first.productId]);

              // A change cannot be scheduled, so what is published stays revocable.
              const later = '2099-01-01T00:00:00.000Z';
              const productBasis = yield* basisOf(world, staff, productDeny.applicabilityBindingRef);
              yield* refused(
                world,
                yield* staff.end(productDeny.applicabilityBindingRef, productBasis, later),
                409,
                'assortment_policy_lifecycle_conflict',
              );
              yield* refused(
                world,
                yield* staff.bind(allow.initialRuleRevisionRef, world.companyA, later),
                409,
                'assortment_policy_conflict',
              );
              expect(yield* listed).toStrictEqual([first.productId]);

              // Ending the Binding unhides.
              yield* unhide(world, staff, productDeny.applicabilityBindingRef);
              expect(yield* listed).toStrictEqual([first.productId, second.productId]);
              yield* unhide(world, staff, categoryDeny.applicabilityBindingRef);
              expect(yield* listed).toStrictEqual(everything);

              // A new Revision changes nothing until the Binding that pins the old one is replaced.
              const hidden = yield* publish(world, staff, 'DENY', hideSecond);
              expect(yield* listed).toStrictEqual([first.productId, third.productId]);
              const { ruleRevisionRef } = yield* accepted(
                world,
                yield* staff.revise(hidden.stableRuleRef, 'DENY', { kind: 'PRODUCT', productId: third.productId }),
                RevisionSchema,
              );
              expect(yield* listed).toStrictEqual([first.productId, third.productId]);
              const replaced = yield* accepted(
                world,
                yield* staff.replace(
                  hidden.applicabilityBindingRef,
                  yield* basisOf(world, staff, hidden.applicabilityBindingRef),
                  ruleRevisionRef,
                ),
                ReplacedSchema,
              );
              expect(replaced.replaced).toBe(true);
              expect(yield* listed).toStrictEqual([first.productId, second.productId]);

              // Retiring a Rule closes it to new use and leaves its Binding in force.
              yield* accepted(
                world,
                yield* staff.retire(hidden.stableRuleRef, yield* basisOf(world, staff, hidden.stableRuleRef)),
                RetiredSchema,
              );
              expect(yield* listed).toStrictEqual([first.productId, second.productId]);
              // The read answers only Current records: a retired Rule, like an ended Binding, is refused.
              yield* refused(world, yield* staff.read(hidden.stableRuleRef), 403);
              yield* refused(world, yield* staff.read(productDeny.applicabilityBindingRef), 403);
              yield* refused(world, yield* staff.bind(ruleRevisionRef), 409, 'assortment_policy_conflict');

              // Another company of the Tenant, where the person holds no role, publishes and reads nothing.
              yield* refused(world, yield* staff.bind(allow.initialRuleRevisionRef, world.siblingCompany), 403);
              yield* refused(world, yield* staff.read(allow.applicabilityBindingRef, world.siblingCompany), 403);
              expect(yield* listed).toStrictEqual([first.productId, second.productId]);

              // The retired Rule's Binding can still be ended.
              yield* unhide(world, staff, replaced.createdBindingRef);
              expect(yield* listed).toStrictEqual(everything);

              // Ending the last "allow" leaves nothing decided: the list is unavailable, not empty.
              yield* unhide(world, staff, allow.applicabilityBindingRef);
              yield* unlisted;

              // Every policy row of the Tenant was written by the staff person's own commands.
              const [rows] = yield* accessCase.admin
                .unsafe<{ readonly bindings: number; readonly others: number; readonly rules: number }>(
                  `with policy as (
                     select 'rule' as kind, actor_principal_id from assortment.assortment_stable_rules
                       where tenant_id = '${world.tenantA}'
                     union all
                     select 'binding', actor_principal_id from assortment.assortment_applicability_bindings
                       where tenant_id = '${world.tenantA}'
                   )
                   select count(*) filter (where kind = 'rule')::int as rules,
                          count(*) filter (where kind = 'binding')::int as bindings,
                          count(*) filter (where actor_principal_id <> '${person}')::int as others
                   from policy`,
                )
                .pipe(Effect.orDie);
              expect(rows).toStrictEqual({ bindings: 5, others: 0, rules: 4 });
            }).pipe(Effect.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)), Effect.orDie),
          ),
        ),
      600_000,
    );
  },
);
