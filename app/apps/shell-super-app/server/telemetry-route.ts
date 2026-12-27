import { make as makeRouter } from 'effect/http/FindMyWay';

// Match the same path spellings as the BFF, including encoded segments and repeated slashes.
const routes = makeRouter<true>();
routes.on('POST', '/telemetry/*', true);
routes.on('POST', '/shell-super-app-api/telemetry/*', true);

export const isTelemetryRequest = (request: { readonly url: string }) => {
  const match = routes.find('POST', request.url);
  return match !== undefined;
};
