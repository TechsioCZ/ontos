import { eq } from 'drizzle-orm';
import { Config, Console, Effect, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { PrincipalIdSchema, TenantIdSchema } from '../packages/core-runtime/src/access/ids.ts';
import { applicationCompositionAuthority } from '../packages/core-runtime/src/db/schema.ts';
import type { CoreDatabaseExecutor } from '../packages/core-runtime/src/db/types.ts';
import { GatewayContextResponseSchema, shellGatewayContextContract } from '../packages/shared-contracts/src/index.ts';
import { StorefrontClientCommandError } from './storefront-client-error.mts';

/*
 * What the storefront operator commands share: the shape of their arguments, and who the operator is. The operator is
 * authenticated by their own managed API key (`ONTOS_OPERATOR_API_KEY`), so a record names that Principal, never free
 * text.
 */

const LOWERCASE_PATTERN = /^[^A-Z]*$/u;
const MAX_REASON_LENGTH = 500;
const REGISTRY_AUDIENCE = 'storefront-registry';

export const lowercase = Schema.isPattern(LOWERCASE_PATTERN);
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
/** The operator's API key travels to this origin, so clear text is for a Shell on this machine only. */
export const ShellOriginSchema = Schema.URLFromString.check(
  Schema.makeFilter((url) =>
    (url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname))) &&
    url.pathname === '/' &&
    url.search === ''
      ? undefined
      : 'The Shell origin is a bare https origin, or http on localhost, 127.0.0.1 or ::1',
  ),
);
/** Why, as one line of bounded length. */
export const ReasonSchema = Schema.Trim.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_REASON_LENGTH),
  Schema.isPattern(/^[^\r\n\t]*$/u),
);
export const REASON_REQUIREMENT = `a single-line --reason of at most ${String(MAX_REASON_LENGTH)} characters`;

const OperatorClaimsSchema = Schema.Struct({
  principal: Schema.Struct({ principalId: PrincipalIdSchema, tenantId: TenantIdSchema }),
});
const decodeClaims = Schema.decodeUnknownEffect(Schema.fromJsonString(OperatorClaimsSchema));

/** The Principal and Tenant the Shell signed into the operator's own assertion; the Registry checks them again. */
const claimsOf = (token: string) =>
  Effect.fromNullishOr(token.split('.')[1]).pipe(
    Effect.flatMap((payload) => decodeClaims(Buffer.from(payload, 'base64url').toString('utf-8'))),
    Effect.mapError(() => new StorefrontClientCommandError({ reason: 'The Shell issued an unreadable assertion' })),
  );

const unreachable = (what: string) => (error: { readonly _tag: string }) =>
  new StorefrontClientCommandError({ reason: `${what} failed (${error._tag}); nothing was recorded by this step` });

/** The operator's own context for the Registry: its API key, never a flag, so it cannot reach shell history. */
export const operatorRegistryContext = Effect.fn('StorefrontOperator.registryContext')(
  function* registryContext(input: {
    readonly activeCompositionRevision: Effect.Effect<string, StorefrontClientCommandError>;
    readonly shellOrigin: URL;
    readonly tenantId: string;
  }) {
    const key = yield* Config.Redacted('ONTOS_OPERATOR_API_KEY').pipe(
      Effect.mapError(
        () =>
          new StorefrontClientCommandError({
            reason: 'Set ONTOS_OPERATOR_API_KEY to the operator’s own managed API key',
          }),
      ),
    );
    const compositionRevision = yield* input.activeCompositionRevision;
    const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
    const request = HttpClientRequest.post(
      new URL(shellGatewayContextContract.issueApiKeyGatewayContextPath, input.shellOrigin).toString(),
    ).pipe(
      HttpClientRequest.setHeader('x-api-key', Redacted.value(key)),
      HttpClientRequest.bodyJsonUnsafe({ audience: REGISTRY_AUDIENCE, compositionRevision }),
    );
    const context = yield* client.execute(request).pipe(
      Effect.flatMap((response) => response.json),
      Effect.flatMap(Schema.decodeUnknownEffect(GatewayContextResponseSchema)),
      Effect.mapError(unreachable('The Shell refused the operator’s API key or')),
    );
    const claims = yield* claimsOf(context.token);
    if (claims.principal.tenantId !== input.tenantId) {
      return yield* new StorefrontClientCommandError({
        reason: 'The operator’s API key belongs to another Tenant than --tenant-id; nothing was changed',
      });
    }
    return {
      authorization: `Bearer ${context.token}`,
      baseUrl: new URL(context.apiBaseUrl, input.shellOrigin).toString(),
      compositionRevision: context.compositionRevision,
      operatorPrincipalId: claims.principal.principalId,
    };
  },
);

/** The composition a Shell context must name, read over the administrative connection. */
export const activeCompositionRevision = (executor: CoreDatabaseExecutor) =>
  executor
    .select({ revision: applicationCompositionAuthority.revision })
    .from(applicationCompositionAuthority)
    .where(eq(applicationCompositionAuthority.authorityKey, 'active'))
    .pipe(
      Effect.mapError(() => new StorefrontClientCommandError({ reason: 'The active composition could not be read' })),
      Effect.flatMap(([row]) =>
        row === undefined
          ? Effect.fail(new StorefrontClientCommandError({ reason: 'No application composition is active' }))
          : Effect.succeed(row.revision),
      ),
    );

export const listed = (workloadKeys: readonly string[]) =>
  workloadKeys.length === 0 ? 'none' : workloadKeys.join(', ');

/** The runtime logs a typed failure without its fields, so the operator is told the reason first. */
export const sayWhy = <Value, Failure extends { readonly reason: string }, Requirements>(
  effect: Effect.Effect<Value, Failure, Requirements>,
) => Effect.tapError(effect, ({ reason }) => Console.error(`Nothing was changed: ${reason}`));
