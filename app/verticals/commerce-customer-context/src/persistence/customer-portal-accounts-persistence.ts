import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedTransactionExecutor } from '@app/core-runtime';
import { Schema } from 'effect';

const listAccountsRoutine = defineScopedRoutine({
  name: 'list_customer_portal_accounts',
  ownerModuleKey: 'commerce.customer-context',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'legalEntityId', type: 'uuid' },
    { nullable: true, source: 'input', type: 'uuid' },
    { nullable: true, source: 'input', type: 'text' },
    { nullable: true, source: 'input', type: 'text' },
  ],
  resultSchema: Schema.Struct({
    company_buyer: Schema.Boolean,
    principal_id: Schema.String,
    provider_subject_id: Schema.String,
  }),
  routineKey: 'portal-account.list',
  schema: 'commerce_customer_context',
});

/** The one customer account of this Principal; none for a Principal that is no enrolled customer, such as staff. */
export const customerPortalAccountOf = (transaction: Pick<ScopedTransactionExecutor, 'invoke'>, principalId: string) =>
  transaction.invoke(listAccountsRoutine, [principalId, null, null]);

/** The customer accounts of a customer record: the person's own, and the buyers of the company. */
export const customerPortalAccountsOf = (
  transaction: Pick<ScopedTransactionExecutor, 'invoke'>,
  customer: { readonly counterpartyId: string; readonly partyId: string },
) => transaction.invoke(listAccountsRoutine, [null, customer.counterpartyId, customer.partyId]);
