import { isSameOriginRequest } from '../oauth-connections/request-origin.ts';

/** Never combine a browser session with an API key, bearer assertion or caller-selected principal. */
export const currencyRequestCookie = (headers: Readonly<Record<string, string | undefined>>, issuer: string) => {
  const cookie = headers['cookie'];
  if (
    !cookie ||
    headers['authorization'] !== undefined ||
    headers['x-api-key'] !== undefined ||
    !isSameOriginRequest(
      {
        origin: headers['origin'],
        host: headers['host'],
        'x-forwarded-host': headers['x-forwarded-host'],
        'sec-fetch-site': headers['sec-fetch-site'],
      },
      URL.canParse(issuer) ? new URL(issuer).origin : '',
    )
  )
    return undefined;
  return new Headers({ cookie });
};
