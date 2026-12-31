import { observeRuntimeJob } from '@app/core-runtime/observability/runtime-jobs';
import type { DatabaseConfigError, DatabaseConnectionError } from '@app/core-runtime';
import { akrosActivationPreview } from '@app/email-dispatch/akros-activation';
import type { dispatchEmailBatch } from '@app/email-dispatch/dispatcher';
import type { DeliveryReadScope, listDeliveries } from '@app/email-dispatch/deliveries';
import { emailEnvironment, emailTransport } from '@app/email-dispatch/transport';
import {
  EmailDeliveryReceiptsResponseSchema,
  EmailDeliverySourceSchema,
  EmailProviderViewSchema,
  EmailReceiptsApi,
  EmailReceiptsAuthenticationProblemSchema,
  EmailReceiptsForbiddenProblemSchema,
  EmailReceiptsInvalidProblemSchema,
} from '@app/email-dispatch/receipt-api';
import { SourceSyncProcessingPolicySchema } from '@app/privacy-contracts/domain/source-sync-processing-policy';
import {
  EmailPreviewAuthenticationProblemSchema,
  EmailPreviewForbiddenProblemSchema,
  EmailPreviewsApi,
} from '@app/shared-contracts/akros-activation-preview';
import { Context, Effect, Option, Redacted, Schema } from 'effect';
import type { Digest } from 'effect/crypto';
import { Cookies, HttpEffect, HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { HttpApiBuilder } from 'effect/http-api';
import {
  withEmailDispatchFailure,
  withEmailPreviewFailure,
  withEmailProviderFailure,
  withEmailReceiptFailure,
} from './http-error-seam.ts';
import { AuthenticationService } from '../auth/service.ts';
import { ShellAuthenticationApi } from '../../shared/api.ts';

export type EmailDeliveryQuery = Parameters<typeof listDeliveries>[0];
type EmailDeliveryRead = ReturnType<typeof listDeliveries>;

interface EmailDeliveryRequestOperations {
  readonly dispatch: Effect.Effect<
    Effect.Success<typeof dispatchEmailBatch>,
    Effect.Error<typeof dispatchEmailBatch> | DatabaseConfigError | DatabaseConnectionError,
    Digest.Digest
  >;
  readonly list: (
    query: EmailDeliveryQuery,
  ) => Effect.Effect<
    Effect.Success<EmailDeliveryRead>,
    Effect.Error<EmailDeliveryRead> | DatabaseConfigError | DatabaseConnectionError
  >;
}

/** The application root supplies delivery operations scoped to each request; acquiring the service opens no database pool. */
export class EmailDeliveryRequests extends Context.Service<EmailDeliveryRequests, EmailDeliveryRequestOperations>()(
  '@app/shell-super-app/api/email/transport/EmailDeliveryRequests',
) {}

type ResponseStatus = NonNullable<HttpServerResponse.Options['status']>;

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Json));
const json = Effect.fn('EmailTransport.json')(function* jsonResponse(
  body: Schema.Json,
  status: ResponseStatus = 200,
  cookies: readonly string[] = [],
) {
  const encoded = yield* encodeJson(body);
  return HttpServerResponse.text(encoded, {
    contentType: 'application/json; charset=utf-8',
    cookies: Cookies.fromSetCookie(cookies),
    headers: { 'cache-control': 'no-store' },
    status,
  });
});

export const parseDeliveryQuery = (url: URL) => {
  const source = Option.getOrUndefined(
    Schema.decodeUnknownOption(EmailDeliverySourceSchema)(url.searchParams.get('source')),
  );
  const subjectIds = url.searchParams.getAll('subjectId');
  const subjectNumbers = url.searchParams.getAll('subjectNumber');
  const all = [...subjectIds, ...subjectNumbers];
  if (
    source === undefined ||
    all.length === 0 ||
    all.length > 200 ||
    all.some((value) => value.length === 0 || value.length > 120)
  ) {
    return null;
  }
  const recipient = url.searchParams.get('recipient');
  if (recipient === null) {
    return { buyer: null, recipient, source, subjectIds, subjectNumbers };
  }
  // A buyer names the storefront company that sold the order; its receipts are read in that company only.
  const legalEntityId = (url.searchParams.get('legalEntityId') ?? '').toLowerCase();
  if (
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/u.test(legalEntityId) ||
    source !== 'akros-order' ||
    subjectIds.length !== 0 ||
    subjectNumbers.length !== 1 ||
    recipient.length > 254 ||
    !/^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/u.test(recipient.trim())
  ) {
    return null;
  }
  return { buyer: { legalEntityId }, recipient, source, subjectIds, subjectNumbers };
};

/** No query/body token, no disabled-auth mode. Unconfigured dispatch fails closed. */
export const isDispatchAuthorized = (headers: Headers, secret: Redacted.Redacted | undefined): boolean => {
  if (secret === undefined) {
    return false;
  }
  const value = Redacted.value(secret);
  return value.trim() !== '' && headers.get('authorization') === `Bearer ${value}`;
};

const invalidReceiptQuery = EmailReceiptsInvalidProblemSchema.make({
  detail: 'Select bounded delivery subjects from one supported source.',
  error: 'invalid_query',
  status: EmailReceiptsInvalidProblemSchema.fields.status.literal,
  title: 'Invalid email receipt query',
  type: 'https://ontos.dev/problems/email-receipts-invalid',
});
const receiptAuthenticationRequired = EmailReceiptsAuthenticationProblemSchema.make({
  detail: 'An authenticated company session is required.',
  error: 'authentication_required',
  status: EmailReceiptsAuthenticationProblemSchema.fields.status.literal,
  title: 'Email receipt authentication required',
  type: 'https://ontos.dev/problems/email-receipts-authentication',
});
const receiptForbidden = EmailReceiptsForbiddenProblemSchema.make({
  detail: 'These delivery receipts are outside the authenticated scope.',
  error: 'forbidden',
  status: EmailReceiptsForbiddenProblemSchema.fields.status.literal,
  title: 'Email receipt access denied',
  type: 'https://ontos.dev/problems/email-receipts-forbidden',
});

const previewAuthenticationRequired = EmailPreviewAuthenticationProblemSchema.make({
  detail: 'An authenticated company session is required.',
  error: 'authentication_required',
  status: EmailPreviewAuthenticationProblemSchema.fields.status.literal,
  title: 'Email preview authentication required',
  type: 'https://ontos.dev/problems/email-preview-authentication',
});
const previewForbidden = EmailPreviewForbiddenProblemSchema.make({
  detail: 'This e-mail preview is outside the authenticated company.',
  error: 'forbidden',
  status: EmailPreviewForbiddenProblemSchema.fields.status.literal,
  title: 'Email preview access denied',
  type: 'https://ontos.dev/problems/email-preview-forbidden',
});

/** The caller's own Shell session; cookies it refreshes reach the browser on every outcome. */
const resolveSession = Effect.fn('EmailTransport.resolveSession')(function* resolveSession(headers: Headers) {
  const auth = yield* AuthenticationService;
  const session = yield* auth.resolveShellContext(headers);
  yield* HttpEffect.appendPreResponseHandler((_request, response) =>
    response.pipe(HttpServerResponse.mergeCookies(Cookies.fromSetCookie(session.setCookieHeaders)), Effect.succeed),
  );
  return session;
});

const receipts = Effect.fn('EmailTransport.receipts')(function* receiptsEffect(request: Request) {
  const query = parseDeliveryQuery(new URL(request.url));
  if (query === null) {
    return yield* Effect.fail(invalidReceiptQuery);
  }
  const { buyer, ...selectors } = query;
  let scope: DeliveryReadScope;
  if (buyer === null || selectors.recipient === null) {
    const session = yield* resolveSession(request.headers);
    if (session.state !== 'authenticated') {
      return yield* Effect.fail(receiptAuthenticationRequired);
    }
    scope = {
      kind: 'company',
      legalEntityId: session.identity.legalEntityId,
      principalId: session.identity.principalId,
      tenantId: session.identity.tenantId,
    };
  } else {
    scope = { kind: 'buyer', recipient: selectors.recipient, ...buyer };
  }
  if (
    query.source === 'facility-agenda' &&
    (scope.kind !== 'company' ||
      query.subjectNumbers.length > 0 ||
      query.subjectIds.some((id) => !id.startsWith(`${scope.principalId}:`)))
  ) {
    return yield* Effect.fail(receiptForbidden);
  }
  const read = yield* (yield* EmailDeliveryRequests).list({ ...selectors, scope });
  return yield* Schema.decodeEffect(EmailDeliveryReceiptsResponseSchema)(read);
});

/** Neither a browser nor a proxy keeps the answer, whatever its outcome. */
const withoutStorage = HttpEffect.appendPreResponseHandler((_request, response) =>
  response.pipe(HttpServerResponse.setHeader('cache-control', 'no-store'), Effect.succeed),
);

const listReceipts = Effect.fn('EmailTransport.listReceipts')((request: HttpServerRequest.HttpServerRequest) =>
  withoutStorage.pipe(
    Effect.andThen(HttpServerRequest.toWeb(request)),
    Effect.flatMap(receipts),
    withEmailReceiptFailure,
  ),
);

const readProvider = Effect.fn('EmailTransport.readProvider')(() =>
  withoutStorage.pipe(
    Effect.andThen(emailTransport),
    Effect.flatMap((transport) => Schema.decodeEffect(EmailProviderViewSchema)(transport.provider)),
    withEmailProviderFailure,
  ),
);

export const EmailReceiptHandlersLive = HttpApiBuilder.group(EmailReceiptsApi, 'emailReceipts', (handlers) =>
  handlers.handle('list', ({ request }) => listReceipts(request)).handle('provider', () => readProvider()),
);

export const ShellEmailReceiptHandlersLive = HttpApiBuilder.group(ShellAuthenticationApi, 'emailReceipts', (handlers) =>
  handlers.handle('list', ({ request }) => listReceipts(request)).handle('provider', () => readProvider()),
);
/** The preview belongs to the one company whose storefront sends this e-mail, as the customer list offers it. */
const isAkrosCompany = Schema.is(
  Schema.Struct({
    legalEntityId: SourceSyncProcessingPolicySchema.fields.legalEntityId,
    tenantId: SourceSyncProcessingPolicySchema.fields.tenantId,
  }),
);

/** Fixed wording and a sending time only: no recipient, database or provider is read and nothing can be sent. */
const readActivationPreview = Effect.fn('EmailTransport.readActivationPreview')(
  (request: HttpServerRequest.HttpServerRequest, sentAt: number) =>
    Effect.gen(function* activationPreview() {
      yield* withoutStorage;
      const { headers } = yield* HttpServerRequest.toWeb(request);
      const session = yield* resolveSession(headers);
      if (session.state !== 'authenticated') {
        return yield* Effect.fail(previewAuthenticationRequired);
      }
      if (!isAkrosCompany(session.identity)) {
        return yield* Effect.fail(previewForbidden);
      }
      const { html, subject } = akrosActivationPreview(sentAt);
      return { html, subject };
    }).pipe(withEmailPreviewFailure),
);

export const EmailPreviewHandlersLive = HttpApiBuilder.group(EmailPreviewsApi, 'emailPreviews', (handlers) =>
  handlers.handle('akrosActivationPreview', ({ query, request }) => readActivationPreview(request, query.sentAt)),
);
export const ShellEmailPreviewHandlersLive = HttpApiBuilder.group(ShellAuthenticationApi, 'emailPreviews', (handlers) =>
  handlers.handle('akrosActivationPreview', ({ query, request }) => readActivationPreview(request, query.sentAt)),
);
export const EmailPreviewTransportLive = HttpApiBuilder.layer(EmailPreviewsApi);
export const EmailReceiptTransportLive = HttpApiBuilder.layer(EmailReceiptsApi);
const dispatch = Effect.fn('EmailTransport.dispatch')(function* dispatch(request: Request) {
  const environment = yield* emailEnvironment;
  const credential = environment.ONTOS_EMAIL_DISPATCH_SECRET;
  if (!isDispatchAuthorized(request.headers, credential)) {
    return yield* json({ error: 'unauthorized' }, 401);
  }
  return yield* EmailDeliveryRequests.pipe(
    Effect.flatMap((requests) => requests.dispatch),
    observeRuntimeJob('email-dispatch'),
    Effect.flatMap((result) => json({ ...result }, result.configured ? 200 : 503)),
  );
});
export const EmailTransportLive = HttpRouter.add('POST', '/email/dispatch', (request) =>
  HttpServerRequest.toWeb(request).pipe(Effect.flatMap(dispatch), withEmailDispatchFailure),
);
