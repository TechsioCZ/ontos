import { ReadHandlerNotFound, ReadHandlerUnavailable } from '@app/core-runtime';
import type { ReadLoadContext } from '@app/core-runtime';
import { Effect } from 'effect';

import type { AssortmentConfigurationRequest } from '../../shared/domain/governed-read-contracts.ts';
import type { assortmentConfigurationReadSourceForScope } from './governed-configuration-read.service.ts';

/*
 * The staff detail reads of the Assortment records (`commerce.assortment.<record>.read`): a staff member holding the
 * read opens one Rule, Rule Revision, Applicability Binding or Closed Assortment Boundary of the selected company (a
 * Rule and its Revisions are the Tenant's, opened under every company), retired, scheduled, current or ended alike:
 * its dates and retirement are part of what it shows. Each read is the read OntOS Search decides that record's hits
 * under.
 */

export interface AssortmentStaffRecordServices {
  readonly resolve: ReturnType<typeof assortmentConfigurationReadSourceForScope>['resolve'];
}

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
  const response = yield* context.services.resolve(resource, scope).pipe(Effect.mapError(unavailable));
  return { evidence: { resultCount: 1 }, result: response };
});
