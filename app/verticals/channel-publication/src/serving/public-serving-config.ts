import { Context, Schema } from 'effect';
import type { Duration } from 'effect';

/** The deployment's numbers would let streams exhaust the pool they run on, or admit no stream at all. */
const misconfiguredFields = {
  databasePoolSize: Schema.Number,
  maxConcurrentResponses: Schema.Number,
  maxStreamsPerPublication: Schema.Number,
};
const misconfiguredContract = Schema.TaggedStruct('PublicServingMisconfigured', misconfiguredFields);
export const PublicServingMisconfigured = Schema.TaggedError<typeof misconfiguredContract.Type>()(
  'PublicServingMisconfigured',
  misconfiguredFields,
);

/** What the deployment supplies. */
export class PublicServingConfig extends Context.Service<
  PublicServingConfig,
  {
    /** The longest a reader may take for one further chunk of a stream: below this rate the transfer is aborted. */
    readonly chunkDeadline: Duration.Duration;
    /** The size of the pool of the `PgClient` the service runs on; the client does not expose it. */
    readonly databasePoolSize: number;
    /**
     * How many responses may stream at once. Only a document of more than one chunk streams: it holds one pooled
     * connection for its transfer and asks the gate on another before every further chunk, so this must be at least one
     * and below `databasePoolSize`, else the service is not built. A stream over the bound is answered 503 at once;
     * an answer whose bytes are already in memory, or that has none, takes no place. As many requests may look their
     * document up at once: each holds one connection and asks Core on another. The next waits up to a second, then 503.
     */
    readonly maxConcurrentResponses: number;
    /** How many of them one publication may hold, so that the readers of one address never take every place. */
    readonly maxStreamsPerPublication: number;
    /** The longest a stream may hold its connection. A resource bound for slow readers, not a validity period. */
    readonly responseDeadline: Duration.Duration;
  }
>()('@app/channel-publication/serving/public-serving-config/PublicServingConfig') {}
