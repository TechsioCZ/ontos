import { eq } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import type { SecureRandom } from 'effect/crypto';

import {
  changeStorefrontClientEnrollment,
  previewStorefrontClientRegistration,
} from '../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import type { StorefrontClientEnrollmentReceipt } from '../packages/core-runtime/src/access/workloads/storefront-client-enrollment-store.ts';
import { CoreDatabase } from '../packages/core-runtime/src/db/client.ts';
import { applicationCompositionAuthority } from '../packages/core-runtime/src/db/schema.ts';
import { StorefrontClientCommandError } from './storefront-client-error.mts';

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
      activeCompositionRevision: executor
        .select({ revision: applicationCompositionAuthority.revision })
        .from(applicationCompositionAuthority)
        .where(eq(applicationCompositionAuthority.authorityKey, 'active'))
        .pipe(
          Effect.mapError(
            () => new StorefrontClientCommandError({ reason: 'The active composition could not be read' }),
          ),
          Effect.flatMap(([row]) =>
            row === undefined
              ? Effect.fail(new StorefrontClientCommandError({ reason: 'No application composition is active' }))
              : Effect.succeed(row.revision),
          ),
        ),
      change: (command) => changeStorefrontClientEnrollment(executor, command).pipe(Effect.mapError(refusedBy)),
      preview: (request) => previewStorefrontClientRegistration(executor, request).pipe(Effect.mapError(refusedBy)),
    };
  }),
);
