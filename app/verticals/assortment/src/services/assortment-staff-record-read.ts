import { ReadHandlerNotFound, ReadHandlerUnavailable } from '@app/core-runtime';
import type { ReadLoadContext, ScopedTransactionExecutor } from '@app/core-runtime';
import { DateTime, Effect } from 'effect';

import type {
  AssortmentConfigurationRequest,
  AssortmentConfigurationResponse,
} from '../../shared/domain/governed-read-contracts.ts';
import { assortmentConfigurationReadSourceForScope } from './governed-configuration-read.service.ts';

/*
 * The staff detail reads of the Assortment records (`commerce.assortment.<record>.read`): a staff member holding the
 * read opens one Rule, Rule Revision, Applicability Binding or Closed Assortment Boundary of the selected company (a
 * Rule and its Revisions are the Tenant's, opened under every company) while the record is current by the owner's
 * own facts: a Rule until its retirement takes effect, a Binding or Boundary from its effective start until its end.
 * Each read is the read OntOS Search decides that record's hits under. A record that is not current is not found.
 */

export interface AssortmentStaffRecordServices {
  readonly transaction: ScopedTransactionExecutor;
}

type Configuration = AssortmentConfigurationResponse['configuration'];

/** Whether the owner's own facts keep `configuration` current at `at`. */
export const assortmentStaffRecordCurrent = (configuration: Configuration, at: DateTime.Utc): boolean => {
  const now = DateTime.toEpochMillis(at);
  if (configuration.kind === 'RULE') {
    return configuration.value.retiredAt === undefined || DateTime.toEpochMillis(configuration.value.retiredAt) > now;
  }
  if (configuration.kind === 'REVISION') {
    return true;
  }
  return (
    DateTime.toEpochMillis(configuration.value.effectiveFrom) <= now &&
    (configuration.value.effectiveTo === undefined || DateTime.toEpochMillis(configuration.value.effectiveTo) > now)
  );
};

const notFound = () =>
  new ReadHandlerNotFound({ code: 'read_handler_not_found', reason: 'The Assortment record was not found' });
const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new ReadHandlerUnavailable({
      code: 'read_handler_unavailable',
      reason: 'The Assortment record is temporarily unavailable',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

/** Opens one Assortment record for a staff member of the selected company while the owner's facts keep it current. */
export const readAssortmentStaffRecord = Effect.fn('AssortmentStaffRecord.read')(function* readAssortmentStaffRecord(
  resource: AssortmentConfigurationRequest['resource'],
  context: ReadLoadContext<AssortmentStaffRecordServices>,
) {
  const { scope } = context;
  if (resource.tenantId !== scope.tenantId || scope.legalEntityId === undefined) {
    return yield* notFound();
  }
  const response = yield* assortmentConfigurationReadSourceForScope(context.services.transaction, scope)
    .resolve(resource, scope)
    .pipe(Effect.mapError(unavailable));
  if (!assortmentStaffRecordCurrent(response.configuration, yield* DateTime.now)) {
    return yield* notFound();
  }
  return { evidence: { resultCount: 1 }, result: response };
});
