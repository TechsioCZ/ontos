/**
 * Which worker keys may carry their idle Outbox work over to the next release, and what a refusal tells the operator.
 * The SQL predicate itself is proven against PostgreSQL in `scripts/integration/outbox-release-carry-over.test.mts`.
 */
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { releaseCarryOverKeys } from '../../packages/core-runtime/src/modules/application-composition-authority.ts';
import { OutboxSubscriptionAuthoritySchema } from '../../packages/core-runtime/src/modules/manifest.ts';
import { isVersionedOutboxTopic } from '../../packages/core-runtime/src/outbox/carry-over.ts';
import {
  CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
  corePrincipalLifecycleSubscription,
} from '../../packages/core-runtime/src/outbox/core-system-subscriptions.ts';
import { describeUndrainableOutboxWork } from '../../packages/core-runtime/src/outbox/undrainable-work.ts';
import type { UndrainableOutboxDelivery } from '../../packages/core-runtime/src/outbox/undrainable-work.ts';

const SYMMY = 'integration.symmy';
const SYMMY_JOB_WORKER = 'integration.symmy.execute-symmy-job';
const SYMMY_TOPIC = 'integration.symmy.job-admitted';
/** Subscriptions exactly as the authority stores and compares them. */
const stored = Schema.decodeUnknownSync(Schema.Array(OutboxSubscriptionAuthoritySchema));
const core = stored(CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS);
const symmyJobWorker = {
  consumerModuleKey: SYMMY,
  entrypoint: {
    access: 'background',
    authorization: { kind: 'owner_local_background' },
    entrypointKey: SYMMY_JOB_WORKER,
    moduleKey: SYMMY,
    role: 'worker',
    scope: 'tenant',
  },
  producerModuleKey: SYMMY,
  topic: `${SYMMY_TOPIC}.v1`,
  workerKey: SYMMY_JOB_WORKER,
} as const;
/** What a next release may change about the Symmy job worker's descriptor. */
interface SymmyDescriptorChange {
  readonly entrypointKey?: string;
  readonly topic?: string;
}
const symmy = (change: SymmyDescriptorChange = {}) =>
  stored([
    {
      ...symmyJobWorker,
      entrypoint: { ...symmyJobWorker.entrypoint, entrypointKey: change.entrypointKey ?? SYMMY_JOB_WORKER },
      topic: change.topic ?? symmyJobWorker.topic,
    },
  ]);

const MESSAGE_ID = '07b86ca7-f53c-4e73-80a1-0c642e6ae18b';
const SCHEDULED = 'scheduled-beyond-budget';
const row = (reason: UndrainableOutboxDelivery['reason']): UndrainableOutboxDelivery => ({
  attemptsCount: 17,
  availableAt: new Date('2026-12-17T18:55:22.000Z'),
  consumerModuleKey: SYMMY,
  deferred: false,
  outboxMessageId: MESSAGE_ID,
  reason,
  status: 'pending',
  tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
  workerKey: SYMMY_JOB_WORKER,
});

describe('release carry-over keys', () => {
  it('carries idle work of an identical tenant-module descriptor, and untouched work of Core only', () => {
    const keys = releaseCarryOverKeys([...core, ...symmy()], [...core, ...symmy()]);
    expect(keys.idleCarriedOverWorkerKeys).toContain(SYMMY_JOB_WORKER);
    expect(keys.carriedOverWorkerKeys).not.toContain(SYMMY_JOB_WORKER);
    expect(keys.carriedOverWorkerKeys).toContain(corePrincipalLifecycleSubscription.workerKey);
    expect(keys.idleCarriedOverWorkerKeys).toContain(corePrincipalLifecycleSubscription.workerKey);
  });

  it('keeps blocking a key whose descriptor changed or that the next release no longer ships', () => {
    expect(releaseCarryOverKeys(symmy(), symmy({ topic: `${SYMMY_TOPIC}.v2` })).idleCarriedOverWorkerKeys).toEqual([]);
    const renamedEntrypoint = symmy({ entrypointKey: 'integration.symmy.run-job' });
    expect(releaseCarryOverKeys(symmy(), renamedEntrypoint).idleCarriedOverWorkerKeys).toEqual([]);
    expect(releaseCarryOverKeys(symmy(), core).idleCarriedOverWorkerKeys).toEqual([]);
  });

  it('requires a versioned topic, because the descriptor does not prove the payload schema', () => {
    const unversioned = symmy({ topic: SYMMY_TOPIC });
    expect(releaseCarryOverKeys(unversioned, unversioned).idleCarriedOverWorkerKeys).toEqual([]);
    expect(isVersionedOutboxTopic(`${SYMMY_TOPIC}.v1`)).toBe(true);
    expect(isVersionedOutboxTopic(`${SYMMY_TOPIC}.v12`)).toBe(true);
    expect(isVersionedOutboxTopic(SYMMY_TOPIC)).toBe(false);
    expect(isVersionedOutboxTopic('integration.symmy.v1.job-admitted')).toBe(false);
  });
});

describe('a refusal names the supported action', () => {
  it('says why a backing-off row did not carry over and how to move it', () => {
    const described = describeUndrainableOutboxWork([row(SCHEDULED)]);
    expect(described).toContain(`--message-id ${MESSAGE_ID}`);
    expect(described).toContain('its worker descriptor differs between the two releases');
    expect(described).toContain('node scripts/outbox-retry-pending-delivery.mts');
  });

  it('names each reason once with its own action', () => {
    const described = describeUndrainableOutboxWork([row(SCHEDULED), row(SCHEDULED), row('no-eligible-consumer')]);
    expect(described.split('What to do:')[1]?.match(/scheduled-beyond-budget:/gu)).toHaveLength(1);
    expect(described).toContain('activate the consumer module in that tenant');
    expect(describeUndrainableOutboxWork([])).toBe('');
  });
});
