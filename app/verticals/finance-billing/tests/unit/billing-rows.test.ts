import { NodeServices } from '@effect/platform-node';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { parse, parsePlPgSQL } from 'libpg-query';
import { FinanceStateSchema } from '../../shared/apis/records.ts';
import { recordChanges } from '../../src/services/record-changes.ts';
import { billingMigration, statements, storedCompanies } from '../support/billing-rows-fixtures.ts';

it.layer(NodeServices.layer)('Finance migration', (suite) => {
  suite.effect('PostgreSQL parses each migration statement, function and verification block', () =>
    Effect.gen(function* parseMigration() {
      for (const statement of yield* statements(billingMigration)) {
        yield* Effect.promise(() => parse(statement));
        if (statement.includes('LANGUAGE plpgsql') || statement.includes('DO $$')) {
          yield* Effect.promise(() => parsePlPgSQL(statement));
        } else if (statement.includes('LANGUAGE sql')) {
          const [, body] = statement.split('$$');
          if (body === undefined) {
            return yield* Effect.die('Missing reader body');
          }
          yield* Effect.promise(() => parse(body));
        }
      }
      return yield* Effect.void;
    }),
  );
});

it.effect('every source fixture decodes and one invoice change writes only that invoice', () =>
  Effect.gen(function* verifyDeltas() {
    for (const company of storedCompanies()) {
      const state = yield* Schema.decodeUnknownEffect(FinanceStateSchema)(company.state);
      expect(yield* recordChanges(state, state)).toEqual({ put: {}, remove: {} });
      const [invoice] = state.invoices;
      if (invoice === undefined) {
        continue;
      }
      const changed = { ...invoice, note: 'Paid' };
      const delta = yield* recordChanges(state, { ...state, invoices: [changed, ...state.invoices.slice(1)] });
      const expected = yield* Schema.encodeEffect(FinanceStateSchema)({
        financialPlanEntries: [],
        invoices: [changed],
      });
      expect(delta).toEqual({ put: { invoices: expected.invoices }, remove: {} });
    }
  }),
);
