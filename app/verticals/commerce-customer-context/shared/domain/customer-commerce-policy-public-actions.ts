/*
 * The public payload and result schemas of the two administration Actions a deployment's staff call over HTTP: the
 * Purchase Currency policy and the Commerce Quantity rule. They are the Actions' own registered schemas under the names the
 * Action HTTP transport projects.
 */
export {
  CommerceQuantityRuleAdministrationPayloadSchema as AdministerCommerceQuantityRulePayloadSchema,
  CustomerCommercePolicyMutationSummarySchema as CustomerCommercePolicyAdministrationResultSchema,
  PurchaseCurrencyPolicyAdministrationPayloadSchema as AdministerPurchaseCurrencyPolicyPayloadSchema,
} from './customer-commerce-policy-administration.ts';
