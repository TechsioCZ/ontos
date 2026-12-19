import { Effect, Option, Redacted, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { HttpClient, HttpClientError, HttpClientResponse } from 'effect/http';
import type { HttpClientRequest } from 'effect/http';

import {
  ObjectStorageNetworkError,
  ObjectStorageServerError,
  unconfiguredObjectStorage,
} from '../../src/media/object-storage.ts';
import type { S3ObjectStorageConfigValue } from '../../src/media/s3-config.ts';
import { makeS3ObjectStorage } from '../../src/media/s3-object-storage.ts';
import {
  MediaStorageKeySchema,
  deriveMediaDisposalMarkerKey,
  deriveMediaStorageKey,
} from '../../src/media/storage-key.ts';
import type { MediaStorageKey } from '../../src/media/storage-key.ts';

/*
 * `erase` of the S3 adapter against a scripted HttpClient: which requests it sends and what it concludes from the
 * answers. The provider behaviour itself is proven against MinIO and the R2-behaviour mock in tests/integration.
 */

const identity = {
  mediaAssetId: '00000000-0000-4000-8000-0000000000a1',
  tenantId: '00000000-0000-4000-8000-000000000001',
};
const key = deriveMediaStorageKey(identity);
/** A key that starts with the erased one: a prefix listing returns it, and it must never be touched. */
const longerKey = `${key}-other`;
const WORM = 'Object is WORM protected and cannot be overwritten';
const PROVIDER_TEXT = 'sensitive provider text';

const config: S3ObjectStorageConfigValue = {
  accessKeyId: Redacted.make('unit-test-access-id'),
  addressingStyle: 'path',
  bucket: 'unit-bucket',
  conditionalCreate: 'supported',
  endpoint: new URL('https://storage.example.test'),
  fingerprint: '0123456789abcdef',
  partSizeBytes: Option.none(),
  providerId: 's3:0123456789abcdef',
  region: 'auto',
  requestTimeoutMillis: Option.none(),
  secretAccessKey: Redacted.make('unit-test-secret-value'),
};

interface Stored {
  readonly id: string;
  readonly key: string;
}

interface Seen {
  readonly headers: Readonly<Record<string, string>>;
  readonly method: string;
  readonly url: URL;
}

/** One controlled answer in place of the provider's own, or `'lost'`: the request is applied and never answered. */
type Override = (seen: Seen) => Response | 'lost' | 'reset' | undefined;

interface FakeOptions {
  /** Whether the key holds an object on a provider with no version listing. */
  readonly object?: boolean;
  readonly override?: Override;
  /** How many entries one listing page holds. Default: all of them. */
  readonly pageSize?: number;
  readonly uploads?: readonly Stored[];
  /** None: the provider answers 501 to the version listing. */
  readonly versions?: readonly (Stored & { readonly marker?: boolean })[];
}

const escaped = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const errorAnswer = (status: number, code: string, message = PROVIDER_TEXT) =>
  new Response(`<Error><Code>${code}</Code><Message>${message}</Message></Error>`, { status });

const fakeProvider = (options: FakeOptions) => {
  const requests: Seen[] = [];
  let versions = options.versions === undefined ? undefined : [...options.versions];
  let uploads = [...(options.uploads ?? [])];
  let object = options.object ?? false;

  const page = <Entry extends Stored>(
    entries: readonly Entry[],
    url: URL,
    root: string,
    idParameter: string,
    entry: (value: Entry) => string,
  ) => {
    const prefix = url.searchParams.get('prefix') ?? '';
    const matching = entries.filter((value) => value.key.startsWith(prefix));
    const after = url.searchParams.get(idParameter);
    const from = after === null ? 0 : matching.findIndex((value) => value.id === after) + 1;
    const size = options.pageSize ?? matching.length;
    const shown = matching.slice(from, from + size);
    const truncated = from + size < matching.length;
    const last = shown.at(-1);
    const nextId = idParameter === 'version-id-marker' ? 'NextVersionIdMarker' : 'NextUploadIdMarker';
    const cursor = escaped(`${last?.key ?? ''}[cursor:v2]`);
    const markers = truncated
      ? `<NextKeyMarker>${cursor}</NextKeyMarker><${nextId}>${escaped(last?.id ?? '')}</${nextId}>`
      : '';
    return new Response(
      `<${root}><IsTruncated>${truncated}</IsTruncated>${markers}${shown.map(entry).join('')}</${root}>`,
    );
  };

  const listing = (url: URL): Response => {
    if (url.searchParams.has('uploads')) {
      return page(
        uploads,
        url,
        'ListMultipartUploadsResult',
        'upload-id-marker',
        (value) => `<Upload><Key>${value.key}</Key><UploadId>${escaped(value.id)}</UploadId></Upload>`,
      );
    }
    if (versions === undefined) {
      return errorAnswer(501, 'NotImplemented');
    }
    return page(versions, url, 'ListVersionsResult', 'version-id-marker', (value) => {
      const tag = value.marker === true ? 'DeleteMarker' : 'Version';
      return `<${tag}><Key>${value.key}</Key><VersionId>${escaped(value.id)}</VersionId></${tag}>`;
    });
  };

  const remove = (url: URL): Response => {
    const uploadId = url.searchParams.get('uploadId');
    const versionId = url.searchParams.get('versionId');
    uploads = uploads.filter((value) => value.id !== uploadId);
    versions = versions?.filter((value) => value.id !== versionId);
    object &&= uploadId !== null || versionId !== null;
    return new Response(null, { status: 204 });
  };

  const head = (): Response => {
    const present =
      versions === undefined ? object : versions.some((value) => value.key === key && value.marker !== true);
    return new Response(null, { headers: { 'content-length': '3' }, status: present ? 200 : 404 });
  };

  const genuine = (method: string, url: URL): Response => {
    if (method === 'DELETE') {
      return remove(url);
    }
    return method === 'HEAD' ? head() : listing(url);
  };

  const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest, url) => {
    const seen: Seen = { headers: request.headers, method: request.method, url };
    requests.push(seen);
    const override = options.override?.(seen);
    const transportFailure = Effect.fail(
      new HttpClientError.HttpClientError({
        reason: new HttpClientError.TransportError({ cause: new Error('ECONNRESET'), request }),
      }),
    );
    if (override === 'reset') {
      return transportFailure;
    }
    if (override === 'lost') {
      genuine(request.method, url);
      return transportFailure;
    }
    return Effect.succeed(HttpClientResponse.fromWeb(request, override ?? genuine(request.method, url)));
  });

  const eraseOf = (erased: MediaStorageKey) =>
    makeS3ObjectStorage(config).pipe(
      Effect.flatMap((storage) => storage.erase(erased)),
      Effect.provideService(HttpClient.HttpClient, client),
    );

  const holds = makeS3ObjectStorage(config).pipe(
    Effect.flatMap((storage) => storage.holds(key)),
    Effect.provideService(HttpClient.HttpClient, client),
  );

  return {
    erase: eraseOf(key),
    eraseOf,
    holds,
    remaining: () => ({ object, uploads, versions }),
    removals: () => requests.filter((seen) => seen.method === 'DELETE'),
    requests,
  };
};

const removalsOf = (provider: ReturnType<typeof fakeProvider>) =>
  provider.removals().map(({ url }) => `${url.pathname}${url.search}`);
const path = `/unit-bucket/${key}`;
const oneVersion = [{ id: 'v1', key }];
const refuseHead: Override = (seen) => (seen.method === 'HEAD' ? new Response(null, { status: 403 }) : undefined);
const isRemovalOf =
  (versionId: string): ((seen: Seen) => boolean) =>
  (seen) =>
    seen.method === 'DELETE' && seen.url.searchParams.get('versionId') === versionId;
const listingUrls = (provider: ReturnType<typeof fakeProvider>) =>
  provider.requests.filter((seen) => seen.method === 'GET').map(({ url }) => url);

it.effect('removes every upload, version and delete marker of exactly the key, by id, and reads back', () =>
  Effect.gen(function* everyVersion() {
    const provider = fakeProvider({
      uploads: [
        { id: 'u1', key },
        { id: 'u2', key: longerKey },
      ],
      versions: [
        { id: 'm1', key, marker: true },
        { id: 'a&b', key },
        { id: 'null', key },
        { id: 'v9', key: longerKey },
      ],
    });
    expect(yield* provider.erase).toStrictEqual({ kind: 'erased' });
    expect(removalsOf(provider)).toStrictEqual([
      `${path}?uploadId=u1`,
      `${path}?versionId=m1`,
      `${path}?versionId=a%26b`,
      `${path}?versionId=null`,
    ]);
    expect(provider.remaining().versions).toStrictEqual([{ id: 'v9', key: longerKey }]);
    expect(provider.remaining().uploads).toStrictEqual([{ id: 'u2', key: longerKey }]);
    // The read back comes after the last removal: both listings and a HEAD.
    const after = provider.requests.slice(provider.requests.findLastIndex(({ method }) => method === 'DELETE') + 1);
    expect(after.map(({ method, url }) => `${method} ${url.pathname}`)).toStrictEqual([
      'GET /unit-bucket',
      'GET /unit-bucket',
      `HEAD ${path}`,
    ]);
    for (const url of listingUrls(provider)) {
      expect(url.searchParams.get('prefix')).toBe(key);
    }
    for (const { headers } of provider.requests) {
      expect(Object.keys(headers)).not.toContain('x-amz-bypass-governance-retention');
    }
  }),
);

it.effect('follows truncated listings with the markers as they came, and stops past the key', () =>
  Effect.gen(function* pagination() {
    const provider = fakeProvider({
      pageSize: 1,
      uploads: [
        { id: 'u1', key },
        { id: 'u2', key },
      ],
      versions: [
        { id: 'v1', key },
        { id: 'v2', key },
        { id: 'v3', key },
        { id: 'w1', key: longerKey },
        { id: 'w2', key: longerKey },
      ],
    });
    expect(yield* provider.erase).toStrictEqual({ kind: 'erased' });
    expect(removalsOf(provider)).toStrictEqual([
      `${path}?uploadId=u1`,
      `${path}?uploadId=u2`,
      `${path}?versionId=v1`,
      `${path}?versionId=v2`,
      `${path}?versionId=v3`,
    ]);
    const versionPages = listingUrls(provider).filter((url) => url.searchParams.has('versions'));
    expect(versionPages[1]?.searchParams.get('key-marker')).toBe(`${key}[cursor:v2]`);
    expect(versionPages[1]?.searchParams.get('version-id-marker')).toBe('v1');
    // The page with the first longer key is the last one read: `w2` is never asked for.
    expect(versionPages.map((url) => url.searchParams.get('version-id-marker'))).not.toContain('w1');
  }),
);

it.effect('handles a provider that answers 501 to the version listing as unversioned', () =>
  Effect.gen(function* unversioned() {
    const provider = fakeProvider({ object: true });
    expect(yield* provider.erase).toStrictEqual({ kind: 'erased' });
    expect(removalsOf(provider)).toStrictEqual([path]);
    // A repeat, and a key nothing was ever stored under, are erased too.
    expect(yield* provider.erase).toStrictEqual({ kind: 'erased' });
  }),
);

it.effect('never says erased when a delete by key alone made a delete marker', () =>
  Effect.gen(function* hidden() {
    const provider = fakeProvider({
      object: false,
      override: (seen) =>
        seen.method === 'DELETE'
          ? new Response(null, { headers: { 'x-amz-delete-marker': 'true' }, status: 204 })
          : undefined,
    });
    expect(yield* provider.erase).toStrictEqual({ kind: 'indeterminate' });
  }),
);

it.effect('answers blocked for every documented or observed refusal, after removing what it can', () =>
  Effect.forEach(
    [
      errorAnswer(403, 'AccessDenied'),
      errorAnswer(409, 'ObjectLockedByBucketPolicy'),
      errorAnswer(400, 'InvalidRequest', WORM),
    ],
    (refusal) =>
      Effect.gen(function* refused() {
        const provider = fakeProvider({
          override: (seen) => (isRemovalOf('locked')(seen) ? refusal.clone() : undefined),
          versions: [
            { id: 'locked', key },
            { id: 'free', key },
          ],
        });
        expect(yield* provider.erase).toStrictEqual({ kind: 'blocked' });
        expect(provider.remaining().versions).toStrictEqual([{ id: 'locked', key }]);
      }),
    { concurrency: 1, discard: true },
  ),
);

it.effect('answers blocked, removing nothing, when the provider refuses to list', () =>
  Effect.forEach(
    ['uploads', 'versions'],
    (listed) =>
      Effect.gen(function* refusedListing() {
        const provider = fakeProvider({
          override: (seen) => (seen.url.searchParams.has(listed) ? errorAnswer(403, 'AccessDenied') : undefined),
          versions: oneVersion,
        });
        expect(yield* provider.erase).toStrictEqual({ kind: 'blocked' });
        expect(provider.removals()).toHaveLength(0);
      }),
    { concurrency: 1, discard: true },
  ),
);

it.effect('fails, removing nothing, when a listing cannot be trusted or read', () =>
  Effect.forEach(
    [
      // Credentials or a clock the provider does not accept are a technical failure, not a refusal of this object.
      () => errorAnswer(403, 'SignatureDoesNotMatch'),
      () => errorAnswer(404, 'NoSuchBucket'),
      () => errorAnswer(500, 'InternalError'),
      // A provider that ignores the listing parameter answers another document.
      () => new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>'),
      () => new Response('<ListVersionsResult><IsTruncated>false</IsTruncated>'),
      () => new Response('<ListVersionsResult><IsTruncated>true</IsTruncated></ListVersionsResult>'),
      // The same marker for ever.
      () =>
        new Response(
          '<ListVersionsResult><IsTruncated>true</IsTruncated><NextKeyMarker>again</NextKeyMarker></ListVersionsResult>',
        ),
    ],
    (answer) =>
      Effect.gen(function* untrusted() {
        const provider = fakeProvider({
          override: (seen) => (seen.url.searchParams.has('versions') ? answer() : undefined),
          versions: oneVersion,
        });
        const failure = yield* Effect.flip(provider.erase);
        expect(Schema.is(ObjectStorageServerError)(failure)).toBe(true);
        expect(failure.reason).not.toContain(PROVIDER_TEXT);
        expect(failure.reason).not.toContain(key);
        expect(provider.removals()).toHaveLength(0);
      }),
    { concurrency: 1, discard: true },
  ),
);

it.effect('answers partial when some were removed and fails when a technical fault removed nothing', () =>
  Effect.gen(function* technicalFaults() {
    const some = fakeProvider({
      override: (seen) => (isRemovalOf('v1')(seen) ? errorAnswer(500, 'InternalError') : undefined),
      versions: [
        { id: 'v1', key },
        { id: 'v2', key },
      ],
    });
    expect(yield* some.erase).toStrictEqual({ kind: 'partial' });
    expect(some.remaining().versions).toStrictEqual(oneVersion);

    const none = fakeProvider({
      override: (seen) => (seen.method === 'DELETE' ? errorAnswer(500, 'InternalError') : undefined),
      versions: oneVersion,
    });
    const failure = yield* Effect.flip(none.erase);
    expect(Schema.is(ObjectStorageServerError)(failure)).toBe(true);
    expect(failure.reason).not.toContain(PROVIDER_TEXT);

    // A removal that was never answered may still be carried out, so nothing definite is claimed.
    const unanswered = fakeProvider({
      override: (seen) => {
        if (isRemovalOf('v1')(seen)) {
          return 'reset';
        }
        return isRemovalOf('v2')(seen) ? errorAnswer(500, 'InternalError') : undefined;
      },
      versions: [
        { id: 'v1', key },
        { id: 'v2', key },
      ],
    });
    expect(yield* unanswered.erase).toStrictEqual({ kind: 'indeterminate' });

    const unreachable = fakeProvider({
      override: (seen) => (seen.method === 'GET' ? 'reset' : undefined),
      versions: oneVersion,
    });
    expect(Schema.is(ObjectStorageNetworkError)(yield* Effect.flip(unreachable.erase))).toBe(true);
  }),
);

it.effect('proves nothing when the version listing stops being one after it was read', () =>
  Effect.gen(function* listingWithdrawn() {
    const lateRefusal = fakeProvider({
      override: (seen) =>
        seen.url.searchParams.has('version-id-marker') ? errorAnswer(501, 'NotImplemented') : undefined,
      pageSize: 1,
      versions: [
        { id: 'v1', key },
        { id: 'v2', key },
      ],
    });
    expect(Schema.is(ObjectStorageServerError)(yield* Effect.flip(lateRefusal.erase))).toBe(true);
    expect(lateRefusal.removals()).toHaveLength(0);

    let removed = false;
    const withdrawn = fakeProvider({
      override: (seen) => {
        removed ||= seen.method === 'DELETE';
        return removed && seen.url.searchParams.has('versions') ? errorAnswer(501, 'NotImplemented') : undefined;
      },
      versions: oneVersion,
    });
    expect(yield* withdrawn.erase).toStrictEqual({ kind: 'indeterminate' });
  }),
);

it.effect('lets the read back decide a removal whose answer was lost, and is indeterminate without one', () =>
  Effect.gen(function* lostAnswer() {
    const committed = fakeProvider({
      override: (seen) => (seen.method === 'DELETE' ? 'lost' : undefined),
      versions: oneVersion,
    });
    expect(yield* committed.erase).toStrictEqual({ kind: 'erased' });

    const unread = fakeProvider({
      override: (seen) => (seen.method === 'HEAD' ? errorAnswer(500, 'InternalError') : undefined),
      versions: oneVersion,
    });
    expect(yield* unread.erase).toStrictEqual({ kind: 'indeterminate' });

    // A read back the provider refuses proves nothing either.
    let removed = false;
    const refused = fakeProvider({
      override: (seen) => {
        removed ||= seen.method === 'DELETE';
        return removed && seen.method === 'GET' ? errorAnswer(403, 'AccessDenied') : undefined;
      },
      versions: oneVersion,
    });
    expect(yield* refused.erase).toStrictEqual({ kind: 'indeterminate' });
  }),
);

it.effect('answers for a refused HEAD as a refusal: indeterminate after removals, blocked without any', () =>
  Effect.gen(function* refusedHead() {
    expect(yield* fakeProvider({ override: refuseHead, versions: oneVersion }).erase).toStrictEqual({
      kind: 'indeterminate',
    });
    expect(yield* fakeProvider({ override: refuseHead, versions: [] }).erase).toStrictEqual({ kind: 'blocked' });
  }),
);

it.effect('treats an id the provider no longer has as removed', () =>
  Effect.gen(function* alreadyGone() {
    const provider = fakeProvider({
      override: (seen) =>
        seen.method === 'DELETE' && seen.url.searchParams.has('uploadId')
          ? errorAnswer(404, 'NoSuchUpload')
          : undefined,
      versions: [],
    });
    expect(yield* provider.erase).toStrictEqual({ kind: 'erased' });
  }),
);

it.effect('has a marker key that is no storage key, and an unconfigured store that erases nothing', () =>
  Effect.gen(function* markerAndUnconfigured() {
    const marker = deriveMediaDisposalMarkerKey(identity);
    expect(marker).toMatch(/^core-media\/v1\/disposed\/[0-9a-f]{64}$/u);
    expect(
      deriveMediaDisposalMarkerKey({
        mediaAssetId: identity.mediaAssetId.toUpperCase(),
        tenantId: identity.tenantId.toUpperCase(),
      }),
    ).toBe(marker);
    expect(marker.endsWith(key.slice(key.lastIndexOf('/')))).toBe(false);
    // A stored row can never carry a marker as its storage key.
    expect(Schema.is(MediaStorageKeySchema)(marker)).toBe(false);
    const failure = yield* Effect.flip(unconfiguredObjectStorage.erase(key));
    expect(Schema.is(ObjectStorageNetworkError)(failure)).toBe(true);
  }),
);

it.effect('sends nothing for a key that is not the key of stored content', () =>
  Effect.forEach(
    [
      // The bucket itself, paths a URL resolves to another object, another object's address and the disposal marker.
      '',
      `${key}/../${key}`,
      `${key}?versionId=v1`,
      `${key}#fragment`,
      longerKey,
      'core-media/v1/',
      deriveMediaDisposalMarkerKey(identity),
    ],
    (notContent) =>
      Effect.gen(function* refusedKey() {
        const provider = fakeProvider({ object: true, versions: oneVersion });
        // A caller that lost the brand's checks: only the adapter's own check is left.
        const erased = MediaStorageKeySchema.make(notContent, { disableChecks: true });
        const failure = yield* Effect.flip(provider.eraseOf(erased));
        expect(Schema.is(ObjectStorageServerError)(failure)).toBe(true);
        expect(provider.requests).toHaveLength(0);
      }),
    { concurrency: 1, discard: true },
  ),
);

it.effect('says something is held for a version, a marker or an upload of the key, and changes nothing', () =>
  Effect.gen(function* probe() {
    for (const [options, held] of [
      [{ versions: oneVersion }, true],
      [{ versions: [{ id: 'm1', key, marker: true }] }, true],
      [{ uploads: [{ id: 'u1', key }], versions: [] }, true],
      [{ versions: [{ id: 'v1', key: longerKey }] }, false],
      // A provider with no version listing is asked for the object and the uploads.
      [{ object: true }, true],
      [{}, false],
    ] as const) {
      const provider = fakeProvider(options);
      expect(yield* provider.holds).toBe(held);
      expect(provider.removals()).toHaveLength(0);
    }
    const refused = fakeProvider({ override: refuseHead, versions: [] });
    expect(Schema.is(ObjectStorageServerError)(yield* Effect.flip(refused.holds))).toBe(true);
  }),
);
