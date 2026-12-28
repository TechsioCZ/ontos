import type { E2EConfig } from 'e2e';
import regression from './e2e.config.ts';
import { required } from './lib/env.ts';

// A comparison must never silently visit STABLE twice or degrade to a one-store run.
function origin(name: string) {
  const raw = required(name);
  const url = new URL(raw);
  if (!['http:', 'https:'].includes(url.protocol) || raw.replace(/\/$/u, '') !== url.origin)
    throw new Error(`${name} must be a storefront origin without credentials, path, query or fragment`);
  return url.origin;
}
const current = origin('AKROS_URL');
const blood = origin('AKROS_BLOOD_URL');
if (current === blood) throw new Error('Provide two distinct AKROS origins');

export default {
  ...regression,
  tests: 'parity/**/*.e2e.ts',
  targets: Object.entries({ current, blood }).flatMap(([site, url]) =>
    regression.targets.map(({ name, engine }) => ({ name: `${site}-${name}`, engine, app: { url } })),
  ),
} satisfies E2EConfig;
