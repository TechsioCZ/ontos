import { Effect, Option, Schema } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { accountHeader, accountPath, AccountSchema } from './account-wire.ts';

const deadline = '15 seconds';
const decode = Schema.decodeUnknownOption(AccountSchema);
const post = Effect.fnUntraced(function* post(origin: string, fields: Record<string, string>) {
  const client = yield* HttpClient.HttpClient;
  return yield* client
    .execute(
      HttpClientRequest.post(new URL(accountPath, origin).href).pipe(
        HttpClientRequest.setHeader(accountHeader, '1'),
        HttpClientRequest.bodyText(new URLSearchParams(fields).toString(), 'application/x-www-form-urlencoded'),
      ),
    )
    .pipe(Effect.timeout(deadline));
});
const read = Effect.fnUntraced(function* read(origin: string, lost: () => void) {
  const response = yield* post(origin, { action: 'state' });
  if (response.status === 403 || response.status === 401 || response.status === 409) {
    lost();
  }
  if (response.status === 401 || response.status === 409) {
    // The server removed an expired session or obsolete selection. Read the resulting audience, not the old one.
    const fresh = yield* post(origin, { action: 'state' });
    return fresh.status === 200 ? decode(yield* fresh.json) : Option.none();
  }
  return response.status === 200 ? decode(yield* response.json) : Option.none();
});
export const refreshAccount = (origin: string, lost: () => void, change?: Record<string, string>) =>
  Effect.gen(function* refresh() {
    const status =
      change === undefined
        ? 204
        : yield* post(origin, change).pipe(
            Effect.map((response) => response.status),
            Effect.timeout(deadline),
            Effect.orElseSucceed(() => 0),
          );
    const account = yield* read(origin, lost).pipe(Effect.timeout(deadline));
    const current = Option.getOrNull(account);
    const stillSignedIn = change?.['action'] === 'logout' && current?.audience.signedIn === true;
    return {
      account: stillSignedIn ? null : current,
      denied: change?.['action'] === 'company' && status === 403,
      failed: status !== 204 || current === null || stillSignedIn,
    };
  }).pipe(
    Effect.withTracerEnabled(false),
    Effect.orElseSucceed(() => ({ account: null, denied: false, failed: true })),
  );
