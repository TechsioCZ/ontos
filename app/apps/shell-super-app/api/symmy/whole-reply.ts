import { Effect } from 'effect';
import { HttpClient, HttpClientError } from 'effect/http';

/**
 * Reads the whole reply of an owner before anything is made of it, in the time a record view gives its owner too: the
 * owner transport limits only the wait for its headers, and a connection that goes silent after them would hold every
 * later run. A reply that stops is none: the request is aborted and has failed. A write stays kept and is sent again as
 * it was.
 */
export const withWholeReply = HttpClient.tap((response) =>
  response.arrayBuffer.pipe(
    Effect.timeoutOrElse({
      duration: '30 seconds',
      orElse: () =>
        Effect.fail(
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              description: 'The reply stopped after its headers',
              request: response.request,
            }),
          }),
        ),
    }),
  ),
);
