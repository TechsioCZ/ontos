import { constVoid } from 'effect/Function';

import { Effect, Option, Schema } from 'effect';
import type { HttpApiGroup } from 'effect/http-api';
import { HttpApi, HttpApiSchema } from 'effect/http-api';

import { CreateProductCategoryActionApi } from '../../../verticals/catalog/shared/apis/create-product-category-action.ts';
import { CreateProductActionApi } from '../../../verticals/catalog/shared/apis/create-product-action.ts';
import { GovernVariantAxesActionApi } from '../../../verticals/catalog/shared/apis/govern-variant-axes-action.ts';
import { ConfirmVariantCombinationActionApi } from '../../../verticals/catalog/shared/apis/confirm-variant-combination-action.ts';
import { SetProductLocalizedFactsActionApi } from '../../../verticals/catalog/shared/apis/set-product-localized-facts-action.ts';
import { UpdateProductActionApi } from '../../../verticals/catalog/shared/apis/update-product-action.ts';
import { AssignSkuActionApi } from '../../../verticals/catalog/shared/apis/assign-sku-action.ts';
import { GovernDiscoveryAuthorityActionApi } from '../../../verticals/catalog/shared/apis/govern-discovery-authority-action.ts';
import { CreateRuleActionApi } from '../../../verticals/assortment/shared/apis/create-rule-action.ts';
import { CreateApplicabilityBindingActionApi } from '../../../verticals/assortment/shared/apis/create-applicability-binding-action.ts';
import { CreateMarketActionApi } from '../../../verticals/commerce-market-catalog/shared/apis/create-market-action.ts';
import { AssociateStorefrontActionApi } from '../../../verticals/commerce-market-catalog/shared/apis/associate-storefront-action.ts';

const declaredErrors = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
) => {
  const schemas = new Map<number, readonly Schema.Top[]>();
  HttpApi.reflect(api, {
    onEndpoint: ({ errors }) => {
      for (const [status, contracts] of errors) {
        schemas.set(status, contracts);
      }
    },
    onGroup: constVoid,
  });
  return schemas;
};
const actionApis = {
  'assign-sku': declaredErrors(AssignSkuActionApi),
  'associate-storefront': declaredErrors(AssociateStorefrontActionApi),
  'confirm-variant-combination': declaredErrors(ConfirmVariantCombinationActionApi),
  'create-applicability-binding': declaredErrors(CreateApplicabilityBindingActionApi),
  'create-market': declaredErrors(CreateMarketActionApi),
  'create-product': declaredErrors(CreateProductActionApi),
  'create-product-category': declaredErrors(CreateProductCategoryActionApi),
  'create-rule': declaredErrors(CreateRuleActionApi),
  'govern-discovery-authority': declaredErrors(GovernDiscoveryAuthorityActionApi),
  'govern-variant-axes': declaredErrors(GovernVariantAxesActionApi),
  'set-product-localized-facts': declaredErrors(SetProductLocalizedFactsActionApi),
  'update-product': declaredErrors(UpdateProductActionApi),
};
const problemFields = Schema.Struct({ _tag: Schema.String, code: Schema.optionalKey(Schema.String) });
const decodeProblemFields = Schema.decodeUnknownOption(Schema.fromJsonString(problemFields));

export const decodeDiscoveryOwnerResponse = <A, I, RD, RE>(
  action: keyof typeof actionApis | 'request-search-projection-work',
  response: Response,
  schema: Schema.Codec<A, I, RD, RE>,
) =>
  Effect.gen(function* decodeResponse() {
    const failure = (category: string) =>
      new Error(`Discovery fixture ${action}: HTTP ${response.status} (${category})`);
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
    if (action !== 'request-search-projection-work' && Option.isSome(fields)) {
      const recognized = actionApis[action].get(response.status)?.some((error) => {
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
