import { expect, it } from 'effect-rstest';
import { issuePurchasePurposeContextOperation } from '@app/commerce-customer-context-contracts/issue-purchase-purpose-context';
import { verifyPurchasePurposeContextOperation } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';

it('names the registered Read entrypoint a consumer passes to the Core SDK for issuing a purchase-purpose context', () => {
  expect(issuePurchasePurposeContextOperation).toMatchObject({
    kind: 'read',
    provider: {
      entrypointKey: 'commerce.customer-context.api.issue-purchase-purpose-context',
      moduleId: 'commerce.customer-context',
    },
    route: { path: '/reads/issue-purchase-purpose-context' },
  });
});

it('names the registered Read entrypoint a consumer passes to the Core SDK for verifying a purchase-purpose context', () => {
  expect(verifyPurchasePurposeContextOperation).toMatchObject({
    kind: 'read',
    provider: {
      entrypointKey: 'commerce.customer-context.api.verify-purchase-purpose-context',
      moduleId: 'commerce.customer-context',
    },
    route: { path: '/reads/verify-purchase-purpose-context' },
  });
});
