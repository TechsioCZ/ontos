/**
 * Actual record search, not MCP capability-description search and never a records-read snapshot: the one staff search
 * (`core.shell.search`, POST `/shell/search`) asked as the connection's verified principal. Which record types it
 * covers, and which records, is the staff search's own admission: the registered staff-search units, the principal's
 * read permissions in its company and the connection's granted modules. Nothing here keeps a second list of types.
 */
import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { ConnectionDescription } from '@app/shared-contracts/oauth-connections';
import { Context, Data, Effect, Option, Predicate, Schema } from 'effect';
import { HttpServerRequest } from 'effect/http';

import { OntosSearchRequestSchema } from '../../shared/browser-api.ts';
import { AgentReadRequestIdentity } from '../auth/agent-request-identity.ts';
import { ShellInstalledModuleCatalog } from '../modules/installed-module-catalog.ts';
import { ShellGovernedReads } from '../modules/shell-governed-reads.ts';
import { describeLiveGrant } from '../oauth-connections/connection-service.ts';
import { authenticateMcpRequest, connectionPrincipalContext } from './connection.ts';
import { ModuleUnavailable } from './module-unavailable.ts';
import { problemOf } from './module-problem.ts';

/** The staff search request: query text, Party filters and the continuation `next` of the previous page. */
export const RecordSearchInput = OntosSearchRequestSchema;

const RecordSearchRefusedError = Data.TaggedError('RecordSearchRefused')<{
  readonly code: 'record_search_reload_required' | 'record_search_restart' | 'record_search_unsupported';
  readonly message: string;
}>;
export type RecordSearchRefused = InstanceType<typeof RecordSearchRefusedError>;

const unavailable = (cause?: unknown) => {
  const failure = { message: 'Ověřená oprávnění pro hledání záznamů teď nejsou dostupná.' };
  return Schema.is(Schema.instanceOf(Error))(cause)
    ? new ModuleUnavailable({ ...failure, cause })
    : new ModuleUnavailable(failure);
};
const reloadRequired = () =>
  new RecordSearchRefusedError({
    code: 'record_search_reload_required',
    message: 'Kontext připojení nebo složení aplikace se změnilo. Načtěte nástroje znovu.',
  });
/** The staff search refused the request as asked: a stale continuation restarts, anything else is unsupported. */
const rejected = (code: 'cursor' | 'filter' | 'terms' | 'text') =>
  code === 'cursor'
    ? new RecordSearchRefusedError({
        code: 'record_search_restart',
        message: 'Pokračování hledání už neplatí. Hledejte znovu od první stránky (bez cursor).',
      })
    : new RecordSearchRefusedError({
        code: 'record_search_unsupported',
        message: 'Takové hledání není podporováno. Upravte text dotazu nebo vynechte filtry.',
      });

const sameConnectionContext = (current: ConnectionDescription, listed: ConnectionDescription): boolean =>
  current.grantId === listed.grantId &&
  current.tenantId === listed.tenantId &&
  current.legalEntityId === listed.legalEntityId &&
  current.acting.principalId === listed.acting.principalId &&
  current.client.clientId === listed.client.clientId &&
  current.compositionRevision === listed.compositionRevision;

const validBridgePrincipal = (
  principal: ReturnType<typeof connectionPrincipalContext>,
  current: ConnectionDescription,
): boolean =>
  Schema.is(Schema.toEncoded(TrustedPrincipalContextSchema))(principal) &&
  Schema.is(TrustedPrincipalContextSchema)(principal) &&
  principal.tenantId === current.tenantId &&
  principal.legalEntityId === current.legalEntityId &&
  principal.principalId === current.acting.principalId &&
  principal.connection.grantId === current.grantId &&
  current.status === 'active';

/** Re-enter the existing server verification/live-grant bridge; a tool argument is never authority. */
export const searchMcpRecords = Effect.fn('Mcp.searchRecords')(function* searchRecords(
  description: ConnectionDescription,
  input: typeof RecordSearchInput.Type,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const identity = yield* AgentReadRequestIdentity;
  if (request.headers['x-correlation-id'] !== identity.correlationId) {
    return yield* unavailable();
  }
  const token = /^Bearer\s+(?<token>\S+)$/iu.exec((request.headers['authorization'] ?? '').trim())?.groups?.['token'];
  if (token === undefined) {
    return yield* problemOf(401, { code: 'token_invalid' });
  }
  const live = yield* authenticateMcpRequest(token).pipe(
    Effect.flatMap(describeLiveGrant),
    Effect.mapError((cause) =>
      Predicate.isTagged(cause, 'ConnectionUnauthorized')
        ? problemOf(401, { code: 'token_invalid' })
        : unavailable(cause),
    ),
  );
  const current = live.description;
  // Compare authority facts, never labels. Admission below uses only the fresh grant, not the listed tool's rights.
  if (!sameConnectionContext(current, description)) {
    return yield* reloadRequired();
  }
  const principal = connectionPrincipalContext(live);
  // Validate the actual bridge output without decoding/coercing a caller-supplied object into trusted authority.
  if (!validBridgePrincipal(principal, current)) {
    return yield* unavailable();
  }
  const installed = yield* (yield* ShellInstalledModuleCatalog).load.pipe(Effect.mapError(unavailable));
  if (installed.composition.revision !== current.compositionRevision) {
    return yield* reloadRequired();
  }
  // The staff search answers the acting principal's own access, narrowed to the connection's granted modules.
  // Relevance, order, paging and the total stay the staff search's.
  return yield* (yield* ShellGovernedReads)
    .search({
      ...input,
      compositionRevision: installed.composition.revision,
      correlationId: identity.correlationId,
      // The MCP connection's principal is already decided: the cold path has nothing more to decide.
      decide: Effect.succeed(principal),
      principal,
    })
    .pipe(
      // A request without `purpose` is a discovery read, so the answer is a discovery page.
      Effect.flatMap((response) => ('results' in response ? Effect.succeed(response) : Effect.fail(unavailable()))),
      Effect.mapError((cause) => {
        if (Predicate.isTagged(cause, 'OntosSearchRequestRejected')) {
          return rejected(cause.code);
        }
        return Predicate.isTagged(cause, 'ReadPermissionDenied')
          ? problemOf(403, { code: 'read_permission_denied' })
          : unavailable(cause);
      }),
    );
});

/**
 * Request-bound port for the SDK's requirement-free callbacks. Only the MCP transport/composition boundary may
 * bind searchMcpRecords to real verified request services and a freshly captured release. Absence is unavailable,
 * never an invented principal or an unrestricted search fallback.
 */
export class McpRecordSearch extends Context.Service<
  McpRecordSearch,
  {
    readonly search: (
      description: ConnectionDescription,
      input: typeof RecordSearchInput.Type,
    ) => Effect.Effect<
      Effect.Success<ReturnType<typeof searchMcpRecords>>,
      Effect.Error<ReturnType<typeof searchMcpRecords>>
    >;
  }
>()('@app/shell-super-app/api/mcp/record-search/McpRecordSearch') {}

export const searchMcpRecordsTool = Effect.fn('Mcp.searchRecordsTool')(function* searchMcpRecordsTool(
  description: ConnectionDescription,
  input: typeof RecordSearchInput.Type,
) {
  const adapter = yield* Effect.serviceOption(McpRecordSearch);
  if (Option.isNone(adapter)) {
    return yield* unavailable();
  }
  return yield* adapter.value.search(description, input);
});
