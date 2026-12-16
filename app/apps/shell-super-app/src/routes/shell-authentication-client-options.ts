import { Config, Effect } from 'effect';

import { shellAuthenticationApiContract } from '../../shared/browser-api.ts';

export const shellAuthenticationClientOptionsFromRequest = Effect.fn(
  'ShellAuthenticationClientOptions.shellAuthenticationClientOptionsFromRequest',
)(function* shellClientOptions(request: Request) {
  const origin = yield* Config.URL('BETTER_AUTH_URL').pipe(Config.withDefault(new URL(request.url)));
  const { apiPrefix } = shellAuthenticationApiContract;
  let baseUrl = new URL(apiPrefix, origin);
  if (import.meta.env.MODERN_TARGET === 'node') {
    // Only demo-host's own Shell listener may receive the session cookie over loopback.
    const gateway = yield* Config.String('ONTOS_SHELL_GATEWAY_BASE_URL').pipe(Config.withDefault(''));
    if (gateway !== '') {
      const port = yield* Config.Port('PORT').pipe(Config.withDefault(0));
      if (port > 0 && gateway === `http://127.0.0.1:${port}${apiPrefix}`) {
        baseUrl = new URL(gateway);
      }
    }
  }
  const cookie = request.headers.get('cookie');
  return cookie === null ? { baseUrl } : { baseUrl, cookie };
});
