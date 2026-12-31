import { scriptedPgClientLayer, testSqlConnection } from '@app/core-runtime/testing/scripted-pg-client';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Effect, Layer } from 'effect';
import { Reactivity } from 'effect/reactivity';

import { channelPublicationRelations } from '../../src/database/schema.ts';
import type { LifecycleTransaction } from '../../src/lifecycle/transaction.ts';

export const tenantId = '10000000-0000-4000-8000-000000000001';
export const targetIdOf = (index: number) => `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

export const targetRow = (index: number, activationEpoch = 9) => ({
  activationEpoch,
  audience: 'PUBLIC',
  channel: 'B2C',
  createdAt: new Date(0),
  createdByPrincipalId: '10000000-0000-4000-8000-000000000010',
  currency: null,
  currentConfigurationVersion: 1,
  generationSequence: 0,
  id: targetIdOf(index),
  identityKey: `target-${index}`,
  intentState: 'ACTIVE',
  invalidationSequence: 0,
  language: null,
  marketId: null,
  output: 'SITEMAP',
  publicKeyDigest: Buffer.alloc(32),
  sellingLegalEntityId: null,
  siteHost: `${index}.example.test`,
  sitePathPrefix: '/',
  storefrontAppId: 'storefront',
  storefrontApplicationId: '10000000-0000-4000-8000-000000000011',
  tenantId,
  version: 1,
});

interface Statement {
  readonly params: readonly unknown[];
  readonly sql: string;
}

/** Drizzle's own statements over scripted answers. An answered row lists its values in the order the read selects them. */
export const makeScriptedTransaction = (answer: (statement: Statement) => readonly object[]) =>
  Effect.gen(function* scriptedTransaction() {
    const statements: Statement[] = [];
    const connection = testSqlConnection((sql, params) =>
      Effect.sync(() => {
        const statement = { params, sql };
        statements.push(statement);
        return answer(statement);
      }),
    );
    const pg = yield* Layer.build(
      scriptedPgClientLayer(Effect.succeed(connection)).pipe(Layer.provide(Reactivity.layer)),
    );
    const database = yield* Effect.provideContext(makeWithDefaults({ relations: channelPublicationRelations }), pg);
    const transaction: LifecycleTransaction = {
      delete: database.delete.bind(database),
      insert: database.insert.bind(database),
      invoke: () => Effect.die('The refresh reads call no routine'),
      scope: { tenantId },
      select: database.select.bind(database),
      update: database.update.bind(database),
    };
    return { statements, transaction };
  });
