import { ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { readVerifiedGatewayWorkload } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect } from 'effect';

const channelPublicationOwnerReadsWorkload = 'commerce.channel-publication.owner-reads';

/*
 * Core admits a relayed workload only on a Read that declares it, and the catalog scanner takes that declaration only as
 * a literal in the Read. Declaring it must not open a direct stock read, so the five Reads Availability asks also
 * require that the builder's claim names Availability as the app that asks.
 */
const admits = (scope: OperationalScope): boolean => {
  const workload = readVerifiedGatewayWorkload(scope);
  return (
    workload === undefined ||
    (workload.workloadKey === channelPublicationOwnerReadsWorkload &&
      workload.sourceAppId === 'availability' &&
      workload.sourceMode === 'worker' &&
      workload.recovery === undefined)
  );
};

/** Guards what one of the five Reads does with Inventory's records. */
export const onlyThroughAvailability = <Value, Failure, Requirements>(
  scope: OperationalScope,
  read: () => Effect.Effect<Value, Failure, Requirements>,
): Effect.Effect<Value, Failure | ReadPermissionDenied, Requirements> =>
  admits(scope)
    ? read()
    : Effect.fail(
        new ReadPermissionDenied({
          code: 'read_permission_denied',
          reason: 'A registered workload reads stock only as Availability relays it',
        }),
      );
