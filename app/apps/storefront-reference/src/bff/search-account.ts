import { HttpServerResponse as Reply } from 'effect/http';
import {
  cookieAttributes,
  CUSTOMER_SESSION_COOKIE,
  hostOfRequest,
  readCookie,
  safeHeaders,
  sessionOfCookie,
  withEndedSessionMark,
  withoutEndedSessionMark,
} from '@app/storefront-foundation/bff';
import type { StorefrontDeploymentProfile } from '@app/storefront-foundation/host';
import { Effect, Option, Predicate, Redacted, Schema } from 'effect';
import { accountHeader, AccountSchema } from '../search/account-wire.ts';
import { login, logout } from './portal-session.ts';
import { audienceOf, SEARCH_COMPANY_COOKIE } from './search-audience.ts';
import { readBody } from './search-response.ts';
import { searchSubjects } from './search-subjects.ts';
import { StorefrontSecurity } from './storefront-security.ts';

const noCompanies: readonly string[] = [];
const encode = Schema.encodeEffect(Schema.fromJsonString(AccountSchema));
const formType = 'application/x-www-form-urlencoded';
const removeCompany = Reply.expireCookieUnsafe(SEARCH_COMPANY_COOKIE, cookieAttributes);
const clear = (headers: Headers, status: number) =>
  Reply.empty({ headers, status }).pipe(
    removeCompany,
    Reply.expireCookieUnsafe(CUSTOMER_SESSION_COOKIE, cookieAttributes),
    Reply.toWeb,
  );
const field = (form: URLSearchParams, name: string) => (form.getAll(name).length === 1 ? form.get(name) : null);
// A browser cannot send this custom header from a form. Never grant CORS preflights, even to another approved shop.
const localPost = (profile: StorefrontDeploymentProfile, request: Request) => {
  const host = hostOfRequest(profile, request.headers);
  const approved = profile.approvedHosts.find((entry) => entry.host === host);
  const origin = request.headers.get('origin');
  return (
    request.method === 'POST' &&
    approved?.origin === origin &&
    origin?.startsWith('https://') &&
    request.headers.get('sec-fetch-site') === 'same-origin' &&
    request.headers.get(accountHeader) === '1' &&
    request.headers.get('content-type')?.split(';')[0] === formType
  );
};
const authenticate = Effect.fnUntraced(function* authenticate(
  profile: StorefrontDeploymentProfile,
  form: URLSearchParams,
  headers: Headers,
  cookie: string | null,
) {
  const email = field(form, 'email');
  const password = field(form, 'password');
  if (
    email === null ||
    email === '' ||
    password === null ||
    password === '' ||
    email.length > 320 ||
    password.length > 4096 ||
    form.size !== 3
  ) {
    return new Response(null, { headers, status: 400 });
  }
  const issued = yield* login(email, Redacted.make(password));
  if (issued === null) {
    return new Response(null, { headers, status: 401 });
  }
  const { expires, maxAge, session } = issued;
  const subjects = yield* searchSubjects(profile, session);
  if (Predicate.isString(subjects)) {
    yield* logout(session);
    return new Response(null, { headers, status: 403 });
  }
  const signedIn = Reply.empty({ headers, status: 204 }).pipe(
    removeCompany,
    Reply.setCookieUnsafe(CUSTOMER_SESSION_COOKIE, Redacted.value(session), { ...cookieAttributes, expires, maxAge }),
    Reply.toWeb,
  );
  return yield* withoutEndedSessionMark(signedIn, cookie);
});
const accountState = Effect.fnUntraced(function* state(
  profile: StorefrontDeploymentProfile,
  request: Request,
  form: URLSearchParams,
  headers: Headers,
) {
  const session = sessionOfCookie(request.headers.get('cookie'));
  const subjects = Option.isSome(session) ? yield* searchSubjects(profile, session.value) : { companies: noCompanies };
  if (Predicate.isString(subjects)) {
    // This read is the page's own, not the visitor's: what forgets the session here leaves the Cart to tell them.
    return subjects === 'SIGN_IN_REQUIRED'
      ? yield* withEndedSessionMark(clear(headers, 401))
      : new Response(null, { headers, status: 403 });
  }
  if (field(form, 'action') === 'company') {
    const company = field(form, 'company');
    if (form.size !== 2 || company === null || !subjects.companies.includes(company)) {
      return new Response(null, { headers, status: 403 });
    }
    return Reply.empty({ headers, status: 204 }).pipe(
      Reply.setCookieUnsafe(SEARCH_COMPANY_COOKIE, company, cookieAttributes),
      Reply.toWeb,
    );
  }
  const audience = audienceOf(request.headers);
  if (Option.isSome(audience.company) && !subjects.companies.includes(audience.company.value)) {
    return Reply.empty({ headers, status: 409 }).pipe(removeCompany, Reply.toWeb);
  }
  headers.set('content-type', 'application/json');
  return new Response(yield* encode({ audience, companies: subjects.companies }).pipe(Effect.orDie), { headers });
});
export const answerAccount = Effect.fnUntraced(function* answerAccount(
  profile: StorefrontDeploymentProfile,
  request: Request,
) {
  const headers = safeHeaders(yield* StorefrontSecurity);
  const reply = (status: number) => new Response(null, { headers, status });
  if (!localPost(profile, request)) {
    return reply(403);
  }
  const bytes = yield* readBody(request).pipe(
    Effect.scoped,
    Effect.timeout('5 seconds'),
    Effect.orElseSucceed(() => null),
  );
  if (bytes === null || bytes.length > 16_384) {
    return reply(400);
  }
  const form = new URLSearchParams(new TextDecoder().decode(bytes));
  const action = field(form, 'action');
  const cookie = request.headers.get('cookie');
  const session = sessionOfCookie(cookie);
  if (action === 'logout' && form.size === 1) {
    const revoked = Option.isSome(session) && (yield* logout(session.value));
    return clear(headers, revoked === true ? 204 : 502);
  }
  const present = readCookie(cookie, CUSTOMER_SESSION_COOKIE).outcome !== 'ABSENT';
  if (present && Option.isNone(session)) {
    return reply(403);
  }
  if (action === 'login' && !present) {
    return yield* authenticate(profile, form, headers, cookie);
  }
  if (action === 'company' || (action === 'state' && form.size === 1)) {
    return yield* accountState(profile, request, form, headers);
  }
  return reply(400);
});
