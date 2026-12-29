import { releaseGate } from '@app/storefront-foundation/bff';
import type { StorefrontDeploymentProfile } from '@app/storefront-foundation/host';
import { Layer, Effect } from 'effect';

import { czechHost, profile as multilingual } from './url-world.ts';
import type { World } from './url-world.ts';

export interface Received {
  readonly body: string | null;
  readonly headers: readonly (readonly [string, string])[];
  readonly kind: 'ANSWER' | 'RENDER';
  readonly status: number | null;
}

export interface ReceiveOptions {
  /** The `Cookie` header the browser sent. */
  readonly cookie?: string;
  /** The deployment the request is made to, where the two-language one is not the one under test. */
  readonly deployment?: StorefrontDeploymentProfile;
  readonly host?: string;
  readonly query?: string;
}

/** Everything a visitor can tell of one answer through the real release gate and resolver: kind, status, headers, body. */
export const receive = (
  served: World,
  method: 'GET' | 'HEAD',
  rawPath: string,
  { cookie, deployment = multilingual, host = czechHost, query = '' }: ReceiveOptions = {},
) =>
  Effect.gen(function* received() {
    const headers = new Headers({ host });
    if (cookie !== undefined) {
      headers.set('cookie', cookie);
    }
    const decision = yield* releaseGate({
      profile: deployment,
      reads: () => Effect.succeed('VIEW'),
      request: { headers, method, rawPath, rawQuery: query },
    }).pipe(Effect.provideContext(yield* Layer.build(served.layer)));
    if (decision.kind !== 'ANSWER') {
      return { body: null, headers: [], kind: decision.kind, status: null } satisfies Received;
    }
    const { response } = decision;
    return {
      body: yield* Effect.promise(async () => await response.text()),
      headers: [...response.headers].toSorted(([a], [b]) => a.localeCompare(b)),
      kind: decision.kind,
      status: response.status,
    } satisfies Received;
  });
