import { Effect, Option, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { SEARCH_MEDIA_TYPE, SearchAnswerSchema, SearchQuestionSchema } from './search-wire.ts';
import type { SearchAnswer, SearchQuestion } from './search-wire.ts';

const decode = Schema.decodeUnknownOption(SearchAnswerSchema);
const encode = Schema.encodeEffect(Schema.fromJsonString(SearchQuestionSchema));
export const askSearch = Effect.fn('StorefrontSearch.ask')(
  function* ask(address: string, question: SearchQuestion) {
    const client = yield* HttpClient.HttpClient;
    const body = yield* encode(question);
    const response = yield* client.execute(
      HttpClientRequest.post(address).pipe(
        HttpClientRequest.setHeader('accept', SEARCH_MEDIA_TYPE),
        HttpClientRequest.bodyText(body, 'application/json'),
      ),
    );
    if (response.status !== 200 || !(response.headers['content-type'] ?? '').startsWith(SEARCH_MEDIA_TYPE)) {
      return Option.none<SearchAnswer>();
    }
    return decode(yield* response.json);
  },
  Effect.timeout('10 seconds'),
  Effect.orElseSucceed(() => Option.none<SearchAnswer>()),
);
