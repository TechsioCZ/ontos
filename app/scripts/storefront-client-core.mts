import { Context, Effect, Layer } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import {
  changeStorefrontClientEnrollment,
  previewStorefrontClientRegistration,
} from '../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import type { StorefrontClientEnrollmentReceipt } from '../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import { CoreDatabase } from '../packages/core-runtime/src/db/client.ts';
import { StorefrontClientCommandError } from './storefront-client-error.mts';
import { activeCompositionRevision } from './storefront-operator.mts';

/** The Core side of an enrollment, apart from I/O so a test can stand in for the database. */
export class StorefrontClientCore extends Context.Service<
  StorefrontClientCore,
  {
    readonly activeCompositionRevision: Effect.Effect<string, StorefrontClientCommandError>;
    readonly change: (
      command: Parameters<typeof changeStorefrontClientEnrollment>[1],
    ) => Effect.Effect<StorefrontClientEnrollmentReceipt, StorefrontClientCommandError, SecureRandom.SecureRandom>;
    readonly preview: (request: {
      readonly identityProvider: boolean;
      readonly principalId: string;
      readonly tenantId: string;
    }) => Effect.Effect<readonly string[], StorefrontClientCommandError>;
  }
>()('@app/scripts/StorefrontClientCore') {}

const refusedBy = ({ reason }: { readonly reason: string }) => new StorefrontClientCommandError({ reason });

export const StorefrontClientCoreLive = Layer.effect(
  StorefrontClientCore,
  Effect.gen(function* storefrontClientCore() {
    const { executor } = yield* CoreDatabase;
    return {
      activeCompositionRevision: activeCompositionRevision(executor),
      change: (command) => changeStorefrontClientEnrollment(executor, command).pipe(Effect.mapError(refusedBy)),
      preview: (request) => previewStorefrontClientRegistration(executor, request).pipe(Effect.mapError(refusedBy)),
    };
  }),
);
