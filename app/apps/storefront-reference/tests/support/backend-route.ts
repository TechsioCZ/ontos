import type { WebRequest } from '@e2e-dev/web';

/** The page's request as the storefront's backend receives it, with the cookies the browser holds. */
export const backendRequest = (request: WebRequest) => {
  const headers = new Headers(request.headers);
  headers.set('host', new URL(request.url).host);
  return new Request(request.url, { body: request.postData ?? null, headers, method: request.method });
};

/** The backend's answer as the browser receives it. The browser keeps or clears the cookies it sets. */
export const browserAnswer = (response: Response, body: ArrayBuffer) => {
  const headers = Object.fromEntries(response.headers);
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) {
    headers['set-cookie'] = cookies.join('\n');
  }
  return { body: Buffer.from(body), headers, status: response.status };
};
