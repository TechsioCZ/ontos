import { defineScopedRoutine } from '@app/core-runtime';
import type { ScopedRoutineInvoker } from '@app/core-runtime';
import { Effect, Option, Schema } from 'effect';

export class SymmyMediaAssetStoreError extends Schema.TaggedError<SymmyMediaAssetStoreError>()(
  'SymmyMediaAssetStoreError',
  { cause: Schema.optionalKey(Schema.Defect()) },
) {}

const routineBase = { ownerModuleKey: 'integration.symmy', schema: 'symmy_integration' } as const;
const assetRow = Schema.Struct({ asset_id: Schema.String.check(Schema.isUUID()) });
const findAsset = defineScopedRoutine({
  ...routineBase,
  name: 'find_symmy_media_asset',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
  ],
  resultSchema: assetRow,
  routineKey: 'symmy-media.find-asset',
});
const recordAsset = defineScopedRoutine({
  ...routineBase,
  name: 'record_symmy_media_asset',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
  ],
  resultSchema: assetRow,
  routineKey: 'symmy-media.record-asset',
});

const replaceAsset = defineScopedRoutine({
  ...routineBase,
  name: 'replace_symmy_media_asset',
  parameters: [
    { source: 'tenantId', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'uuid' },
    { source: 'input', type: 'text' },
  ],
  resultSchema: assetRow,
  routineKey: 'symmy-media.replace-asset',
});

/** One image URL of one route, named by the digest the table is keyed by. */
export interface SymmyMediaAssetKey {
  readonly routeId: string;
  readonly urlDigest: string;
}
export interface SymmyMediaAssetRecord extends SymmyMediaAssetKey {
  readonly assetId: string;
  readonly contentSha256: string;
  /** The recorded asset that can no longer be served and that this one takes the place of. */
  readonly replacedAssetId?: string | undefined;
  readonly url: string;
}

const failure = (cause: unknown) => new SymmyMediaAssetStoreError({ cause });
/** A write that answers no row recorded nothing. */
const unrecorded = () => new SymmyMediaAssetStoreError({});

/** The Tenant of both routines is the verified one of the worker delivery, never part of the key. */
export const symmyMediaAssetStore = (invoker: ScopedRoutineInvoker) => ({
  /** The asset the URL already became, if any. */
  lookup: Effect.fn('SymmyMediaAssetStore.lookup')(function* lookup({ routeId, urlDigest }: SymmyMediaAssetKey) {
    const [row] = yield* invoker.invoke(findAsset, [routeId, urlDigest]).pipe(Effect.mapError(failure));
    return Option.fromUndefinedOr(row?.asset_id);
  }),
  /** The asset recorded for the URL: this one, or the one another job recorded first. */
  record: Effect.fn('SymmyMediaAssetStore.record')(function* record(input: SymmyMediaAssetRecord) {
    const { assetId, contentSha256, replacedAssetId, routeId, url, urlDigest } = input;
    const written =
      replacedAssetId === undefined
        ? invoker.invoke(recordAsset, [routeId, urlDigest, url, assetId, contentSha256])
        : invoker.invoke(replaceAsset, [routeId, urlDigest, replacedAssetId, assetId, contentSha256]);
    const [row] = yield* written.pipe(Effect.mapError(failure));
    return row === undefined ? yield* unrecorded() : row.asset_id;
  }),
});
