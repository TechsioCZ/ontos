/** The two layouts every check runs in, and the browser settings that make each of them. */
const shared = { locale: 'cs-CZ', timezoneId: 'Europe/Prague' } as const;

export const LAYOUTS = {
  desktop: { ...shared, viewport: { width: 1280, height: 720 } },
  // iPhone-sized viewport with an iPhone user agent. web() has no touch emulation; the layout is what is tested.
  mobile: {
    ...shared,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  },
} as const;

export type Layout = keyof typeof LAYOUTS;
