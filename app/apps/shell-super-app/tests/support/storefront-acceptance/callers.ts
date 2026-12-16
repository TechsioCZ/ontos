import { Option, Schema } from 'effect';
import { decodeJwt } from 'jose';

import type { RelayedCall } from './owner-relay.ts';
import type { WorldClient } from './world.ts';

/* Who made an owner call, read from the token it carried. */

const SubjectSchema = Schema.Struct({ sub: Schema.String });

/** The Principal a bearer token names, where it is a token that names one. */
export const subjectOfBearer = (authorization = '') =>
  Option.flatMap(Option.liftThrowable(decodeJwt)(authorization.replace(/^Bearer /u, '')), (claims) =>
    Schema.decodeUnknownOption(SubjectSchema)(claims),
  ).pipe(Option.map(({ sub }) => sub));

/** Reads of the deployment's own setup: a page that made only these read nothing of what it shows. */
const SETUP_READ = /\/storefront\/v1\/context(?:\?|$)/u;

/** Whether an owner call answered a read of content: a 2xx of anything but the deployment's host bindings and context. */
export const answeredRead = ({ path = '', status }: { readonly path?: string | undefined; readonly status: number }) =>
  status >= 200 && status < 300 && (!SETUP_READ.test(path) || new URLSearchParams(path.split('?')[1]).has('language'));

/** Whether the call carried the token of that client Principal. */
export const madeBy = (principalId: string, { request }: RelayedCall) =>
  Option.contains(subjectOfBearer(request.headers?.['authorization']), principalId);

/**
 * What an owner may state to the deployment that called it: the ids of the Tenant and the application of the client its
 * token names, and nothing for a token of no client of the run. The leak scan still looks for every other id.
 */
export const ownIdsOf = (
  clients: readonly Pick<WorldClient, 'applicationUuid' | 'principalId' | 'tenantId'>[],
  { request }: RelayedCall,
): readonly string[] | undefined => {
  const subject = Option.getOrUndefined(subjectOfBearer(request.headers?.['authorization']));
  const caller = clients.find(({ principalId }) => principalId === subject);
  return caller === undefined ? undefined : [caller.tenantId, caller.applicationUuid];
};
