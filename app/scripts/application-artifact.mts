import { Effect, Schema, Stream } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

import {
  ONTOS_MODULE_CONTRACT_MAX_BYTES,
  OntosDeploymentAppIdSchema,
} from '../packages/core-runtime/src/modules/manifest.ts';
import { ARTIFACT_FETCH_TIMEOUT } from './active-application-composition.mts';
import type { ObservedArtifact } from './active-application-composition.mts';

/** One required deployed artifact could not be observed; the complete publication fails. */
export class ActiveApplicationCompositionObservationError extends Schema.TaggedError<ActiveApplicationCompositionObservationError>()(
  'ActiveApplicationCompositionObservationError',
  { appId: OntosDeploymentAppIdSchema, cause: Schema.optional(Schema.Defect()), message: Schema.String },
) {}

export const unobservable = (appId: string, message: string) => (cause: unknown) =>
  new ActiveApplicationCompositionObservationError({ appId, cause, message });

/** Bounded, uncached fetch of the exact bytes one deployed service serves. */
interface ArtifactBody {
  readonly bytes: number;
  readonly chunks: readonly Uint8Array[];
}

export const fetchArtifact = Effect.fn('ActiveApplicationComposition.fetchArtifact')(function* fetchArtifact(
  appId: string,
  url: string,
) {
  const client = HttpClient.filterStatusOk(yield* HttpClient.HttpClient);
  const body = yield* client
    .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader('cache-control', 'no-cache')))
    .pipe(
      Effect.flatMap((response) =>
        Stream.runFoldEffect(
          response.stream,
          (): ArtifactBody => ({ bytes: 0, chunks: [] }),
          (previous, chunk) => {
            const bytes = previous.bytes + chunk.byteLength;
            return bytes > ONTOS_MODULE_CONTRACT_MAX_BYTES
              ? Effect.fail(
                  new ActiveApplicationCompositionObservationError({
                    appId,
                    message: `${url} exceeds the artifact size bound`,
                  }),
                )
              : Effect.succeed({ bytes, chunks: [...previous.chunks, chunk] });
          },
        ),
      ),
      Effect.mapError(unobservable(appId, `${url} could not be observed`)),
      Effect.timeoutOrElse({
        duration: ARTIFACT_FETCH_TIMEOUT,
        orElse: () =>
          Effect.fail(new ActiveApplicationCompositionObservationError({ appId, message: `${url} timed out` })),
      }),
    );
  const bytes = new Uint8Array(body.bytes);
  let offset = 0;
  for (const chunk of body.chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const artifact: ObservedArtifact = { bytes, url };
  return artifact;
});
