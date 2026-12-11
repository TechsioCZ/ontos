import { Effect, Schema } from 'effect';
import { FailedResponseSchema, version } from '../support/price-group-current-failure.ts';
import { catalogInputFrameLimitStage, priceGroupCurrentInputGuard } from '../support/price-group-current-input.ts';
import { describe, expect, it } from 'effect-rstest';

const encoder = new TextEncoder();
const unicodeFrame = `"${'é'.repeat(131_071)}"\n`;

describe('Catalog fixture input frame budget', () => {
  it('resets at every LF even across coalesced and split frames exceeding the budget in aggregate', () => {
    const guard = priceGroupCurrentInputGuard();
    const frames = encoder.encode(unicodeFrame.repeat(3));
    expect(frames.byteLength).toBeGreaterThan(524_288);
    const first = frames.subarray(0, 2);
    const rest = frames.subarray(2);
    expect([...guard(first)]).toEqual([]);
    const payload = encoder.encode(unicodeFrame.trimEnd());
    expect([...guard(rest)]).toEqual([payload, payload, payload]);
  });

  it('counts UTF-8 bytes and the LF at the exact limit across chunks', () => {
    const guard = priceGroupCurrentInputGuard();
    const payload = encoder.encode(`"${'é'.repeat(262_142)}a"`);
    expect(payload.byteLength).toBe(524_287);
    expect([...guard(payload)]).toEqual([]);
    expect([...guard(encoder.encode('\n'))]).toEqual([payload]);
  });

  it('refuses the over-limit frame with the fixed failure, preserving prior complete frames', () => {
    const guard = priceGroupCurrentInputGuard();
    const payload = encoder.encode(`${'é'.repeat(262_143)}"`);
    const prefix = encoder.encode('0\n"');
    expect([...guard(prefix)]).toEqual([encoder.encode('0')]);
    expect([...guard(payload)]).toEqual(['CATALOG_INPUT_FRAME_LIMIT']);
    const coalesced = encoder.encode(`0\n"${'é'.repeat(262_143)}"\n`);
    expect([...priceGroupCurrentInputGuard()(coalesced)]).toEqual([encoder.encode('0'), 'CATALOG_INPUT_FRAME_LIMIT']);
  });
});

it.effect('decodes the Catalog frame-limit reply as exactly three fields', () =>
  Effect.gen(function* verifyFailureSchema() {
    const decode = Schema.decodeUnknownEffect(FailedResponseSchema, { onExcessProperty: 'error' });
    const frame = { stage: catalogInputFrameLimitStage, type: 'FAILED', version };
    const code = 'price_group_not_found';
    expect(yield* decode(frame)).toEqual(frame);
    const invalid = yield* Effect.forEach(
      [
        { ...frame, code },
        { ...frame, extra: true },
        { ...frame, version: 'ontos.customer-price-group-temporal.fixture.v1' },
      ],
      (input) => decode(input).pipe(Effect.flip),
    );
    expect(invalid.every(Schema.isSchemaError)).toBe(true);
    const business = { ...frame, code, stage: 'MUTATION_NOT_FOUND' };
    expect(yield* decode(business)).toEqual(business);
  }),
);
