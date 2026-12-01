import type { OperationalScope } from '@app/core-runtime';
import { Effect, Schema, SchemaTransformation, Struct } from 'effect';

import { ShellSearchResponseSchema } from '../../shared/browser-api.ts';
import type { ShellSearchResult } from '../../shared/browser-api.ts';
import { ShellProviderUnavailableError } from './provider-contracts.ts';
import type { SearchProvider } from './providers.ts';

const [resourceResult, partyResult, counterpartyResult] = ShellSearchResponseSchema.fields.results.value.members;
const ResourceProviderResultSchema = Schema.Struct(Struct.omit(resourceResult.fields, ['kind']));
const PartyProviderResultSchema = Schema.Struct({
  ...Struct.omit(partyResult.fields, ['kind']),
  ref: partyResult.fields.ref.check(
    Schema.makeFilter((ref) =>
      ref.tenantId === undefined ? 'Party search result requires Tenant identity' : undefined,
    ),
  ),
});
const CounterpartyProviderResultSchema = Schema.Struct({
  ...Struct.omit(counterpartyResult.fields, ['kind', 'title']),
  ref: counterpartyResult.fields.ref.check(
    Schema.makeFilter((ref) =>
      ref.tenantId === undefined ? 'Counterparty search result requires Tenant identity' : undefined,
    ),
  ),
});
const RawProviderResultSchema = Schema.Union([
  CounterpartyProviderResultSchema.pipe(
    Schema.decodeTo(
      Schema.toType(counterpartyResult),
      SchemaTransformation.transform<typeof counterpartyResult.Type, typeof CounterpartyProviderResultSchema.Type>({
        decode: (value) => {
          const { title } = value.party;
          const counterparty = { ...value, kind: 'counterparty' } satisfies typeof counterpartyResult.Type;
          return title === undefined ? counterparty : { ...counterparty, title };
        },
        encode: (value) => Struct.omit(value, ['kind', 'title']),
      }),
    ),
  ),
  PartyProviderResultSchema.pipe(
    Schema.decodeTo(
      Schema.toType(partyResult),
      SchemaTransformation.transform<typeof partyResult.Type, typeof PartyProviderResultSchema.Type>({
        decode: (value) => ({ ...value, kind: 'party' }),
        encode: (value) => Struct.omit(value, ['kind']),
      }),
    ),
  ),
  ResourceProviderResultSchema.pipe(
    Schema.decodeTo(
      Schema.toType(resourceResult),
      SchemaTransformation.transform<typeof resourceResult.Type, typeof ResourceProviderResultSchema.Type>({
        decode: (value) => ({ ...value, kind: 'resource' }),
        encode: (value) => Struct.omit(value, ['kind']),
      }),
    ),
  ),
]);

const collisionBelongsToProvider = (
  context: OperationalScope,
  provider: SearchProvider,
  result: Extract<ShellSearchResult, { readonly kind: 'counterparty' }>,
): boolean =>
  result.collision?.counterpartyRefs.every(
    (ref) =>
      ref.tenantId === context.tenantId &&
      ref.moduleId === provider.moduleId &&
      ref.resourceType === provider.descriptor.resourceType,
  ) ?? true;

const counterpartyBelongsToContext = (
  context: OperationalScope,
  result: Extract<ShellSearchResult, { readonly kind: 'counterparty' }>,
): boolean =>
  context.legalEntityId !== undefined &&
  result.ref.tenantId === context.tenantId &&
  result.party.ref.tenantId === context.tenantId &&
  result.legalEntity.tenantId === context.tenantId &&
  result.legalEntity.legalEntityId === context.legalEntityId;

export const resultBelongsToProvider = (
  context: OperationalScope,
  provider: SearchProvider,
  result: ShellSearchResult,
): boolean => {
  if (
    result.ref.moduleId !== provider.moduleId ||
    result.ref.resourceType !== provider.descriptor.resourceType ||
    (result.ref.tenantId !== undefined && result.ref.tenantId !== context.tenantId)
  ) {
    return false;
  }
  if (result.kind === 'party') {
    return result.ref.tenantId === context.tenantId;
  }
  if (result.kind !== 'counterparty') {
    return true;
  }
  return counterpartyBelongsToContext(context, result) && collisionBelongsToProvider(context, provider, result);
};

/** A row whose governed name is not visible sorts after every named row. */
const compareSearchTitles = (left: string | undefined, right: string | undefined): number => {
  if (left === undefined || right === undefined) {
    return Number(left === undefined) - Number(right === undefined);
  }
  return left.localeCompare(right);
};

export const compareSearchResults = (left: ShellSearchResult, right: ShellSearchResult): number => {
  const titleOrder = compareSearchTitles(left.title, right.title);
  return titleOrder === 0 ? left.ref.resourceId.localeCompare(right.ref.resourceId) : titleOrder;
};

export const decodeProviderResults = Effect.fn('OntosSearch.decodeProviderResults')(function* decodeProviderResults(
  values: readonly unknown[],
): Effect.fn.Return<readonly ShellSearchResult[], ShellProviderUnavailableError> {
  return yield* Schema.decodeUnknownEffect(Schema.Array(RawProviderResultSchema), {
    onExcessProperty: 'error',
  })(values).pipe(Effect.mapError((cause) => new ShellProviderUnavailableError({ cause })));
});
