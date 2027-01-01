import { expect } from 'effect-rstest';

/** The headers that describe one person's client, distinct for each `device`. */
export const personHeaders = (device: number) => ({
  'accept-language': 'cs-CZ,cs;q=0.9',
  referer: 'https://shell.test/cs/home',
  'sec-ch-ua': '"Chromium";v="150"',
  'sec-ch-ua-platform': '"macOS"',
  'sec-fetch-dest': 'empty',
  'sec-fetch-site': 'same-origin',
  'user-agent': `Mozilla/5.0 Person/${device}`,
  'x-forwarded-for': `198.51.100.9, 203.0.113.${device}`,
  'x-real-ip': `203.0.113.${device}`,
});
export const deviceCookie = (device: number) =>
  `ontos-device=6f0c1a52-8a53-4d2e-9a51-${String(device).padStart(12, '0')}`;

/** Every credential or unrelated value an inbound request may carry; each contains `private`. */
export const privateHeaders = {
  authorization: 'Bearer private-inbound-bearer',
  'x-api-key': 'private-api-key',
  'x-arbitrary': 'private-arbitrary',
};
const sessionCookies = '__Secure-better-auth.session_token=private-session; theme=private-theme';

/** One person's request to the Shell: a described client, the device cookie among others, and credentials. */
export const personRequest = (device = 7, path = '/person', body: string | null = null) =>
  new Request(`https://shell.test${path}`, {
    body,
    headers: {
      ...personHeaders(device),
      ...privateHeaders,
      cookie: `${sessionCookies}; ${deviceCookie(device)}; other=private-other`,
    },
    method: 'POST',
  });

/** The receiver sees exactly this person's client and device, and nothing private of the inbound request. */
export const expectPerson = (received: Headers | undefined, device = 7) => {
  const headers = Object.fromEntries(received ?? []);
  expect(headers).toMatchObject({ ...personHeaders(device), cookie: deviceCookie(device) });
  expect(JSON.stringify(headers)).not.toContain('private');
};
