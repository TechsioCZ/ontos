import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import { declaredCallsIssues } from '../../../../packages/core-runtime/src/modules/module-dependency-contracts.ts';
import { ExecutionIdentitySchema } from '../../../../packages/core-runtime/src/sdk/index.ts';
import { selectCaller } from '../../../../packages/core-runtime/src/execution/requirements.ts';
import { Effect, Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { commerceCartManifest } from '../../vertical.manifest.ts';
import {
  orderCommitmentContextCalls,
  orderCommitmentContextRead,
} from '../../src/api/order-commitment-context.read.ts';
import {
  verifyPurchaseCandidateCalls,
  verifyPurchaseCandidateRead,
} from '../../src/api/verify-purchase-candidate.read.ts';

/*
 * AD-1 step 3: the Cart verifies the owner evidence of a candidate as the storefront workload of the request, signed-in
 * customers included. This pins the admission of the Read and the relay shape of every owner call it makes. The same
 * relay (a Read served to the storefront workload calls an owner Read that admits the calling module for that workload)
 * is what the Customer Context storefront purchasing context and the Availability current read already run on.
 */
it('admits only the Storefront API edge, acting for the storefront workload, to verify a candidate', () => {
  expect(verifyPurchaseCandidateRead.descriptor.accessActor).toMatchObject({
    callers: ['commerce-storefront-api'],
    subject: 'identity',
    subjectWorkloads: ['commerce.storefront-client'],
  });
  expect(verifyPurchaseCandidateRead.descriptor.accessDeclaration).toMatchObject({ risk: 'sensitive' });
});

it('declares every owner call of the Read in the manifest, relayed as the person of the request', () => {
  const issues = declaredCallsIssues({
    calls: verifyPurchaseCandidateCalls,
    consumerEntrypointKey: verifyPurchaseCandidateRead.descriptor.entrypoint.entrypointKey,
    consumerKind: 'read',
    registeredWorkloadCalls: [],
    requirements: commerceCartManifest.requirements,
  });
  expect(issues).toEqual([]);
  const requirements = (commerceCartManifest.requirements?.operations ?? []).filter(
    ({ entrypointKey }) => entrypointKey === verifyPurchaseCandidateRead.descriptor.entrypoint.entrypointKey,
  );
  expect(requirements).toHaveLength(Object.keys(verifyPurchaseCandidateCalls).length);
  for (const requirement of requirements) {
    expect(requirement.callers).toEqual([{ kind: 'person', legalEntityScope: 'subject' }]);
  }
});

it('declares the one owner call of the Order commitment context, to Customer Context, in the manifest (#1996)', () => {
  expect(
    declaredCallsIssues({
      calls: orderCommitmentContextCalls,
      consumerEntrypointKey: orderCommitmentContextRead.descriptor.entrypoint.entrypointKey,
      consumerKind: 'read',
      registeredWorkloadCalls: [],
      requirements: commerceCartManifest.requirements,
    }),
  ).toEqual([]);
  const requirements = (commerceCartManifest.requirements?.operations ?? []).filter(
    ({ entrypointKey }) => entrypointKey === orderCommitmentContextRead.descriptor.entrypoint.entrypointKey,
  );
  expect(requirements.map(({ provider }) => provider)).toEqual([
    {
      entrypointKey: 'commerce.customer-context.api.inventory-qualified-context',
      moduleId: 'commerce.customer-context',
      schemaVersion: '1',
    },
  ]);
});

it.effect('relays the storefront workload of the request, and never calls as a registered workload', () =>
  Effect.gen(function* relayedCaller() {
    const callers = [{ kind: 'person' as const, legalEntityScope: 'subject' as const }];
    const principal = yield* Schema.decodeUnknownEffect(TrustedPrincipalContextSchema)({
      authBindingId: '30000000-0000-4000-8000-000000000001',
      authContextRef: 'storefront-key',
      authMethod: 'api_key',
      legalEntityId: '70000000-0000-4000-8000-000000000001',
      principalId: '20000000-0000-4000-8000-0000000000a1',
      tenantId: '10000000-0000-4000-8000-000000000001',
      trustedStorefrontId: 'shop-a',
      trustedStorefrontResourceId: '80000000-0000-4000-8000-000000000001',
    });
    const facts = { principal, recoveryRequestHash: 'not-a-recovery' };
    const relayed = yield* selectCaller({ _tag: 'Request', via: 'person' }, callers, facts);
    expect(relayed).toEqual({ kind: 'person', legalEntityScope: 'subject' });
    // A request that is a verified workload still relays when the requirement declares no registered caller.
    const workload = yield* selectCaller({ _tag: 'Request', via: 'workload' }, callers, facts);
    expect(workload).toEqual({ kind: 'person', legalEntityScope: 'subject' });
    // The Action of the customer has no call at all: it decides on the receipt.
    const invocation = yield* Schema.decodeUnknownEffect(ExecutionIdentitySchema)({
      _tag: 'ActionInvocation',
      actionInvocationId: '00000000-0000-4000-8000-0000000000aa',
      actionKey: 'commerce.cart.add-cart-item',
      attempt: 1,
    });
    expect(Exit.isFailure(yield* Effect.exit(selectCaller(invocation, callers, facts)))).toBe(true);
  }),
);
