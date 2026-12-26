import { Effect, FileSystem, Path, Schema } from 'effect';
import type { Redacted } from 'effect';
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http';

import { STRIPE_MAPPED_EVENT_TYPES } from '../../verticals/payment/shared/stripe-events.ts';
import { refuse } from './plan.mts';

const api = 'https://api.stripe.com/v1';
const endpoints = `${api}/webhook_endpoints`;
const Account = Schema.Struct({ id: Schema.String.check(Schema.isPattern(/^acct_[A-Za-z0-9]{1,64}$/u)) });
const endpointId = Schema.String.check(Schema.isPattern(/^we_\w+$/u)).pipe(Schema.brand('StripeWebhookEndpointId'));
const signingSecret = Schema.RedactedFromValue(Schema.String.check(Schema.isPattern(/^whsec_\S+$/u)));
const Endpoint = Schema.Struct({
  enabled_events: Schema.Array(Schema.String),
  id: endpointId,
  livemode: Schema.Literal(false),
  status: Schema.String,
  url: Schema.String,
});
const Created = Schema.Struct({ ...Endpoint.fields, secret: signingSecret });
const Page = Schema.Struct({ data: Schema.Array(Endpoint), has_more: Schema.Boolean });
const Receipt = Schema.fromJsonString(Schema.Struct({ endpointId, webhookSigningSecret: signingSecret }));

const stripe = <S extends Schema.Top>(
  key: Redacted.Redacted,
  request: HttpClientRequest.HttpClientRequest,
  schema: S,
) =>
  HttpClient.execute(HttpClientRequest.bearerToken(request, key)).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
    Effect.timeout('20 seconds'),
    Effect.mapError(() =>
      refuse(`Stripe ${request.method} failed. Check TEST key permissions and endpoint configuration.`),
    ),
  );
export const stripeAccount = (key: Redacted.Redacted) => stripe(key, HttpClientRequest.get(`${api}/account`), Account);

const findEndpoint = Effect.fn('StripeSetup.findEndpoint')(function* findEndpoint(key: Redacted.Redacted, url: string) {
  let after: string | undefined;
  let found: typeof Endpoint.Type | undefined;
  while (true) {
    const request = HttpClientRequest.get(endpoints, { urlParams: { starting_after: after } });
    const page = yield* stripe(key, request, Page);
    for (const endpoint of page.data) {
      if (endpoint.url === url) {
        if (found !== undefined) {
          return yield* refuse('Multiple Stripe endpoints already use this route.');
        }
        found = endpoint;
      }
    }
    if (!page.has_more) {
      return found;
    }
    const next = page.data.at(-1)?.id;
    if (next === undefined || next === after) {
      return yield* refuse('Invalid Stripe endpoint listing.');
    }
    after = next;
  }
});

const matches = (endpoint: typeof Endpoint.Type, url: string) =>
  endpoint.url === url &&
  endpoint.status === 'enabled' &&
  endpoint.enabled_events.length === STRIPE_MAPPED_EVENT_TYPES.length &&
  STRIPE_MAPPED_EVENT_TYPES.every((event) => endpoint.enabled_events.includes(event));

/** Stripe only discloses the signing secret on create. Never guess which endpoint an existing file belongs to. */
export const ensureWebhook = Effect.fn('StripeSetup.ensureWebhook')(function* ensureWebhook(
  key: Redacted.Redacted,
  binding: { readonly bindingId: string; readonly notificationUrl: string },
  file: string,
  enable: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const url = binding.notificationUrl;
  const existing = yield* findEndpoint(key, url);
  if (existing !== undefined) {
    if (!matches(existing, url) || !(yield* fs.exists(file))) {
      return yield* refuse(
        'Existing endpoint differs or its signing secret file is missing. Restore it before proceeding.',
      );
    }
    const info = yield* fs.lstat(file);
    if (info.type !== 'File' || info.mode % 0o1000 !== 0o600) {
      return yield* refuse('Expected a regular mode-600 signing secret file.');
    }
    const receipt = yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Receipt)));
    if (receipt.endpointId !== existing.id) {
      return yield* refuse('The saved signing secret belongs to another endpoint.');
    }
    return yield* Effect.void;
  }
  if (enable) {
    return yield* refuse('First run --apply without --enable, then install the provider credentials.');
  }
  if (yield* fs.exists(file)) {
    return yield* refuse('Refusing to overwrite an existing secret file.');
  }
  // Verify the output directory before issuing a one-time secret. Publish the completed file without clobbering.
  const temporary = yield* fs.makeTempFileScoped({ directory: path.dirname(file) });
  yield* fs.chmod(temporary, 0o600);
  const request = HttpClientRequest.post(endpoints).pipe(
    HttpClientRequest.setHeader('idempotency-key', `ontos-stripe-test-${binding.bindingId}`),
    HttpClientRequest.bodyUrlParams({ 'enabled_events[]': STRIPE_MAPPED_EVENT_TYPES, url }),
  );
  const endpoint = yield* stripe(key, request, Created);
  const receipt = yield* Schema.encodeEffect(Receipt)({
    endpointId: endpoint.id,
    webhookSigningSecret: endpoint.secret,
  });
  yield* fs.writeFileString(temporary, receipt);
  yield* fs.link(temporary, file);
  if (!matches(endpoint, url)) {
    return yield* refuse('Stripe did not confirm the requested endpoint and event set.');
  }
  return yield* Effect.void;
});
