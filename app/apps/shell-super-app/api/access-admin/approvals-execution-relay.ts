import { executeApprovedCreateBrandWithAuthorization } from '@app/catalog/api/client';
import { Effect, Layer, Option, Redacted, Schema, flow } from 'effect';

import { dispatchModuleApiRequest } from '../../src/module-api/transport.ts';
import { ApprovalPortUnavailableSchema } from './approvals-contract.ts';
import { AccessApprovalsExecution, ApprovalExecutionRefusedSchema } from './approvals-execution.ts';
import type { AccessApprovalsExecutionService, ApprovalExecutionFailure } from './approvals-execution.ts';
import { ApprovedOwnerCalls } from './approvals-owner-calls.ts';

/*
 * The one relay that runs an approved command at its owner. It is a finite table: an Action is here
 * only when its owner publishes the approved-command operation and binds the mandate dispatch, and the
 * transport forwards nothing but those operations.
 */

const relayOrigin = 'https://approval-execution-relay.invalid';
const shellApiMount = '/shell-super-app-api';
const releasePath = /^\/module-api\/(?<owner>[a-z][a-z0-9-]*)\/[^/?#\\]+\/(?<prefix>[a-z][a-z0-9-]*-api)$/u;

interface ApprovedOperation {
  readonly audience: string;
  readonly path: string;
  readonly run: (input: {
    readonly assertion: string;
    readonly baseUrl: URL;
    readonly compositionRevision: string;
    readonly mandateId: string;
    readonly requestCorrelation: string;
  }) => Effect.Effect<unknown, unknown>;
}

const approvedOperations: ReadonlyMap<string, ApprovedOperation> = new Map([
  [
    'commerce.catalog.create-brand',
    {
      audience: 'catalog',
      path: 'catalog/actions/create-brand/execute-approved',
      run: ({ assertion, baseUrl, compositionRevision, mandateId, requestCorrelation }) =>
        executeApprovedCreateBrandWithAuthorization(mandateId, `Bearer ${assertion}`, requestCorrelation, {
          baseUrl,
          compositionRevision,
        }),
    },
  ],
]);

/** The owner a release path names, only when its API prefix is that owner's own. */
const releaseOwner = (pathname: string): string | undefined => {
  const groups = releasePath.exec(pathname)?.groups;
  const owner = groups?.['owner'];
  return groups?.['prefix'] === `${owner}-api` ? owner : undefined;
};

const notForwarded = () => ApprovalPortUnavailableSchema.make({ reason: 'the approved operation was not forwarded' });

/** Only an approved operation of its own owner reaches the release transport. */
export const forwardApprovalExecutionRelease = Effect.fn('ApprovalExecutionRelay.forward')(function* forward(
  input: RequestInfo | URL,
  init?: RequestInit,
) {
  const request = new Request(input, init);
  const url = new URL(request.url);
  const segments = url.pathname.split('/');
  const owner = releaseOwner(segments.slice(0, 5).join('/'));
  const operation = segments.slice(5).join('/');
  if (
    url.origin !== relayOrigin ||
    owner === undefined ||
    ![...approvedOperations.values()].some((one) => one.audience === owner && one.path === operation) ||
    url.search !== '' ||
    request.method !== 'POST'
  ) {
    return yield* Effect.fail(notForwarded());
  }
  return yield* dispatchModuleApiRequest(request);
});

/** The issuer's release URL on the relay origin, only for the owner the operation names. */
const relayBaseUrl = (apiBaseUrl: string, owner: string): Option.Option<URL> => {
  const relative = apiBaseUrl.slice(shellApiMount.length);
  if (!apiBaseUrl.startsWith(shellApiMount) || releaseOwner(relative) !== owner) {
    return Option.none();
  }
  const url = new URL(relative, relayOrigin);
  return url.pathname === relative ? Option.some(url) : Option.none();
};

const OwnerRefusalSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  status: Schema.Int.check(Schema.isBetween({ maximum: 499, minimum: 400 })),
});
const decodeOwnerRefusal = Schema.decodeUnknownOption(OwnerRefusalSchema);

/** An owner's own client error is a refusal; a lost reply or anything else is unavailability. */
const executionFailureOf = flow(
  decodeOwnerRefusal,
  Option.match({
    onNone: (): ApprovalExecutionFailure =>
      ApprovalPortUnavailableSchema.make({ reason: 'the owner execution answered no usable reply' }),
    onSome: ({ code, status }): ApprovalExecutionFailure =>
      ApprovalExecutionRefusedSchema.make({ code: code ?? 'refused', status }),
  }),
);

/** The finite relay over the application root's owner calls. */
export const ApprovalExecutionRelayLive: Layer.Layer<AccessApprovalsExecution, never, ApprovedOwnerCalls> =
  Layer.effect(
    AccessApprovalsExecution,
    Effect.gen(function* approvalExecutionRelay() {
      const ownerCalls = yield* ApprovedOwnerCalls;
      const service: AccessApprovalsExecutionService = {
        execute: Effect.fn('ApprovalExecutionRelay.execute')(function* executeApproved({
          actionKey,
          headers,
          mandateId,
        }) {
          const operation = approvedOperations.get(actionKey);
          if (operation === undefined) {
            return yield* Effect.fail(notForwarded());
          }
          const issued = yield* ownerCalls.issue({ audience: operation.audience, headers });
          const baseUrl = relayBaseUrl(issued.apiBaseUrl, operation.audience);
          if (Option.isNone(baseUrl)) {
            return yield* Effect.fail(notForwarded());
          }
          const call = operation.run({
            assertion: Redacted.value(issued.assertion),
            baseUrl: baseUrl.value,
            compositionRevision: issued.compositionRevision,
            mandateId,
            requestCorrelation: headers.get('x-correlation-id') ?? `access-approval-${mandateId}`,
          });
          return yield* ownerCalls.send(call).pipe(
            Effect.tapError((failure) =>
              Effect.logWarning('An approved command was not answered as executed', actionKey, failure),
            ),
            Effect.mapError(executionFailureOf),
            Effect.asVoid,
          );
        }),
        supports: (actionKey) => approvedOperations.has(actionKey),
      };
      return Object.freeze(service);
    }),
  );
