import { Option, Schema } from 'effect';

import {
  AccessCapabilityKeySchema,
  AccessCatalogSnapshotIdSchema,
  AccessChangeItemIdSchema,
  AccessChangeRoleChoiceSchema,
  AccessRoleIdSchema,
  AccessIdempotencyHeadersSchema,
} from '../../../../shared/access-admin-api.ts';
import { PrincipalIdSchema, TenantIdSchema } from '../../../../shared/browser-api.ts';
import type { ChangeDecisionRequest } from './changes-model.ts';

/**
 * Who sent a decision. A kept one is stored under, and shown to, exactly this scope. A decision belongs to
 * the tenant, so the company the Shell had selected is no part of it.
 */
export const ChangesScopeSchema = Schema.Struct({
  principalId: PrincipalIdSchema,
  tenantId: TenantIdSchema,
});
export type ChangesScope = typeof ChangesScopeSchema.Type;

/** A decision as it was sent. Its key lets the identical request be repeated safely. */
export interface KeptDecision {
  readonly idempotencyKey: string;
  readonly request: ChangeDecisionRequest;
}

const boundedText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500));

/** The stored form, decoded on every read because the browser's storage is not trusted. */
const StoredDecisionSchema = Schema.fromJsonString(
  Schema.Struct({
    idempotencyKey: AccessIdempotencyHeadersSchema.fields['idempotency-key'],
    owner: ChangesScopeSchema,
    request: Schema.Struct({
      catalogSnapshotId: AccessCatalogSnapshotIdSchema,
      decision: Schema.Literals(['adopt', 'decline', 'undo']),
      effects: Schema.Array(Schema.Struct({ description: boundedText, itemId: AccessChangeItemIdSchema })),
      items: Schema.NonEmptyArray(
        Schema.Struct({ capabilityKey: AccessCapabilityKeySchema, id: AccessChangeItemIdSchema }),
      ),
      legalEntityId: Schema.Null,
      roleChoices: Schema.Array(AccessChangeRoleChoiceSchema),
      // What the preview resolved: a decision without a sent choice still names the Roles it reaches.
      selections: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            acknowledgedRoleIds: Schema.Array(AccessRoleIdSchema),
            itemId: AccessChangeItemIdSchema,
            roleIds: Schema.Array(AccessRoleIdSchema),
          }),
        ),
      ),
      token: boundedText,
    }),
  }),
);

const storageKey = ({ principalId, tenantId }: ChangesScope): string =>
  `ontos.access-changes.unconfirmed:${tenantId}:${principalId}`;

/** None when the browser refuses storage: private modes and blocked site data throw on any access. */
const withStorage = <A>(use: (storage: Storage) => A): Option.Option<A> =>
  Option.liftThrowable(() => use(globalThis.sessionStorage))();

export const readUnconfirmed = (scope: ChangesScope): Option.Option<KeptDecision> =>
  withStorage((storage) => storage.getItem(storageKey(scope))).pipe(
    Option.flatMap(Schema.decodeUnknownOption(StoredDecisionSchema)),
    Option.filter(({ owner }) => owner.tenantId === scope.tenantId && owner.principalId === scope.principalId),
    Option.map(({ idempotencyKey, request }) => ({ idempotencyKey, request })),
  );

/** Keeps the request across a reload. False when this browser cannot, so the caller can say so. */
export const keepUnconfirmed = (scope: ChangesScope, { idempotencyKey, request }: KeptDecision): boolean =>
  Schema.encodeUnknownOption(StoredDecisionSchema)({ idempotencyKey, owner: scope, request }).pipe(
    Option.flatMap((stored) => withStorage((storage) => storage.setItem(storageKey(scope), stored))),
    Option.isSome,
  );

/** Removes the kept request with this key only, never a later decision that replaced it. */
export const forgetUnconfirmed = (scope: ChangesScope, idempotencyKey: string): void => {
  if (Option.exists(readUnconfirmed(scope), (kept) => kept.idempotencyKey === idempotencyKey)) {
    withStorage((storage) => storage.removeItem(storageKey(scope)));
  }
};
