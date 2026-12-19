import { NodeServices } from '@effect/platform-node';
import { Context, Effect, Exit, FileSystem, Layer, Path, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { MediaUnavailable } from '../../src/media/errors.ts';
import {
  MediaRestoreHold,
  makeMediaRestoreHold,
  mediaRestoreHoldLayer,
  parseRestoreHold,
  restoreHoldVerdict,
} from '../../src/media/restore-hold.ts';

/*
 * The restore hold of Core Media (#1792): a per-tenant switch read from deployment configuration. What is proven here
 * is the reading of the key and the answer per tenant: unset is no hold, an entry holds, a reference lifts, a tenant's
 * own entry beats `*`, and whatever cannot be read exactly holds every tenant. Where the Reads enforce it is proven on
 * PostgreSQL in `core-media-acceptance-pg`.
 */

const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const A = '00000000-0000-4000-8000-00000000000a';
const B = '00000000-0000-4000-8000-00000000000b';
const REF = 'RECON-2026-12-0042';

const verdictsOf = (text: string | undefined) => {
  const policy = parseRestoreHold(text);
  return { a: restoreHoldVerdict(policy, A), b: restoreHoldVerdict(policy, B) };
};

it('holds nobody when the key is unset, empty or an empty list', () => {
  for (const text of [undefined, '', '   ', '[]']) {
    expect(verdictsOf(text)).toEqual({ a: 'allowed', b: 'allowed' });
  }
});

it('holds exactly the named tenant and leaves every other one alone', () => {
  expect(verdictsOf(jsonText([{ tenantId: A }]))).toEqual({ a: 'held', b: 'allowed' });
  expect(verdictsOf(jsonText([{ tenantId: A }, { tenantId: B }]))).toEqual({ a: 'held', b: 'held' });
});

it('matches a tenant whatever the case of the configured uuid', () => {
  expect(restoreHoldVerdict(parseRestoreHold(jsonText([{ tenantId: A.toUpperCase() }])), A)).toBe('held');
});

it('holds every tenant with * and lets a tenant entry with a reconciliation reference lift just that tenant', () => {
  expect(verdictsOf(jsonText([{ tenantId: '*' }]))).toEqual({ a: 'held', b: 'held' });
  expect(verdictsOf(jsonText([{ tenantId: '*' }, { reconciliationRef: REF, tenantId: A }]))).toEqual({
    a: 'allowed',
    b: 'held',
  });
  // A tenant's own hold also beats a lifted *.
  expect(verdictsOf(jsonText([{ reconciliationRef: REF, tenantId: '*' }, { tenantId: A }]))).toEqual({
    a: 'held',
    b: 'allowed',
  });
});

it('holds every tenant for anything that cannot be read exactly', () => {
  const malformed: readonly string[] = [
    'not json',
    '{}',
    '{"tenantId":"*"}',
    '[1]',
    '["*"]',
    '[{}]',
    '[{"tenantId":"tenant-a"}]',
    '[{"tenantId":""}]',
    jsonText([{ tenantId: A, unknown: true }]),
    // A lifted entry needs a real reference: blank, short or unsafe ones are not one.
    jsonText([{ reconciliationRef: '', tenantId: A }]),
    jsonText([{ reconciliationRef: 'ab', tenantId: A }]),
    jsonText([{ reconciliationRef: 'has space', tenantId: A }]),
    jsonText([{ reconciliationRef: 'line\nbreak', tenantId: A }]),
    jsonText([{ reconciliationRef: null, tenantId: A }]),
    // One tenant named twice would be both held and lifted.
    jsonText([{ tenantId: A }, { reconciliationRef: REF, tenantId: A }]),
    jsonText([{ tenantId: A }, { tenantId: A.toUpperCase() }]),
    // A repeated key would silently keep the last value: a lifted `*` here, whatever the first said.
    `[{"tenantId":"${A}","reconciliationRef":"${REF}","tenantId":"*"}]`,
    `[{"tenantId":"*","tenantId":"${A}"}]`,
    `[{"tenantId":"${A}","reconciliationRef":"${REF}","reconciliationRef":"RECON-9999"}]`,
    // A key spelt with an escape is the same key to a JSON parser; it cannot be told apart from a duplicate.
    `[{"tenantId":"${A}","tenant\\u0049d":"*"}]`,
  ];
  for (const text of malformed) {
    expect(verdictsOf(text), text).toEqual({ a: 'config_invalid', b: 'config_invalid' });
  }
});

it.effect('refuses a held tenant as retryable MediaUnavailable and passes the others', () =>
  Effect.gen(function* service() {
    const hold = makeMediaRestoreHold(parseRestoreHold(jsonText([{ tenantId: A }])));
    expect(yield* hold.assertReleased(B)).toBeUndefined();
    const refusal = yield* Effect.flip(hold.assertReleased(A));
    expect(Schema.is(MediaUnavailable)(refusal)).toBe(true);
    // The refusal carries no tenant, key or configuration.
    expect(refusal.reason).not.toContain(A);
  }),
);

const layerWith = (environment: { readonly CORE_MEDIA_RESTORE_HOLD?: string }, envPath = '/nonexistent/hold.env') =>
  Effect.gen(function* loaded() {
    const hold = Context.get(yield* Layer.build(mediaRestoreHoldLayer({ environment, envPath })), MediaRestoreHold);
    return {
      a: yield* Effect.exit(hold.assertReleased(A)),
      b: yield* Effect.exit(hold.assertReleased(B)),
    };
  }).pipe(Effect.scoped);

it.layer(NodeServices.layer, { excludeTestServices: true })('restore hold root environment file', (suite) => {
  suite.effect('keeps the released-hold test double out of production source', () =>
    Effect.gen(function* guard() {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sourceRoot = yield* path.fromFileUrl(new URL('../../src/', import.meta.url));
      const files = (yield* fileSystem.readDirectory(sourceRoot, { recursive: true })).filter(
        (file) => file.endsWith('.ts') && !file.startsWith('testing'),
      );
      const importers: string[] = [];
      for (const file of files) {
        if ((yield* fileSystem.readFileString(path.join(sourceRoot, file))).includes('media-restore-hold')) {
          importers.push(file);
        }
      }
      expect(files.length).toBeGreaterThan(0);
      expect(importers).toEqual([]);
    }),
  );

  suite.effect(
    'treats an empty or blank environment value as unset, so it never lifts a hold the root file states',
    () =>
      Effect.gen(function* emptyEnvironment() {
        const fileSystem = yield* FileSystem.FileSystem;
        const envPath = yield* fileSystem.makeTempFileScoped();
        yield* fileSystem.writeFileString(envPath, `CORE_MEDIA_RESTORE_HOLD='${jsonText([{ tenantId: A }])}'\n`);
        for (const value of ['', '   ']) {
          const held = yield* layerWith({ CORE_MEDIA_RESTORE_HOLD: value }, envPath);
          expect([Exit.isFailure(held.a), Exit.isSuccess(held.b)], `environment value "${value}"`).toEqual([
            true,
            true,
          ]);
        }
        // Neither source lifts the other: a hold in either one stands (the stricter reading), so a stray `[]`, a lifted
        // entry or another tenant's list in the environment does not release the tenant the root file holds.
        for (const value of ['[]', jsonText([{ reconciliationRef: REF, tenantId: A }])]) {
          const stray = yield* layerWith({ CORE_MEDIA_RESTORE_HOLD: value }, envPath);
          expect(Exit.isFailure(stray.a), `environment value ${value}`).toBe(true);
        }
        const both = yield* layerWith({ CORE_MEDIA_RESTORE_HOLD: jsonText([{ tenantId: B }]) }, envPath);
        expect([Exit.isFailure(both.a), Exit.isFailure(both.b)]).toEqual([true, true]);
        // A malformed value in either source holds every tenant.
        const bad = yield* layerWith({ CORE_MEDIA_RESTORE_HOLD: 'not json' }, envPath);
        expect([Exit.isFailure(bad.a), Exit.isFailure(bad.b)]).toEqual([true, true]);
      }).pipe(Effect.scoped),
  );
});

it.effect('reads the key from the environment when the host boots: unset is no hold, a hold is a hold', () =>
  Effect.gen(function* boot() {
    const none = yield* layerWith({});
    expect([Exit.isSuccess(none.a), Exit.isSuccess(none.b)]).toEqual([true, true]);
    const held = yield* layerWith({ CORE_MEDIA_RESTORE_HOLD: jsonText([{ tenantId: A }]) });
    expect([Exit.isFailure(held.a), Exit.isSuccess(held.b)]).toEqual([true, true]);
  }),
);

it.effect('boots with every tenant held when the key is malformed, and never fails to build', () =>
  Effect.gen(function* bootInvalid() {
    const invalid = yield* layerWith({ CORE_MEDIA_RESTORE_HOLD: '[{"tenantId":"x"}]' });
    expect([Exit.isFailure(invalid.a), Exit.isFailure(invalid.b)]).toEqual([true, true]);
  }),
);

it('allows recovery only for the exact operator and restriction approved in a valid tenant hold', () => {
  const record = { mediaAssetId: B, principalId: A, resourceId: 'sheet', resourceType: 'commerce.catalog.document' };
  const policy = parseRestoreHold(jsonText([{ restrictions: [record], tenantId: A }]));
  const hold = makeMediaRestoreHold(policy);
  expect(hold.permitsRecovery(A, record)).toBe(true);
  expect(hold.permitsRecovery(B, record)).toBe(false);
  for (const mismatch of [
    { principalId: B },
    { mediaAssetId: A },
    { resourceId: 'other' },
    { resourceType: 'commerce.catalog.other' },
  ]) {
    expect(hold.permitsRecovery(A, { ...record, ...mismatch })).toBe(false);
  }
  expect(makeMediaRestoreHold(policy, parseRestoreHold('invalid')).permitsRecovery(A, record)).toBe(false);
  expect(makeMediaRestoreHold(parseRestoreHold(jsonText([{ tenantId: '*' }]))).permitsRecovery(A, record)).toBe(false);
});
