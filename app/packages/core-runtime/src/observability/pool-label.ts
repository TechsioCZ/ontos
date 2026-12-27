import { Schema } from 'effect';

// The sampler and the browser-safe OTLP projection share a closed label set, independent of host configuration.
export const isPoolLabel = Schema.is(
  Schema.Literals([
    'assertion-redemption',
    'gateway-issuer',
    'operator',
    'owner-private',
    'owner-request',
    'portal-auth',
    'search-request',
    'shell-auth',
    'shell-runtime',
    'worker',
    'worker-private',
    'session-advisory-lock',
    'other',
  ]),
);
