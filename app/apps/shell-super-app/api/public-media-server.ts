import { checkPublicMedia, openPublicMedia } from '@app/core-runtime/media/edge';
import { Effect } from 'effect';
import { HttpServerResponse } from 'effect/http';
import { HttpApiBuilder, HttpApiSchema } from 'effect/http-api';

import { ShellAuthenticationApi } from '../shared/api.ts';
import { PublicMediaNotFoundProblemSchema, PublicMediaUnavailableProblemSchema } from '../shared/public-media-api.ts';

/*
 * The handler of the anonymous public media route (D27, #1722, #1730). It authenticates nobody and reads nothing but
 * the current grant of the asked public id; what it may answer is decided in Core Media.
 */

const PROBLEM_TYPE = 'about:blank';
const noStore = { 'cache-control': 'no-store' } as const;

const notFound = Effect.fail(
  HttpApiSchema.withHeaders({
    body: PublicMediaNotFoundProblemSchema.make({
      detail: 'No published image answers this address.',
      status: 404,
      title: 'Not found',
      type: PROBLEM_TYPE,
    }),
    headers: noStore,
  }),
);

const unavailable = Effect.fail(
  HttpApiSchema.withHeaders({
    body: PublicMediaUnavailableProblemSchema.make({
      detail: 'The image is temporarily unavailable.',
      retryable: true,
      status: 503,
      title: 'Temporarily unavailable',
      type: PROBLEM_TYPE,
    }),
    headers: noStore,
  }),
);

export const publicMediaGroupLive = HttpApiBuilder.group(ShellAuthenticationApi, 'corePublicMedia', (handlers) =>
  handlers.handle(
    'publicMedia',
    Effect.fn('publicMediaGroupLive.publicMedia')(
      function* servePublicMedia({ params, request }) {
        // HEAD falls back to this GET route: it stats the stored object and reads no byte.
        if (request.method === 'HEAD') {
          const { headers } = yield* checkPublicMedia(params.publicId);
          return HttpServerResponse.empty({ headers, status: 200 });
        }
        const { body, headers } = yield* openPublicMedia(params.publicId);
        return HttpServerResponse.stream(body, { headers });
      },
      Effect.catchTags({ MediaAssetNotFound: () => notFound, MediaUnavailable: () => unavailable }),
    ),
  ),
);
