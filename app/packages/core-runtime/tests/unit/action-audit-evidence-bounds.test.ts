import { Effect, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { createActionCollector } from '../../src/actions/collector.ts';

/** A schema that would accept every probe, so only the collector's own bounds can refuse one. */
const permissiveEvidence = Schema.Struct({
  actionKey: Schema.optionalKey(Schema.Unknown),
  note: Schema.optionalKey(Schema.String),
  resultHash: Schema.optionalKey(Schema.Unknown),
});

const makeCollector = () =>
  createActionCollector(
    {},
    'shell.core',
    { captureMode: 'metadata_only', policyKey: 'evidence.v1' },
    permissiveEvidence,
  );

/** `{"note":""}` is 11 bytes of encoded JSON around the padding. */
const noteOfEncodedBytes = (bytes: number) => ({ note: 'x'.repeat(bytes - 11) });

it.effect('bounds handler audit evidence at 4 KiB of encoded JSON', () =>
  Effect.gen(function* boundsHandlerAuditEvidence() {
    const atLimit = makeCollector();
    yield* atLimit.recordAuditEvidence(noteOfEncodedBytes(4096));
    expect(atLimit.snapshot().auditEvidence['note']).toHaveLength(4085);

    const overLimit = makeCollector();
    const error = yield* Effect.flip(overLimit.recordAuditEvidence(noteOfEncodedBytes(4097)));
    expect(Predicate.isTagged(error, 'ActionCollectorError')).toBe(true);
    expect(overLimit.snapshot().auditEvidence).toEqual({});
  }),
);

it.effect('counts UTF-8 bytes, not characters, toward the 4 KiB bound', () =>
  Effect.gen(function* countsAuditEvidenceBytes() {
    // `é` is one UTF-16 code unit but two UTF-8 bytes: 11 + 1 + 2 × 2042 = 4096 bytes in 2054 code units.
    const atLimit = makeCollector();
    yield* atLimit.recordAuditEvidence({ note: `x${'é'.repeat(2042)}` });
    expect(atLimit.snapshot().auditEvidence['note']).toHaveLength(2043);

    // 11 + 2 × 2043 = 4097 bytes, although the JSON is only 2054 code units long.
    const overLimit = makeCollector();
    const error = yield* Effect.flip(overLimit.recordAuditEvidence({ note: 'é'.repeat(2043) }));
    expect(Predicate.isTagged(error, 'ActionCollectorError')).toBe(true);
    expect(overLimit.snapshot().auditEvidence).toEqual({});
  }),
);

it.effect('refuses handler audit evidence that would replace runtime-owned fields', () =>
  Effect.gen(function* refusesRuntimeOwnedAuditFields() {
    yield* makeCollector().recordAuditEvidence({ note: 'declared' });

    const actionKey = yield* Effect.flip(makeCollector().recordAuditEvidence({ actionKey: 'forged.action' }));
    const resultHash = yield* Effect.flip(makeCollector().recordAuditEvidence({ resultHash: 'forged-hash' }));
    expect(Predicate.isTagged(actionKey, 'ActionCollectorError')).toBe(true);
    expect(Predicate.isTagged(resultHash, 'ActionCollectorError')).toBe(true);
  }),
);
