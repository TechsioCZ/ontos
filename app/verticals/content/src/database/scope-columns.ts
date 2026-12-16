import { ContentScopeSchema } from '@app/content-contracts/scope';
import type { ContentScope } from '@app/content-contracts/scope';
import { eq, isNull, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { Effect, Option, Schema } from 'effect';

import type { ContentUnavailable } from '../../shared/content-errors.ts';
import { contentPersistenceUnavailable } from './persistence-failure.ts';
import { contentVariants } from './schema.ts';

/** How a scope or target is stored: the kind, with the channel and Storefront only where it has one. */
export const scopeColumns = (scope: ContentScope) => ({
  channel: scope.kind === 'TENANT' ? null : scope.channel,
  scopeKind: scope.kind,
  storefrontAppId: scope.kind === 'STOREFRONT' ? scope.storefrontAppId : null,
});

/** Matches a stored scope member, which is NULL where the scope has no such member. */
export const nullableColumn = (column: AnyPgColumn, value: string | null) =>
  value === null ? isNull(column) : eq(column, value);

/**
 * Holds rows of a Storefront target to one registration of its application id, so an id registered again is told
 * nothing that was determined for the earlier one. Without a confirmed registration nothing of a Storefront matches.
 * The other targets have no registration.
 */
export const ofRegistration = (
  column: AnyPgColumn,
  target: ContentScope,
  storefrontApplicationId: string | undefined,
): SQL | undefined => {
  if (target.kind === 'STOREFRONT') {
    return storefrontApplicationId === undefined ? sql`false` : eq(column, storefrontApplicationId);
  }
  return undefined;
};

export const variantScopeColumns = {
  channel: contentVariants.channel,
  scopeKind: contentVariants.scopeKind,
  storefrontAppId: contentVariants.storefrontAppId,
} as const;

const decodeScope = Schema.decodeUnknownOption(ContentScopeSchema);

interface StoredScope {
  readonly channel: string | null;
  readonly scopeKind: string;
  readonly storefrontAppId: string | null;
}

/** The stored columns as the members the scope has: an absent column is an absent member. */
const scopeMembers = ({ channel, scopeKind, storefrontAppId }: StoredScope) => {
  if (channel === null) {
    return { kind: scopeKind };
  }
  return storefrontAppId === null ? { channel, kind: scopeKind } : { channel, kind: scopeKind, storefrontAppId };
};

/** Reads stored scope columns back. A row the schema cannot read is not answered from. */
export const scopeOfColumns = (stored: StoredScope): Effect.Effect<ContentScope, typeof ContentUnavailable.Type> =>
  Option.match(decodeScope(scopeMembers(stored)), {
    onNone: () => Effect.fail(contentPersistenceUnavailable()),
    onSome: (scope) => Effect.succeed(scope),
  });
