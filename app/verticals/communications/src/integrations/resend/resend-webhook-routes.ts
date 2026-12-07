import { PROVIDER_WEBHOOKS_VARIABLE, resendWebhookRoutesIn } from '@app/messaging-adapter/webhook-routes';
import type { ResendWebhookRoute } from '@app/messaging-adapter/webhook-routes';
import { Config, Effect, Option } from 'effect';
import type { Redacted } from 'effect';

/** The route of one key as the variable states it now; none when it is unknown, unusable or the variable is unset. */
export const resendWebhookRouteOf = Effect.fn('ResendWebhookRoutes.routeOf')(function* routeOf(routeKey: string) {
  const variable = yield* Config.option(Config.Redacted(PROVIDER_WEBHOOKS_VARIABLE)).pipe(
    Effect.catchTag('ConfigError', () =>
      Effect.logError('PROVIDER_WEBHOOKS_UNREADABLE').pipe(
        Effect.annotateLogs({ variable: PROVIDER_WEBHOOKS_VARIABLE }),
        Effect.as(Option.none<Redacted.Redacted>()),
      ),
    ),
  );
  if (Option.isNone(variable)) {
    return Option.none<ResendWebhookRoute>();
  }
  const routes = yield* resendWebhookRoutesIn(variable.value);
  return Option.fromUndefinedOr(routes.find((route) => route.routeKey === routeKey));
});
