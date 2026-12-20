import { Cause, Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { ApplicationCompositionAuthorityError } from '../../packages/core-runtime/src/modules/application-composition-authority.ts';
import { OutboxDeliveryResolutionError } from '../../packages/core-runtime/src/outbox/dead-delivery-resolution.ts';
import {
  OutboxDeadDeliveryCommandError,
  decodeOutboxDeadDeliveryListArguments,
  decodeOutboxDeadDeliveryResolutionArguments,
  deadDeliveryListLine,
  listFailure,
  resolutionFailure,
  resolutionOutcomeLine,
} from '../outbox-dead-delivery.mts';
import type { OutboxDeadDeliveryResolutionFlags } from '../outbox-dead-delivery.mts';

const valid: OutboxDeadDeliveryResolutionFlags = {
  messageId: '6f1c2a40-0d4b-4c6e-9a51-3b2f0e7d8c91',
  operator: 'ops@example.test',
  reason: 'Order reconciled with the buyer by phone; approval was revised after commit.',
  tenantId: '0b8e7f52-41f6-4f1d-8c2e-6a5d9b3c7e10',
  workerKey: 'commerce.order.finalize-order-work',
};

const rejects = (flags: OutboxDeadDeliveryResolutionFlags) =>
  decodeOutboxDeadDeliveryResolutionArguments(flags).pipe(
    Effect.flip,
    Effect.map((error) => Schema.is(OutboxDeadDeliveryCommandError)(error)),
  );

describe('outbox dead-delivery operator arguments', () => {
  it.effect('accepts one exact delivery with a recorded operator and reason, trimming both', () =>
    Effect.gen(function* acceptsExactDelivery() {
      const decoded = yield* decodeOutboxDeadDeliveryResolutionArguments({
        ...valid,
        operator: `  ${valid.operator} `,
        reason: ` ${valid.reason}  `,
      });
      expect(decoded).toEqual(valid);
    }),
  );

  it.effect('rejects identifiers that do not name one exact delivery', () =>
    Effect.gen(function* rejectsIdentifiers() {
      for (const invalid of [
        { ...valid, tenantId: 'tenant-1' },
        { ...valid, messageId: valid.messageId.toUpperCase() },
        { ...valid, messageId: `${valid.messageId} ` },
        { ...valid, workerKey: 'commerce' },
        { ...valid, workerKey: 'commerce.order.' },
        { ...valid, workerKey: 'Commerce.order.finalize' },
        { ...valid, workerKey: 'commerce.order.finalize_order' },
      ]) {
        expect(yield* rejects(invalid)).toBe(true);
      }
    }),
  );

  it.effect('requires a single-line operator and reason within the recorded bounds', () =>
    Effect.gen(function* rejectsEvidence() {
      for (const invalid of [
        { ...valid, operator: '   ' },
        { ...valid, reason: '' },
        { ...valid, reason: 'line one\nline two' },
        { ...valid, operator: 'o'.repeat(201) },
        { ...valid, reason: 'r'.repeat(2001) },
      ]) {
        expect(yield* rejects(invalid)).toBe(true);
      }
      expect(
        (yield* decodeOutboxDeadDeliveryResolutionArguments({ ...valid, reason: 'r'.repeat(2000) })).reason,
      ).toHaveLength(2000);
    }),
  );

  it.effect('bounds the list filter', () =>
    Effect.gen(function* boundsList() {
      expect(yield* decodeOutboxDeadDeliveryListArguments({ limit: 100 })).toEqual({ limit: 100 });
      expect(
        yield* decodeOutboxDeadDeliveryListArguments({
          limit: 1,
          tenantId: valid.tenantId,
          trackedRevision: 'a'.repeat(64),
        }),
      ).toEqual({ limit: 1, tenantId: valid.tenantId, trackedRevision: 'a'.repeat(64) });
      for (const invalid of [
        { limit: 0 },
        { limit: 501 },
        { limit: 1.5 },
        { limit: 10, tenantId: 'tenant' },
        { limit: 10, trackedRevision: 'A'.repeat(64) },
      ]) {
        const failure = yield* decodeOutboxDeadDeliveryListArguments(invalid).pipe(Effect.flip);
        expect(Schema.is(OutboxDeadDeliveryCommandError)(failure)).toBe(true);
      }
    }),
  );
});

/** What an outsider must never read in the public log the DEV workflow mode prints these lines into. */
const ROLE = 'ontos_admin_operator';
const HOST = 'db18.internal';
const CONNECTION = `postgresql://${ROLE}:secret@${HOST}:5432/ontos`;

describe('outbox dead-delivery public output', () => {
  it('names the action, the delivery, the Tenant, the message and the worker key, and nothing else', () => {
    const line = resolutionOutcomeLine({
      action: 'release',
      outboxDeliveryId: '9d0e3c1a-6b2f-4a8e-9c7d-1e2f3a4b5c6d',
      outboxMessageId: valid.messageId,
      tenantId: valid.tenantId,
      workerKey: valid.workerKey,
    });
    expect(line).toBe(
      `Released delivery 9d0e3c1a-6b2f-4a8e-9c7d-1e2f3a4b5c6d: --tenant-id ${valid.tenantId} --message-id ${valid.messageId} --worker-key ${valid.workerKey}`,
    );
    expect(
      resolutionOutcomeLine({
        action: 'redrive',
        outboxDeliveryId: 'delivery',
        outboxMessageId: valid.messageId,
        tenantId: valid.tenantId,
        workerKey: valid.workerKey,
      }),
    ).toMatch(/^Redrove delivery delivery: /u);
  });

  it('summarizes a failure by its code and code-authored reason, never by its cause', () => {
    const databaseCause = new Error(`password authentication failed for user "${ROLE}" at ${HOST} (${CONNECTION})`);
    const resolution = resolutionFailure(
      'redrive',
      Cause.fail(
        new OutboxDeliveryResolutionError({
          cause: databaseCause,
          code: 'outbox_delivery_resolution_unavailable',
          reason: 'The Outbox delivery could not be locked',
        }),
      ),
    );
    expect(resolution.reason).toBe(
      'The redrive did not take effect (outbox_delivery_resolution_unavailable: The Outbox delivery could not be locked)',
    );
    const database = resolutionFailure(
      'release',
      Cause.fail(
        new ApplicationCompositionAuthorityError({
          cause: databaseCause,
          code: 'application_composition_authority_unavailable',
          reason: 'The administrative Core database is unavailable',
        }),
      ),
    );
    expect(database.reason).toBe(
      'The release did not take effect (application_composition_authority_unavailable: The administrative Core database is unavailable)',
    );
    // Any other failure is named by its class alone, and a defect by what it is.
    const query = resolutionFailure('release', Cause.fail({ _tag: 'DatabaseQueryError' }));
    expect(query.reason).toBe('The release did not take effect (DatabaseQueryError)');
    const defect = resolutionFailure('release', Cause.die(databaseCause));
    expect(defect.reason).toBe('The release did not take effect (a defect or an interruption)');
    const list = listFailure(Cause.fail({ _tag: 'DatabaseQueryError' }));
    expect(list.reason).toBe('The list did not complete (DatabaseQueryError)');
    for (const problem of [resolution, database, query, defect, list]) {
      const printed = JSON.stringify(problem);
      expect(printed).not.toContain(ROLE);
      expect(printed).not.toContain(HOST);
      expect(printed).not.toContain('postgresql://');
      // The runtime prints a failure as its class and message: the message is the reason, not an empty string.
      expect(problem.message).toBe(problem.reason);
    }
  });

  it('lists one dead delivery on one line with its delivery id, an error that spans lines on it too', () => {
    const line = deadDeliveryListLine({
      attemptsCount: 5,
      completionOriginalRevision: null,
      consumerModuleKey: 'commerce.order',
      lastError: `relation missing\n--tenant-id ${valid.tenantId} (attempts 1)`,
      outboxDeliveryId: '9d0e3c1a-6b2f-4a8e-9c7d-1e2f3a4b5c6d',
      outboxMessageId: valid.messageId,
      tenantId: valid.tenantId,
      updatedAt: new Date('2026-12-20T05:00:00.000Z'),
      workerKey: valid.workerKey,
    });
    expect(line).toBe(
      `--tenant-id ${valid.tenantId} --message-id ${valid.messageId} --worker-key ${valid.workerKey} (attempts 5) ` +
        'delivery=9d0e3c1a-6b2f-4a8e-9c7d-1e2f3a4b5c6d consumer=commerce.order trackedRevision=none ' +
        `deadSince=2026-12-20T05:00:00.000Z lastError=relation missing --tenant-id ${valid.tenantId} (attempts 1)`,
    );
  });
});
