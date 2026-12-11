/**
 * The pinned request-surface sources of a channel edge (ADR-0034, ADR-0037): the JSON body seam its `api/index.ts`
 * runs ahead of route admission, and its whole server guard, `server/modern.server.ts`. The boundary check compares
 * both with the unit's files, whitespace aside for the seam and verbatim for the guard.
 */

/**
 * The one hook a channel runtime may run ahead of route admission, as `interceptRequest: leaveJsonBodyToHttpApi` in its
 * `api/index.ts`; the boundary compares it verbatim, whitespace aside.
 */
export const CHANNEL_JSON_BODY_SEAM = `const leaveJsonBodyToHttpApi = <Answer>({
  next,
  request,
}: {
  readonly next: () => Answer;
  readonly request: Request;
}) => {
  if (request.headers.get('content-type')?.toLowerCase().includes('application/json') === true) {
    request.headers.delete('content-type');
  }
  request.headers.delete('x-modernjs-data-envelope');
  return next();
};
`;

/** The server guard of a channel edge, kept exactly as written here: the boundary compares the whole file. */
export const renderChannelEdgeServerGuard = (
  appId: string,
): string => `import type effectServerPlugin from '@modern-js/plugin-bff-extensions/effect-server';
import { Schema } from 'effect';

// The bundled runtime carries the composition: the Node output keeps contract packages as TypeScript sources,
// which a plain require of the shared composition root could not load.
import apiRuntime, { storefrontMethodCarriesBody, storefrontPreflightAnswer } from '../api/index.ts';

/**
 * The framework buffers and parses a JSON body of any size before routing or authentication. Only a change of a
 * published channel path with a declared length under this bound keeps its body; every other body is dropped unread
 * before the BFF handler sees the request; a body of no declared length is declared over this bound, so the route
 * refuses it as too large. A route's own configured limit, which may not exceed this bound, applies after authentication.
 */
export const MAX_CHANGE_BODY_BYTES = 65_536;

const CONTENT_LENGTH = 'content-length';
const TRANSFER_ENCODING = 'transfer-encoding';
const isDeclaredLength = Schema.is(Schema.String.check(Schema.isPattern(/^\\d{1,15}$/u)));

/** Every route the mounted composition publishes, at its full path; a \`:name\` selector takes one segment. */
const publishedRoutes = Object.values(apiRuntime.api.groups).flatMap((group) =>
  Object.values<{ readonly method: string; readonly path: string }>(group.endpoints).map(({ method, path }) => {
    const selected = path.replaceAll(/:[A-Za-z][A-Za-z0-9]*/gu, '[^/]+');
    return { method, pathname: new RegExp(\`^/${appId}-api\${selected}$\`, 'u') };
  }),
);

/** Every change the mounted composition publishes. */
const publishedChanges = publishedRoutes.filter(({ method }) => storefrontMethodCarriesBody(method));

const isBoundedChange = (request: Request): boolean => {
  const declared = request.headers.get(CONTENT_LENGTH);
  const mediaType = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  const { pathname } = new URL(request.url);
  return (
    publishedChanges.some((change) => change.method === request.method && change.pathname.test(pathname)) &&
    mediaType === 'application/json' &&
    request.headers.get(TRANSFER_ENCODING) === null &&
    isDeclaredLength(declared) &&
    Number(declared) <= MAX_CHANGE_BODY_BYTES
  );
};

export const withoutRequestBody = (request: Request): Request => {
  if (request.method === 'GET' || request.method === 'HEAD' || isBoundedChange(request)) {
    return request;
  }
  const headers = new Headers(request.headers);
  const declared = headers.get(CONTENT_LENGTH);
  if (headers.get(TRANSFER_ENCODING) !== null) {
    // A body of no declared length cannot be bounded unread, so it is declared over the ceiling and the route refuses it.
    headers.set(CONTENT_LENGTH, String(MAX_CHANGE_BODY_BYTES + 1));
  } else if (!isDeclaredLength(declared) || Number(declared) <= MAX_CHANGE_BODY_BYTES) {
    // An oversize length stays declared, so route admission answers it as too large.
    headers.delete(CONTENT_LENGTH);
  }
  headers.delete('content-type');
  headers.delete(TRANSFER_ENCODING);
  // \`request.body\` is never touched: on Node, reading the property already starts the upload.
  return new Request(request.url, { headers, method: request.method, signal: request.signal });
};

/**
 * Answers the CORS preflight of a published route itself (ADR-0039); otherwise swaps the request before the rest of the
 * chain, the BFF handler included, reads it.
 */
const dropBody = <Rest>(context: { readonly req: { raw: Request } }, next: () => Rest): Rest | Response => {
  const preflight = storefrontPreflightAnswer(context.req.raw, publishedRoutes);
  if (preflight !== undefined) {
    return new Response(null, preflight);
  }
  context.req.raw = withoutRequestBody(context.req.raw);
  return next();
};

/** Ahead of every route of this api-only server. */
export const requestBodyGuard = {
  handler: dropBody,
  method: 'all',
  name: 'ontos:drop-channel-request-bodies',
  order: 'pre',
  path: '*',
} as const;

const dropRequestBodies: ReturnType<typeof effectServerPlugin> = {
  name: 'ontos:drop-channel-request-bodies',
  setup(api) {
    api.onPrepare(() => {
      api.getServerContext().middlewares.push(requestBodyGuard);
    });
  },
};

export default { plugins: [dropRequestBodies] };
`;
