import { expect, it } from 'effect-rstest';

import {
  SERVER_HEADERS_TIMEOUT_MS,
  SERVER_KEEP_ALIVE_TIMEOUT_MS,
  keepConnectionsAlive,
} from '../zerops/http-keep-alive.mts';

it('keeps idle connections longer than the proxies in front of the container', () => {
  // Node's own defaults: 5 s idle (advertised as `Keep-Alive: timeout=5`), 60 s for headers.
  const server = keepConnectionsAlive({ headersTimeout: 60_000, keepAliveTimeout: 5000 });
  expect(server).toEqual({ headersTimeout: SERVER_HEADERS_TIMEOUT_MS, keepAliveTimeout: SERVER_KEEP_ALIVE_TIMEOUT_MS });
  // Above nginx's 60 s upstream idle and Zerops' 30 s client idle; undici clients then keep 63 s.
  expect(SERVER_KEEP_ALIVE_TIMEOUT_MS).toBeGreaterThan(60_000);
  expect(SERVER_HEADERS_TIMEOUT_MS).toBeGreaterThan(SERVER_KEEP_ALIVE_TIMEOUT_MS);
  // Node's whole-request deadline (300 s) stays above the headers deadline.
  expect(SERVER_HEADERS_TIMEOUT_MS).toBeLessThan(300_000);
});
