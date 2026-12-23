import { constVoid } from 'effect/Function';

import { OWNER_RULE_DENIED_REASON } from '@app/core-runtime';
import { Context, Effect, Layer, Option, Result, Schema } from 'effect';
import { HttpClientResponse } from 'effect/http';
import type { HttpApiGroup } from 'effect/http-api';
import { HttpApi, HttpApiMiddleware, HttpApiSchema } from 'effect/http-api';

import { ActivatePackageDefinitionActionApi } from '../../../verticals/catalog/shared/apis/activate-package-definition-action.ts';
import { AddProductCategoryAssignmentActionApi } from '../../../verticals/catalog/shared/apis/add-product-category-assignment-action.ts';
import { ConfirmGtinActionApi } from '../../../verticals/catalog/shared/apis/confirm-gtin-action.ts';
import { CreateAttributeDefinitionActionApi } from '../../../verticals/catalog/shared/apis/create-attribute-definition-action.ts';
import { CreateConfigurationUnitActionApi } from '../../../verticals/catalog/shared/apis/create-configuration-unit-action.ts';
import { CreateControlledAttributeValueActionApi } from '../../../verticals/catalog/shared/apis/create-controlled-attribute-value-action.ts';
import { CreateVariantActionApi as CreateCatalogVariantActionApi } from '../../../verticals/catalog/shared/apis/create-variant-action.ts';
import { GovernVariantAllowedValuesActionApi } from '../../../verticals/catalog/shared/apis/govern-variant-allowed-values-action.ts';
import { SetVariantAttributeOverrideActionApi } from '../../../verticals/catalog/shared/apis/set-variant-attribute-override-action.ts';
import { CreatePackageDefinitionActionApi } from '../../../verticals/catalog/shared/apis/create-package-definition-action.ts';
import { CreateProductTypeActionApi } from '../../../verticals/catalog/shared/apis/create-product-type-action.ts';
import { CreateProductUnitActionApi } from '../../../verticals/catalog/shared/apis/create-product-unit-action.ts';
import { CreateProductCategoryActionApi } from '../../../verticals/catalog/shared/apis/create-product-category-action.ts';
import { CreateProductActionApi } from '../../../verticals/catalog/shared/apis/create-product-action.ts';
import { MoveProductCategoryActionApi } from '../../../verticals/catalog/shared/apis/move-product-category-action.ts';
import { RenameProductCategoryActionApi } from '../../../verticals/catalog/shared/apis/rename-product-category-action.ts';
import { DecideProductTypeUnnecessaryActionApi } from '../../../verticals/catalog/shared/apis/decide-product-type-unnecessary-action.ts';
import { GovernProductAttributeApplicabilityActionApi } from '../../../verticals/catalog/shared/apis/govern-product-attribute-applicability-action.ts';
import { GovernVariantAxesActionApi } from '../../../verticals/catalog/shared/apis/govern-variant-axes-action.ts';
import { ConfirmVariantCombinationActionApi } from '../../../verticals/catalog/shared/apis/confirm-variant-combination-action.ts';
import { SetProductAttributeValuesActionApi } from '../../../verticals/catalog/shared/apis/set-product-attribute-values-action.ts';
import { SetProductLocalizedFactsActionApi } from '../../../verticals/catalog/shared/apis/set-product-localized-facts-action.ts';
import { SetProductTypeActionApi } from '../../../verticals/catalog/shared/apis/set-product-type-action.ts';
import { SetProductUnitTargetDivisibilityActionApi } from '../../../verticals/catalog/shared/apis/set-product-unit-target-divisibility-action.ts';
import { UpdateProductActionApi } from '../../../verticals/catalog/shared/apis/update-product-action.ts';
import { AssignSkuActionApi } from '../../../verticals/catalog/shared/apis/assign-sku-action.ts';
import { RenameSkuActionApi } from '../../../verticals/catalog/shared/apis/rename-sku-action.ts';
import { GovernDiscoveryAuthorityActionApi } from '../../../verticals/catalog/shared/apis/govern-discovery-authority-action.ts';
import { CreateRuleActionApi } from '../../../verticals/assortment/shared/apis/create-rule-action.ts';
import { CreateApplicabilityBindingActionApi } from '../../../verticals/assortment/shared/apis/create-applicability-binding-action.ts';
import { CreateRuleRevisionActionApi } from '../../../verticals/assortment/shared/apis/create-rule-revision-action.ts';
import {
  ReplaceApplicabilityBindingActionApi,
  ReplaceApplicabilityBindingActionForbiddenProblemSchema,
} from '../../../verticals/assortment/shared/apis/replace-applicability-binding-action.ts';
import { BootstrapCounterpartyAccessAdministratorActionApi } from '../../../verticals/commerce-customer-context/shared/apis/bootstrap-counterparty-access-administrator-action.ts';
import { CreateCounterpartyPurchasingProfileActionApi } from '../../../verticals/commerce-customer-context/shared/apis/create-counterparty-purchasing-profile-action.ts';
import { InitializePopulationAuthorityActionApi } from '../../../verticals/commerce-cart/shared/apis/initialize-population-authority-action.ts';
import { SuspendMarketActionApi } from '../../../verticals/commerce-market-catalog/shared/apis/suspend-market-action.ts';
import { CreateMarketActionApi } from '../../../verticals/commerce-market-catalog/shared/apis/create-market-action.ts';
import { AssociateStorefrontActionApi } from '../../../verticals/commerce-market-catalog/shared/apis/associate-storefront-action.ts';
import {
  RequestSearchProjectionWorkActionApi,
  RequestSearchProjectionWorkActionForbiddenProblemSchema,
} from '../../../verticals/commerce-search/shared/apis/request-search-projection-work-action.ts';
import {
  ActivateStorefrontSearchConfigurationActionApi,
  ActivateStorefrontSearchConfigurationActionConflictProblemSchema,
} from '../../../verticals/commerce-search/shared/apis/activate-storefront-search-configuration-action.ts';
import { ActivateTenantSearchConfigurationActionApi } from '../../../verticals/commerce-search/shared/apis/activate-tenant-search-configuration-action.ts';
import { SaveStorefrontSearchConfigurationDraftActionApi } from '../../../verticals/commerce-search/shared/apis/save-storefront-search-configuration-draft-action.ts';
import { SaveTenantSearchConfigurationDraftActionApi } from '../../../verticals/commerce-search/shared/apis/save-tenant-search-configuration-draft-action.ts';
import { SaveStorefrontSearchMerchandisingDraftActionApi } from '../../../verticals/commerce-search/shared/apis/save-storefront-search-merchandising-draft-action.ts';
import { SaveTenantSearchMerchandisingDraftActionApi } from '../../../verticals/commerce-search/shared/apis/save-tenant-search-merchandising-draft-action.ts';
import { SaveStorefrontSearchLexiconDraftActionApi } from '../../../verticals/commerce-search/shared/apis/save-storefront-search-lexicon-draft-action.ts';
import { SaveTenantSearchLexiconDraftActionApi } from '../../../verticals/commerce-search/shared/apis/save-tenant-search-lexicon-draft-action.ts';
import { ValidateStorefrontSearchConfigurationActionApi } from '../../../verticals/commerce-search/shared/apis/validate-storefront-search-configuration-action.ts';
import { ValidateTenantSearchConfigurationActionApi } from '../../../verticals/commerce-search/shared/apis/validate-tenant-search-configuration-action.ts';
import { ChangeSelectionActionApi } from '../../../verticals/content/shared/apis/change-selection-action.ts';
import { CreateContentActionApi } from '../../../verticals/content/shared/apis/create-content-action.ts';
import { CreateVariantActionApi } from '../../../verticals/content/shared/apis/create-variant-action.ts';
import { PublishRevisionActionApi } from '../../../verticals/content/shared/apis/publish-revision-action.ts';
import { SaveRevisionActionApi } from '../../../verticals/content/shared/apis/save-revision-action.ts';
import { WithdrawPublicationActionApi } from '../../../verticals/content/shared/apis/withdraw-publication-action.ts';
import { RegisterStorefrontApplicationActionApi } from '../../../verticals/storefront-registry/shared/apis/register-storefront-application-action.ts';
import { RegisterStorefrontClientBindingActionApi } from '../../../verticals/storefront-registry/shared/apis/register-storefront-client-binding-action.ts';

const actionContract = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
) => {
  const errorsByStatus = new Map<number, readonly Schema.Top[]>();
  const observers: HttpApiMiddleware.AnyService[] = [];
  HttpApi.reflect(api, {
    onEndpoint: ({ errors, middleware }) => {
      observers.push(...middleware);
      for (const [status, contracts] of errors) {
        errorsByStatus.set(status, contracts);
      }
    },
    onGroup: constVoid,
  });
  return { errorsByStatus, observers };
};
const actionApis = {
  'activate-package-definition': actionContract(ActivatePackageDefinitionActionApi),
  'activate-storefront-search-configuration': actionContract(ActivateStorefrontSearchConfigurationActionApi),
  'activate-tenant-search-configuration': actionContract(ActivateTenantSearchConfigurationActionApi),
  'add-product-category-assignment': actionContract(AddProductCategoryAssignmentActionApi),
  'assign-sku': actionContract(AssignSkuActionApi),
  'associate-storefront': actionContract(AssociateStorefrontActionApi),
  'bootstrap-counterparty-access-administrator': actionContract(BootstrapCounterpartyAccessAdministratorActionApi),
  'catalog-create-variant': actionContract(CreateCatalogVariantActionApi),
  'change-selection': actionContract(ChangeSelectionActionApi),
  'confirm-gtin': actionContract(ConfirmGtinActionApi),
  'confirm-variant-combination': actionContract(ConfirmVariantCombinationActionApi),
  'create-applicability-binding': actionContract(CreateApplicabilityBindingActionApi),
  'create-attribute-definition': actionContract(CreateAttributeDefinitionActionApi),
  'create-configuration-unit': actionContract(CreateConfigurationUnitActionApi),
  'create-content': actionContract(CreateContentActionApi),
  'create-controlled-attribute-value': actionContract(CreateControlledAttributeValueActionApi),
  'create-counterparty-purchasing-profile': actionContract(CreateCounterpartyPurchasingProfileActionApi),
  'create-market': actionContract(CreateMarketActionApi),
  'create-package-definition': actionContract(CreatePackageDefinitionActionApi),
  'create-product': actionContract(CreateProductActionApi),
  'create-product-category': actionContract(CreateProductCategoryActionApi),
  'create-product-type': actionContract(CreateProductTypeActionApi),
  'create-product-unit': actionContract(CreateProductUnitActionApi),
  'create-rule': actionContract(CreateRuleActionApi),
  'create-rule-revision': actionContract(CreateRuleRevisionActionApi),
  'create-variant': actionContract(CreateVariantActionApi),
  'decide-product-type-unnecessary': actionContract(DecideProductTypeUnnecessaryActionApi),
  'govern-discovery-authority': actionContract(GovernDiscoveryAuthorityActionApi),
  'govern-product-attribute-applicability': actionContract(GovernProductAttributeApplicabilityActionApi),
  'govern-variant-allowed-values': actionContract(GovernVariantAllowedValuesActionApi),
  'govern-variant-axes': actionContract(GovernVariantAxesActionApi),
  'initialize-population-authority': actionContract(InitializePopulationAuthorityActionApi),
  'move-product-category': actionContract(MoveProductCategoryActionApi),
  'publish-revision': actionContract(PublishRevisionActionApi),
  'register-storefront-application': actionContract(RegisterStorefrontApplicationActionApi),
  'register-storefront-client-binding': actionContract(RegisterStorefrontClientBindingActionApi),
  'rename-product-category': actionContract(RenameProductCategoryActionApi),
  'rename-sku': actionContract(RenameSkuActionApi),
  'replace-applicability-binding': actionContract(ReplaceApplicabilityBindingActionApi),
  'request-search-projection-work': actionContract(RequestSearchProjectionWorkActionApi),
  'save-revision': actionContract(SaveRevisionActionApi),
  'save-storefront-search-configuration-draft': actionContract(SaveStorefrontSearchConfigurationDraftActionApi),
  'save-storefront-search-lexicon-draft': actionContract(SaveStorefrontSearchLexiconDraftActionApi),
  'save-storefront-search-merchandising-draft': actionContract(SaveStorefrontSearchMerchandisingDraftActionApi),
  'save-tenant-search-configuration-draft': actionContract(SaveTenantSearchConfigurationDraftActionApi),
  'save-tenant-search-lexicon-draft': actionContract(SaveTenantSearchLexiconDraftActionApi),
  'save-tenant-search-merchandising-draft': actionContract(SaveTenantSearchMerchandisingDraftActionApi),
  'set-product-attribute-values': actionContract(SetProductAttributeValuesActionApi),
  'set-product-localized-facts': actionContract(SetProductLocalizedFactsActionApi),
  'set-product-type': actionContract(SetProductTypeActionApi),
  'set-product-unit-target-divisibility': actionContract(SetProductUnitTargetDivisibilityActionApi),
  'set-variant-attribute-override': actionContract(SetVariantAttributeOverrideActionApi),
  'suspend-market': actionContract(SuspendMarketActionApi),
  'update-product': actionContract(UpdateProductActionApi),
  'validate-storefront-search-configuration': actionContract(ValidateStorefrontSearchConfigurationActionApi),
  'validate-tenant-search-configuration': actionContract(ValidateTenantSearchConfigurationActionApi),
  'withdraw-publication': actionContract(WithdrawPublicationActionApi),
};
const problemFields = Schema.Struct({ _tag: Schema.String, code: Schema.optionalKey(Schema.String) });
const decodeProblemFields = Schema.decodeUnknownOption(Schema.fromJsonString(problemFields));

const ownerDiagnostics = new WeakMap<Error, string>();
export const discoveryOwnerDiagnostic = (error: Error) => ownerDiagnostics.get(error);

export const decodeDiscoveryOwnerResponse = <A, I, RD, RE>(
  action: keyof typeof actionApis,
  response: Response,
  schema: Schema.Codec<A, I, RD, RE>,
) =>
  Effect.gen(function* decodeResponse() {
    const { status } = response;
    const failure = (category: string) => {
      const message = `Discovery fixture ${action}: HTTP ${status} (${category})`;
      const error = new Error(message);
      if (Object.keys(actionApis).includes(action) && Number.isInteger(status) && status >= 100 && status <= 599) {
        ownerDiagnostics.set(error, message);
      }
      return error;
    };
    const text = yield* Effect.tryPromise(async () => await response.text()).pipe(
      Effect.mapError(() => failure('unreadable')),
    );
    if (response.ok) {
      return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema), { onExcessProperty: 'error' })(text).pipe(
        Effect.mapError(() => failure('invalid success body')),
      );
    }
    let category = 'unknown problem';
    const fields = decodeProblemFields(text);
    if (Option.isSome(fields)) {
      const recognized = actionApis[action].errorsByStatus.get(status)?.some((error) => {
        const body = HttpApiSchema.isWithHeaders(error) ? error.schema : error;
        return Option.isSome(
          Schema.decodeUnknownOption(Schema.fromJsonString(Schema.toEncoded(body)), {
            onExcessProperty: 'error',
          })(text),
        );
      });
      if (recognized === true) {
        category = [fields.value._tag, fields.value.code].filter((part) => part !== undefined).join('/');
      }
    }
    return yield* Effect.fail(failure(category));
  });

type Action = keyof typeof actionApis;
const currentAction = Context.Reference<{ readonly action: Action; readonly replies: (Response | undefined)[] } | null>(
  'discovery-fixture/current-action',
  { defaultValue: () => null },
);

/** A generated client may strip excess fields. Keep its original response local to the invoking fiber. */
const observeAction = (action: string, middleware: HttpApiMiddleware.AnyService) =>
  HttpApiMiddleware.layerClient(middleware, ({ next: execute, request }) =>
    Effect.gen(function* observe() {
      const capture = yield* currentAction;
      const response = yield* execute(request);
      const wire = HttpClientResponse.toWeb(response);
      if (capture?.action === action) {
        capture.replies.push(Option.isSome(wire) && !wire.value.redirected ? wire.value.clone() : undefined);
      }
      return response;
    }),
  );

export const discoveryOwnerActionLayer = Layer.mergeAll(
  Layer.empty,
  ...Object.entries(actionApis).flatMap(([action, { observers }]) =>
    observers.map((middleware) => observeAction(action, middleware)),
  ),
);

export const captureOwnerAction = (action: Action, invocationEffect: Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* captureAction() {
    const replies: (Response | undefined)[] = [];
    const result = yield* invocationEffect.pipe(
      Effect.updateService(currentAction, () => ({ action, replies })),
      Effect.result,
    );
    const [wire] = replies;
    if (wire === undefined || replies.length !== 1) {
      return yield* Effect.fail(new Error(`Discovery fixture ${action}: transport or contract failure`));
    }
    return { result, wire };
  });

export const expectDiscoveryLateAllowDenial = (
  invocationEffect: Effect.Effect<unknown, unknown>,
): Effect.Effect<void, Error> =>
  Effect.gen(function* lateAllowDenial() {
    const { result, wire } = yield* captureOwnerAction('replace-applicability-binding', invocationEffect);
    const failure = new Error('Discovery fixture late ALLOW: expected ended Binding permission denial');
    const schema = ReplaceApplicabilityBindingActionForbiddenProblemSchema;
    if (wire.status !== 403 || !Result.isFailure(result) || !Schema.is(schema)(result.failure)) {
      yield* Effect.fail(failure);
    }
    const problem = yield* Effect.tryPromise(async () => await wire.text()).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(schema), { onExcessProperty: 'error' })),
      Effect.mapError(() => failure),
    );
    if (
      problem.code !== 'action_permission_denied' ||
      // Assortment's owner rule refuses the ended Binding, and Core names that rule on the 403
      problem.reasons?.length !== 1 ||
      problem.reasons[0] !== OWNER_RULE_DENIED_REASON ||
      problem.title !== 'Action forbidden' ||
      problem.type !== 'https://ontos.dev/problems/action-forbidden' ||
      problem.detail !== 'The principal is not permitted to perform this Action.'
    ) {
      yield* Effect.fail(failure);
    }
  });

export const expectDiscoveryRebuildDenial = (invocationEffect: Effect.Effect<unknown, unknown>) =>
  Effect.gen(function* rebuildDenial() {
    const { result, wire } = yield* captureOwnerAction('request-search-projection-work', invocationEffect);
    const failure = new Error('Discovery REBUILD: expected staff permission denial');
    if (!Result.isFailure(result) || wire.status !== 403) {
      yield* Effect.fail(failure);
    }
    const problem = yield* Effect.tryPromise(async () => await wire.text()).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(Schema.fromJsonString(RequestSearchProjectionWorkActionForbiddenProblemSchema), {
          onExcessProperty: 'error',
        }),
      ),
      Effect.mapError(() => failure),
    );
    if (
      problem.code !== 'action_permission_denied' ||
      problem.reasons?.length !== 1 ||
      problem.reasons[0] !== 'deny.workload_only'
    ) {
      yield* Effect.fail(failure);
    }
  });

export const expectDiscoveryBlockedActivation = (
  invocationEffect: Effect.Effect<unknown, unknown>,
): Effect.Effect<void, Error> =>
  Effect.gen(function* blockedActivation() {
    const action = 'activate-storefront-search-configuration';
    const { result, wire } = yield* captureOwnerAction(action, invocationEffect);
    const failure = new Error(`Discovery fixture ${action}: expected stale_validation conflict`);
    if (!Result.isFailure(result) || wire.status !== 409) {
      yield* Effect.fail(failure);
    }
    const problem = yield* Effect.tryPromise(async () => await wire.text()).pipe(
      Effect.flatMap(
        Schema.decodeUnknownEffect(
          Schema.fromJsonString(ActivateStorefrontSearchConfigurationActionConflictProblemSchema),
          {
            onExcessProperty: 'error',
          },
        ),
      ),
      Effect.mapError(() => failure),
    );
    if (problem.code !== 'stale_validation') {
      yield* Effect.fail(failure);
    }
  });

export const runDiscoveryOwnerAction = <A, I>(
  action: Action,
  schema: Schema.Codec<A, I>,
  invocationEffect: Effect.Effect<unknown, unknown>,
) =>
  Effect.gen(function* runAction() {
    const { result, wire } = yield* captureOwnerAction(action, invocationEffect);
    const receipt = yield* decodeDiscoveryOwnerResponse(action, wire, schema);
    if (Result.isFailure(result) || wire.status !== 200) {
      return yield* Effect.fail(new Error(`Discovery fixture ${action}: unexpected owner receipt`));
    }
    return receipt;
  });
