import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Path } from 'effect';
import { expect, it } from 'effect-rstest';

// demo_email.pending_deliveries() bypasses row security, so each "already in the ledger" check must name the candidate's
// company itself. A check on the key alone lets one company's row hide another company's e-mail forever.
const ledgerLookup = /NOT EXISTS \(SELECT 1 FROM demo_email\.deliveries d\s+WHERE /gu;
const companyLookup =
  /NOT EXISTS \(SELECT 1 FROM demo_email\.deliveries d\s+WHERE d\.tenant_id = (?<alias>\w+)\.tenant_id AND d\.legal_entity_id = \k<alias>\.legal_entity_id\s+AND d\.dedupe_key = /gu;

it.layer(NodeServices.layer)((suite) => {
  suite.effect('matches every pending e-mail only against ledger rows of its own company', () =>
    Effect.gen(function* currentDiscovery() {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const drizzle = yield* path.fromFileUrl(new URL('../../drizzle/', import.meta.url));
      const folders = (yield* fileSystem.readDirectory(drizzle)).toSorted();
      const definitions = yield* Effect.forEach(
        folders,
        (folder) =>
          fileSystem
            .readFileString(path.join(drizzle, folder, 'migration.sql'))
            .pipe(Effect.map((sql) => ({ folder, sql }))),
        { concurrency: 1 },
      );
      const current = definitions.findLast(({ sql }) =>
        sql.includes('CREATE OR REPLACE FUNCTION "demo_email"."pending_deliveries"'),
      );
      if (current === undefined) {
        expect.unreachable('No migration defines demo_email.pending_deliveries');
      }
      const orderStart = current.sql.indexOf('FROM demo_merchandise.orders');
      const orderPage = current.sql.indexOf('ORDER BY c.created_at, c.key LIMIT', orderStart);
      expect(orderStart).toBeGreaterThanOrEqual(0);
      expect(orderPage).toBeGreaterThan(orderStart);
      const orders = current.sql.slice(orderStart, orderPage);
      expect(current.sql).toContain('p_akros boolean DEFAULT false');
      expect(current.sql).toContain("p_storefront_legal_entity_id <> '71000000-0000-4000-8000-000000000024'::uuid");
      expect(orders).toContain("WHEN payment->>'status' = 'PAID'");
      expect(orders).toContain("payment->>'provider' IS DISTINCT FROM 'MOCK_HOSTED'");
      expect(orders).toContain("THEN 'PAYMENT_CONFIRMED'");
      expect(orders).toContain("payment->>'method' IN ('BANK_TRANSFER_ADVANCE', 'ONLINE_GATEWAY')");
      expect(orders).toContain("payment->>'status' IN ('PENDING', 'UNPAID')");
      expect(orders).toContain("o.document->>'status' IN ('NEW', 'CONFIRMED')");
      expect(orders).toContain("THEN 'PAYMENT_PENDING'");
      // Neither suppressed notice gets a ledger row; discovering it before LIMIT would starve later orders.
      const waiting = orders.slice(
        orders.indexOf("WHEN o.document->>'status' IN ('NEW', 'CONFIRMED')"),
        orders.indexOf("THEN 'PAYMENT_PENDING'"),
      );
      expect(waiting).toContain(
        `AND NOT (o.document @? '$.shipping ? (@.method == "TOPTRANS" && @.priceMinor == 0 && @.fromMinor > 0)')`,
      );
      expect(orders).toContain(
        "AND (NOT v_akros OR e.event = 'ORDER_CREATED' OR o.document->>'status' <> 'CANCELLED')",
      );
      expect(orders).toContain(
        "WHERE v_akros AND NOT (o.document ? 'demoCleanup') AND o.document->>'status' <> 'CANCELLED'",
      );
      expect(orders).toContain("NOT v_akros OR e.event NOT IN ('SHIPPED', 'DELIVERED', 'CANCELLED')");
      expect(current.sql).toContain("'akros_payments_since:' || p_storefront_legal_entity_id::text");
      expect(current.sql).toContain("pg_input_is_valid(s.value, 'timestamptz')");
      expect(orders).toContain(
        "o.created_at >= v_payments_since AND (o.document->>'createdAt')::timestamptz >= v_payments_since",
      );
      expect(orders).toContain('GROUP BY o.tenant_id, o.legal_entity_id, o.created_at, o.id, e.event');
      expect(orders).toMatch(/d\.dedupe_key = c\.key\s+AND \(d\.status <> 'RETRY' OR d\.updated_at >= now\(\)/u);
      expect(orders).toContain("payment->>'provider' = 'COMGATE'");
      expect(orders).toContain("payment->>'providerRef'");
      expect(orders).toContain("WHERE NOT v_akros AND doc->'file'");
      const lookups = current.sql.match(ledgerLookup) ?? [];
      // Reminders, orders, inquiries, B2B rejections, withdrawals, invitations and agenda batches.
      expect(lookups).toHaveLength(7);
      expect(current.sql).toContain("'b2b-request:' || (t->'ref'->>'resourceId') AS key");
      expect(current.sql.match(companyLookup) ?? []).toHaveLength(lookups.length);
    }),
  );
});
