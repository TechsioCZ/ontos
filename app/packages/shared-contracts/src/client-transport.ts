import { Context } from 'effect';
import type { HttpClient } from 'effect/http';

/** Explicit native transport for one governed invocation; never inferred from an ambient HTTP client. */
export class GovernedClientTransport extends Context.Service<GovernedClientTransport, HttpClient.HttpClient>()(
  '@app/shared-contracts/client-transport/GovernedClientTransport',
) {}
