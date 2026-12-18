import { Option, Schema } from 'effect';
import { decodeJwt } from 'jose';

import type { RelayedCall } from './owner-relay.ts';

/* Who made an owner call, read from the token it carried. */

const SubjectSchema = Schema.Struct({ sub: Schema.String });

/** The Principal a bearer token names, where it is a token that names one. */
export const subjectOfBearer = (authorization = '') =>
  Option.flatMap(Option.liftThrowable(decodeJwt)(authorization.replace(/^Bearer /u, '')), (claims) =>
    Schema.decodeUnknownOption(SubjectSchema)(claims),
  ).pipe(Option.map(({ sub }) => sub));

/** Rendered detail reads encode the public address in the resource key. Only the collection takes a path query. */
export const localizedRead = (path: string) => {
  const [route, search] = path.split('?');
  const [, endpoint = ''] = (route ?? '').split('/storefront/v1/');
  const query = new URLSearchParams(search);
  if ((query.get('host') ?? '') === '' || query.has('resource')) {
    return null;
  }
  if (endpoint === 'contents') {
    const address = query.get('path');
    return address?.startsWith('/') === true && !query.has('homepageUses') ? { address, endpoint, query } : null;
  }
  if (!/^(?:products|contents)\/%2[Ff][^/]*$/u.test(endpoint) || query.has('path')) {
    return null;
  }
  const [, key = ''] = endpoint.split('/');
  const address = Option.getOrNull(Option.liftThrowable(decodeURIComponent)(key));
  return address === null ? null : { address, endpoint, query };
};

export const answeredRead = ({ path = '', status }: { readonly path?: string | undefined; readonly status: number }) =>
  status === 200 && localizedRead(path) !== null;

/** Whether the call carried the token of that client Principal. */
export const madeBy = (principalId: string, { request }: RelayedCall) =>
  Option.contains(subjectOfBearer(request.headers?.['authorization']), principalId);
