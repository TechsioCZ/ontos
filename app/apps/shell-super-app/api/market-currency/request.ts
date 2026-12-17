import type { Headers as HttpHeaders } from 'effect/http';
import { isSameOriginRequest } from '../oauth-connections/request-origin.ts';

/** Never combine a browser session with an API key, bearer assertion or caller-selected principal. */
export const currencyRequestCookie = (headers: HttpHeaders.Headers, issuer: string) => {
  const { cookie } = headers;
  const denied =
    cookie === undefined ||
    cookie === '' ||
    headers['authorization'] !== undefined ||
    headers['x-api-key'] !== undefined ||
    !isSameOriginRequest(
      {
        host: headers['host'],
        origin: headers['origin'],
        'sec-fetch-site': headers['sec-fetch-site'],
        'x-forwarded-host': headers['x-forwarded-host'],
      },
      URL.canParse(issuer) ? new URL(issuer).origin : '',
    );
  return denied ? undefined : new Headers({ cookie });
};
