import { Effect, Layer, Logger, References, Schema } from 'effect';

/**
 * The log lines an anonymous caller of the public webhook route can cause (#1651): a refused signature, an unusable
 * route configuration (read for every request) and a contained defect. Each code, refusal reason and route says one
 * line per window; the next line after the window carries how many were left out. Every other line passes unchanged.
 */

const isThrottledCode = Schema.is(
  Schema.Literals([
    'PROVIDER_CALLBACK_DEFECT',
    'PROVIDER_CALLBACK_REFUSED',
    'PROVIDER_WEBHOOK_AMBIGUOUS',
    'PROVIDER_WEBHOOK_DEFECT',
    'PROVIDER_WEBHOOK_SECRET_SHARED',
    'PROVIDER_WEBHOOK_UNUSABLE',
    'PROVIDER_WEBHOOKS_UNREADABLE',
  ]),
);
const isReason = Schema.is(Schema.String);

export const REFUSAL_LOG_WINDOW_MILLIS = 60_000;
/** Keys are closed codes and reasons; past this many, the rest share one key, so the state stays bounded. */
const MAXIMUM_KEYS = 64;
const OVERFLOW_KEY = 'OVERFLOW';

interface LogWindow {
  left: number;
  readonly openedAt: number;
}

/**
 * The route's loggers behind one throttle: what the route would have said goes to the loggers in place when the route
 * is built, and the throttle's state lives as long as that build.
 */
export const refusalLogThrottleLive = Layer.unwrap(
  Effect.gen(function* refusalLogThrottle() {
    const loggers = yield* Logger.CurrentLoggers;
    const windows = new Map<string, LogWindow>();

    /** How many lines of this key were left out before this one, or `undefined` when this one is left out. */
    const admit = (candidate: string, now: number): number | undefined => {
      const key = windows.has(candidate) || windows.size < MAXIMUM_KEYS ? candidate : OVERFLOW_KEY;
      const current = windows.get(key);
      if (current !== undefined && now - current.openedAt < REFUSAL_LOG_WINDOW_MILLIS) {
        current.left += 1;
        return undefined;
      }
      windows.set(key, { left: 0, openedAt: now });
      return current?.left ?? 0;
    };

    const gate = Logger.make((options) => {
      const messages: readonly unknown[] = Array.isArray(options.message) ? options.message : [options.message];
      const [code] = messages;
      let passed = options;
      if (isThrottledCode(code)) {
        // A refusal is logged only after its route was found, so its route key is a configured one: keyed by it, a
        // flood on one route never hides another route's own refusals, and the keys stay bounded.
        const { reason, routeKey } = options.fiber.getRef(References.CurrentLogAnnotations);
        const key = [code, reason, routeKey].filter(isReason).join(':');
        const left = admit(key, options.date.getTime());
        if (left === undefined) {
          return;
        }
        passed = left === 0 ? options : { ...options, message: [...messages, { leftOutSinceLastLine: left }] };
      }
      for (const logger of loggers) {
        logger.log(passed);
      }
    });
    return Logger.layer([gate]);
  }),
);
