import { Clock, Duration, Effect, Option, Redacted, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

import { exchange } from './http.mts';

/*
 * One throwaway mail.tm inbox per Search proof portal person (#1599). DEV delivers the Commerce Portal's verification
 * e-mail only to real mailboxes, so the customer setup reads it through mail.tm's API (https://docs.mail.tm), never a
 * human. The inbox login, its mail.tm token and the verification token are secrets: they live only as `Redacted`,
 * never in a span or a printed line.
 */

const MAIL_API = 'https://api.mail.tm';
const POLL = Duration.seconds(5);
const nonEmpty = Schema.String.check(Schema.isMinLength(1));
const DomainSchema = Schema.Struct({ domain: nonEmpty, isActive: Schema.Boolean });
const decodeDomains = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ 'hydra:member': Schema.Array(DomainSchema) })),
);
const decodeMessages = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ 'hydra:member': Schema.Array(Schema.Struct({ id: nonEmpty })) })),
);
const decodeMessage = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ html: Schema.optionalKey(Schema.Array(Schema.String)), text: Schema.optionalKey(Schema.String) }),
  ),
);
const decodeToken = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ token: nonEmpty })));
const decodeUrl = Schema.decodeUnknownOption(Schema.URLFromString);
const LINK = /https:\/\/[^\s"'<>]+/gu;
const TRAILING_PUNCTUATION = ').,;]';

/** The login of one mail.tm inbox: its address and password. */
export interface InboxLogin {
  readonly address: string;
  readonly password: Redacted.Redacted;
}

/** One mail.tm request in its JSON-LD form; tracing is off, a span could carry the login. */
const mailRequest = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* mail() {
    const http = yield* HttpClient.HttpClient;
    return yield* exchange(http, request.pipe(HttpClientRequest.setHeader('accept', 'application/ld+json'))).pipe(
      Effect.withTracerEnabled(false),
    );
  });

const loginBody = (login: InboxLogin) =>
  HttpClientRequest.bodyJsonUnsafe({ address: login.address, password: Redacted.value(login.password) });

/** The first active mail.tm domain a new inbox is made under. */
export const inboxDomain = Effect.gen(function* domain() {
  const answer = yield* mailRequest(HttpClientRequest.get(`${MAIL_API}/domains`));
  return Option.flatMap(decodeDomains(answer.status === 200 ? answer.body : ''), (page) =>
    Option.fromUndefinedOr(page['hydra:member'].find(({ isActive }) => isActive)?.domain),
  );
});

/** Creates the inbox; true only when mail.tm created it now. */
export const createInbox = (login: InboxLogin) =>
  mailRequest(HttpClientRequest.post(`${MAIL_API}/accounts`).pipe(loginBody(login))).pipe(
    Effect.map((answer) => answer.status === 201),
  );

const mailToken = (login: InboxLogin) =>
  mailRequest(HttpClientRequest.post(`${MAIL_API}/token`).pipe(loginBody(login))).pipe(
    Effect.map((answer) =>
      Option.map(decodeToken(answer.status === 200 ? answer.body : ''), ({ token }) => Redacted.make(token)),
    ),
  );

const messageIds = (mailbox: Redacted.Redacted) =>
  mailRequest(HttpClientRequest.get(`${MAIL_API}/messages`).pipe(HttpClientRequest.bearerToken(mailbox))).pipe(
    Effect.map((answer) =>
      Option.match(decodeMessages(answer.status === 200 ? answer.body : ''), {
        onNone: () => [],
        onSome: (page) => page['hydra:member'].map(({ id }) => id),
      }),
    ),
  );

const messageText = (mailbox: Redacted.Redacted, id: string) =>
  mailRequest(
    HttpClientRequest.get(`${MAIL_API}/messages/${encodeURIComponent(id)}`).pipe(
      HttpClientRequest.bearerToken(mailbox),
    ),
  ).pipe(
    Effect.map((answer) =>
      Option.match(decodeMessage(answer.status === 200 ? answer.body : ''), {
        onNone: () => '',
        onSome: ({ html, text }) => [text ?? '', ...(html ?? [])].join('\n'),
      }),
    ),
  );

/** A link as the e-mail's text ends it: without the sentence's closing punctuation. */
const withoutTrailingPunctuation = (link: string) => {
  let end = link.length;
  while (end > 0 && TRAILING_PUNCTUATION.includes(link.charAt(end - 1))) {
    end -= 1;
  }
  return link.slice(0, end);
};

/** The non-empty `token` parameter of one link in an e-mail. */
const tokenOfLink = (link: string) =>
  decodeUrl(withoutTrailingPunctuation(link.replaceAll('&amp;', '&'))).pipe(
    Option.flatMap((url) => Option.fromNullishOr(url.searchParams.get('token'))),
    Option.filter((token) => token.length > 0),
  );

/**
 * The verification token of an e-mail: the `token` parameter of its first https link that carries one. The link itself
 * is never opened: it leads to the storefront the person registered on, which DEV may not serve.
 */
export const verificationTokenOf = (text: string): Option.Option<string> =>
  Option.firstSomeOf(Array.from(text.matchAll(LINK), ([link]) => tokenOfLink(link)));

const tokenInInbox = (mailbox: Redacted.Redacted) =>
  Effect.gen(function* inbox() {
    for (const id of yield* messageIds(mailbox)) {
      const token = verificationTokenOf(yield* messageText(mailbox, id));
      if (Option.isSome(token)) {
        return Option.some(Redacted.make(token.value));
      }
    }
    return Option.none<Redacted.Redacted>();
  });

/** Waits for the verification e-mail until `timeout`, reading the inbox every 5 s; none when it never came. */
export const awaitVerificationToken = (login: InboxLogin, timeout: Duration.Duration) =>
  Effect.gen(function* awaitToken() {
    const mailbox = yield* mailToken(login);
    if (Option.isNone(mailbox)) {
      return Option.none<Redacted.Redacted>();
    }
    const deadline = (yield* Clock.currentTimeMillis) + Duration.toMillis(timeout);
    while ((yield* Clock.currentTimeMillis) < deadline) {
      const token = yield* tokenInInbox(mailbox.value);
      if (Option.isSome(token)) {
        return token;
      }
      yield* Effect.sleep(POLL);
    }
    return Option.none<Redacted.Redacted>();
  });
