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

/** Only a localized resource response can supply a rendered page. */
const RESOURCE_READ = /\/storefront\/v1\/(?:product-details|articles|homepage)(?:\?|$)/u;

export const answeredRead = ({ path = '', status }: { readonly path?: string | undefined; readonly status: number }) =>
  status === 200 && RESOURCE_READ.test(path);

/** Whether the call carried the token of that client Principal. */
export const madeBy = (principalId: string, { request }: RelayedCall) =>
  Option.contains(subjectOfBearer(request.headers?.['authorization']), principalId);
