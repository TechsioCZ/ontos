import { Effect, Exit } from 'effect';
import { expect, it } from 'effect-rstest';
import { requireReferenceAccess } from './reference-access.mts';

const input = { legalEntityId: '6c182746-49ca-4074-93f5-3bdfa4d6139b', storefrontAppId: 'ontos-demo-reference' };
const company = { kind: 'company', legalEntityId: input.legalEntityId };
const allowed = {
  authority: [],
  authorityMetadata: 'withheld',
  grantableBy: [],
  outcome: 'ALLOWED',
  reasonCodes: ['allow.granted'],
};

it.effect('asks about my run access for the exact shop, seller markets and tenant stock before writing', () =>
  Effect.gen(function* scopedAccess() {
    const steps: unknown[] = [];
    yield* requireReferenceAccess(input, (question) =>
      Effect.sync(() => {
        steps.push(question);
        return allowed;
      }),
    );
    steps.push('write');
    expect(steps).toEqual([
      {
        capabilityKey: 'commerce.search.storefront-search.publish',
        mode: 'run',
        scope: company,
        target: { moduleKey: 'commerce.search', recordKey: input.storefrontAppId },
      },
      { capabilityKey: 'commerce.market-catalog.market.list', mode: 'run', scope: company },
      {
        capabilityKey: 'commerce.inventory.stock-position.record-opening-count',
        mode: 'run',
        scope: { kind: 'tenant' },
      },
      'write',
    ]);
  }),
);

for (const [name, response] of Object.entries({
  approval: { ...allowed, outcome: 'NEEDS_APPROVAL', reasonCodes: ['approval.required'] },
  malformed: { outcome: 'ALLOWED' },
  missing: { ...allowed, outcome: 'DENIED', reasonCodes: ['deny.declaration_missing'] },
  refusal: { ...allowed, outcome: 'DENIED', reasonCodes: ['deny.insufficient_grant'] },
  stale: { ...allowed, admissionDeadline: '1970-01-01T00:00:00.000Z' },
  unavailable: null,
})) {
  it.effect(`blocks mutations on ${name} for any required capability`, () =>
    Effect.gen(function* refusedAccess() {
      for (const index of [0, 1, 2]) {
        let calls = 0;
        let writes = 0;
        const result = yield* Effect.exit(
          requireReferenceAccess(input, () => {
            calls += 1;
            if (calls !== index + 1) {
              return Effect.succeed(allowed);
            }
            return response === null ? Effect.fail('unavailable') : Effect.succeed(response);
          }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                writes += 1;
              }),
            ),
          ),
        );
        expect(Exit.isFailure(result)).toBe(true);
        expect(writes).toBe(0);
      }
    }),
  );
}
