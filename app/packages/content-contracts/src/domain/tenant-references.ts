import { Predicate } from 'effect';
import type { Schema } from 'effect';

const isContainer = (value: Schema.Json): value is Schema.JsonArray | Schema.JsonObject =>
  Predicate.isObjectOrArray(value);

/**
 * Where an input or document names another Tenant. Every object that states a `tenantId` is a reference, so a new
 * reference position is checked without being listed.
 */
export const foreignReferencePaths = (
  value: Schema.Json,
  tenantId: string,
  path: readonly string[] = [],
): readonly string[] =>
  isContainer(value)
    ? [
        ...(Predicate.hasProperty(value, 'tenantId') && value.tenantId !== tenantId ? [path.join('.')] : []),
        ...Object.entries<Schema.Json>(value).flatMap(([key, child]) =>
          foreignReferencePaths(child, tenantId, [...path, key]),
        ),
      ]
    : [];
