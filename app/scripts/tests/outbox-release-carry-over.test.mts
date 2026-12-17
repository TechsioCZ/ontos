/**
 * Which worker keys may carry their tried Outbox work over to the next release, the pins that make a payload schema
 * change without a new topic version fail CI, and what a refusal tells the operator. The SQL predicate itself is
 * proven against PostgreSQL in `scripts/integration/outbox-release-carry-over.test.mts`.
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { releaseCarryOverKeys } from '../../packages/core-runtime/src/modules/application-composition-authority.ts';
import type { ApprovedOutboxSubscription } from '../../packages/core-runtime/src/modules/application-composition-authority.ts';
import {
  OutboxSubscriptionAuthoritySchema,
  StoredOutboxSubscriptionSchema,
} from '../../packages/core-runtime/src/modules/manifest.ts';
import type { OutboxDeliveryTerms } from '../../packages/core-runtime/src/modules/manifest.ts';
import {
  isVersionedOutboxTopic,
  PRE_TERMS_DELIVERY_PROOFS,
} from '../../packages/core-runtime/src/outbox/carry-over.ts';
import {
  CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS,
  corePrincipalLifecycleSubscription,
} from '../../packages/core-runtime/src/outbox/core-system-subscriptions.ts';
import { describeUndrainableOutboxWork } from '../../packages/core-runtime/src/outbox/undrainable-work.ts';
import { extractOutboxWorkerSubscriptions } from '../../packages/core-runtime/src/outbox/definition.ts';
import { outboxDeliveryContractOf } from '../../packages/core-runtime/src/outbox/delivery-contract.ts';
import type { UndrainableOutboxDelivery } from '../../packages/core-runtime/src/outbox/undrainable-work.ts';
import {
  TENANT_WORKER_REGISTRIES,
  tenantWorkerDeliveryContracts,
} from './support/outbox-worker-delivery-contracts.mts';

const appRoot = path.resolve(import.meta.dirname, '../..');
/** The SHA-256 of a file's bytes in this checkout. */
const contentSha256 = (relative: string) =>
  createHash('sha256')
    .update(readFileSync(path.join(appRoot, relative)))
    .digest('hex');
const SYMMY = 'integration.symmy';
const SYMMY_JOB_WORKER = 'integration.symmy.execute-symmy-job';
const SYMMY_TOPIC = 'integration.symmy.job-admitted';
const SYMMY_TERMS: OutboxDeliveryTerms = {
  maxAttempts: 60,
  payloadSchemaSha256: 'da959bc73288ee6133af1422825f810d4b08bbc73424f952cbbb1fdbbb61f7bf',
};
/** Subscriptions exactly as the authority stores and compares them. */
const stored = Schema.decodeUnknownSync(Schema.Array(OutboxSubscriptionAuthoritySchema));
const core: readonly ApprovedOutboxSubscription[] = stored(CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS).map((subscription) => ({
  delivery: null,
  subscription,
}));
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

/** What a next release may change about the Symmy job worker. */
interface SymmyChange {
  readonly delivery?: OutboxDeliveryTerms | 'none';
  readonly entrypointKey?: string;
  readonly topic?: string;
}
const symmy = (change: SymmyChange = {}): readonly ApprovedOutboxSubscription[] =>
  stored([
    {
      ...symmyJobWorker,
      entrypoint: { ...symmyJobWorker.entrypoint, entrypointKey: change.entrypointKey ?? SYMMY_JOB_WORKER },
      topic: change.topic ?? symmyJobWorker.topic,
    },
  ]).map((subscription) => ({
    delivery: change.delivery === 'none' ? null : (change.delivery ?? SYMMY_TERMS),
    subscription,
  }));
const idleKeys = (approved: readonly ApprovedOutboxSubscription[], next: readonly ApprovedOutboxSubscription[]) =>
  releaseCarryOverKeys(approved, next).idleCarriedOverWorkerKeys;

const MESSAGE_ID = '07b86ca7-f53c-4e73-80a1-0c642e6ae18b';
const SCHEDULED = 'scheduled-beyond-budget';
const DEBT_DENIAL = `completion debt of revision ${'c'.repeat(64)}, not of the retiring revision`;
const row = (reason: UndrainableOutboxDelivery['reason']): UndrainableOutboxDelivery => ({
  attemptsCount: 17,
  availableAt: new Date('2026-12-17T18:55:22.000Z'),
  carryOverDenial: DEBT_DENIAL,
  consumerModuleKey: SYMMY,
  deferred: false,
  outboxMessageId: MESSAGE_ID,
  reason,
  status: 'pending',
  tenantId: 'bceaa540-13eb-5508-9ac0-9ed7e40a2ee9',
  workerKey: SYMMY_JOB_WORKER,
});

describe('release carry-over keys', () => {
  it('carries tried work of an identical tenant-module descriptor with identical delivery terms', () => {
    const keys = releaseCarryOverKeys([...core, ...symmy()], [...core, ...symmy()]);
    expect(keys.idleCarriedOverWorkerKeys).toEqual([SYMMY_JOB_WORKER]);
    expect(keys.carriedOverWorkerKeys).not.toContain(SYMMY_JOB_WORKER);
    // Core's own keys carry only untouched work: they publish no delivery terms.
    expect(keys.carriedOverWorkerKeys).toContain(corePrincipalLifecycleSubscription.workerKey);
  });

  it('keeps blocking a changed descriptor, payload schema or attempt budget', () => {
    expect(idleKeys(symmy(), symmy({ topic: `${SYMMY_TOPIC}.v2` }))).toEqual([]);
    expect(idleKeys(symmy(), symmy({ entrypointKey: 'integration.symmy.run-job' }))).toEqual([]);
    expect(idleKeys(symmy(), core)).toEqual([]);
    expect(idleKeys(symmy(), symmy({ delivery: { ...SYMMY_TERMS, payloadSchemaSha256: 'a'.repeat(64) } }))).toEqual([]);
    expect(idleKeys(symmy(), symmy({ delivery: { ...SYMMY_TERMS, maxAttempts: 10 } }))).toEqual([]);
    // A next release that publishes no terms proves nothing.
    expect(idleKeys(symmy(), symmy({ delivery: 'none' }))).toEqual([]);
  });

  it('requires a versioned topic', () => {
    const unversioned = symmy({ topic: SYMMY_TOPIC });
    expect(idleKeys(unversioned, unversioned)).toEqual([]);
    expect(isVersionedOutboxTopic(`${SYMMY_TOPIC}.v1`)).toBe(true);
    expect(isVersionedOutboxTopic(`${SYMMY_TOPIC}.v12`)).toBe(true);
    expect(isVersionedOutboxTopic(SYMMY_TOPIC)).toBe(false);
    expect(isVersionedOutboxTopic('integration.symmy.v1.job-admitted')).toBe(false);
  });

  it('names the one condition that denies each key, never a bare no', () => {
    const denial = (approved: readonly ApprovedOutboxSubscription[], next: readonly ApprovedOutboxSubscription[]) =>
      releaseCarryOverKeys(approved, next).workerKeyDenial(SYMMY_JOB_WORKER);
    expect(denial(symmy(), symmy())).toBeUndefined();
    expect(denial(symmy(), core)).toBe('the next release has no subscription for this worker key');
    expect(denial(symmy(), symmy({ topic: `${SYMMY_TOPIC}.v2` }))).toBe(
      `descriptor differs: topic ${SYMMY_TOPIC}.v1 vs ${SYMMY_TOPIC}.v2`,
    );
    expect(denial(symmy({ topic: SYMMY_TOPIC }), symmy({ topic: SYMMY_TOPIC }))).toBe(
      `topic ${SYMMY_TOPIC} carries no .v<N> version`,
    );
    expect(denial(symmy(), symmy({ delivery: 'none' }))).toBe(
      'the next release publishes no delivery terms for this key',
    );
    const v2 = symmy({ delivery: 'none', topic: `${SYMMY_TOPIC}.v2` });
    expect(denial(v2, symmy({ topic: `${SYMMY_TOPIC}.v2` }))).toBe(
      'the retiring authority approved no delivery terms for this key and no pre-terms proof covers it',
    );
    expect(denial(symmy(), symmy({ delivery: { ...SYMMY_TERMS, payloadSchemaSha256: 'a'.repeat(64) } }))).toBe(
      `payload schema hash differs: ${SYMMY_TERMS.payloadSchemaSha256} vs ${'a'.repeat(64)}`,
    );
    expect(denial(symmy(), symmy({ delivery: { ...SYMMY_TERMS, maxAttempts: 10 } }))).toBe(
      'attempt budget differs: 60 vs 10',
    );
    expect(denial(core, symmy())).toBe('the retiring authority approved no subscription for this worker key');
    // A retiring authority that does not decode is named, not read as an empty list.
    expect(releaseCarryOverKeys([], symmy(), 'Expected string at [3].topic').workerKeyDenial(SYMMY_JOB_WORKER)).toBe(
      'retiring authority subscriptions do not decode: Expected string at [3].topic',
    );
  });

  it('carries completion debt only under a subscription whose worker keys are identical and all carried', () => {
    const debt = { consumerModuleKey: SYMMY, producerModuleKey: SYMMY, topic: `${SYMMY_TOPIC}.v1` };
    expect(releaseCarryOverKeys(symmy(), symmy()).completionCarryingSubscriptions).toEqual([debt]);
    // A worker the next release adds to the same subscription would have to acknowledge the message too.
    const added = stored([
      {
        ...symmyJobWorker,
        entrypoint: { ...symmyJobWorker.entrypoint, entrypointKey: `${SYMMY}.audit-job` },
        workerKey: `${SYMMY}.audit-job`,
      },
    ]).map((subscription) => ({ delivery: SYMMY_TERMS, subscription }));
    expect(releaseCarryOverKeys(symmy(), [...symmy(), ...added]).completionCarryingSubscriptions).toEqual([]);
    expect(
      releaseCarryOverKeys(symmy(), symmy({ delivery: { ...SYMMY_TERMS, maxAttempts: 10 } }))
        .completionCarryingSubscriptions,
    ).toEqual([]);
  });

  it('accepts a pre-terms authority only where a proof names that exact worker and topic', () => {
    // STABLE's authority (written before releases published terms) and a next release with the proven terms.
    expect(idleKeys(symmy({ delivery: 'none' }), symmy())).toEqual([SYMMY_JOB_WORKER]);
    // The proof does not stretch to other terms, another topic, or another worker.
    expect(idleKeys(symmy({ delivery: 'none' }), symmy({ delivery: { ...SYMMY_TERMS, maxAttempts: 59 } }))).toEqual([]);
    const v2 = symmy({ delivery: 'none', topic: `${SYMMY_TOPIC}.v2` });
    expect(idleKeys(v2, v2)).toEqual([]);
  });
});

/** Every tenant worker this checkout ships, with its delivery terms, and Core's own: what its release publishes. */
const shipped = (): readonly ApprovedOutboxSubscription[] => {
  const registrations = Object.values(TENANT_WORKER_REGISTRIES).flat();
  const terms = new Map(
    registrations.map(({ descriptor }) => [descriptor.workerKey, outboxDeliveryContractOf(descriptor)]),
  );
  return [
    ...stored(extractOutboxWorkerSubscriptions(registrations)).map((subscription) => {
      const contract = terms.get(subscription.workerKey);
      return {
        delivery:
          contract === undefined
            ? null
            : { maxAttempts: contract.maxAttempts, payloadSchemaSha256: contract.payloadSchemaSha256 },
        subscription,
      };
    }),
    ...core,
  ];
};

describe('the authority STABLE ran on 17 December 2026', () => {
  // Exactly what release 93a8c77fa3 wrote as `subscriptions_json`: its own contract generator for every vertical of
  // its topology, then its publication's `validateOutboxWorkerSubscriptions([...tenant, ...core])`.
  const retiringJson: unknown = JSON.parse(
    readFileSync(
      path.join(appRoot, 'scripts/integration/fixtures/stable-93a8c77fa3-authority-subscriptions.json'),
      'utf-8',
    ),
  );
  it('decodes with the strict stored schema, every entry', () => {
    const decoded = Schema.decodeUnknownSync(Schema.Array(StoredOutboxSubscriptionSchema), {
      onExcessProperty: 'error',
    })(retiringJson);
    expect(decoded).toHaveLength(71);
  });

  it('lets the Symmy job worker and its completion debt cross to this release', () => {
    const retiring = Schema.decodeUnknownSync(Schema.Array(StoredOutboxSubscriptionSchema), {
      onExcessProperty: 'error',
    })(retiringJson).map(({ delivery, ...subscription }) => ({ delivery: delivery ?? null, subscription }));
    const keys = releaseCarryOverKeys(retiring, shipped());
    expect(keys.workerKeyDenial(SYMMY_JOB_WORKER)).toBeUndefined();
    expect(keys.idleCarriedOverWorkerKeys).toContain(SYMMY_JOB_WORKER);
    expect(keys.completionCarryingSubscriptions).toContainEqual({
      consumerModuleKey: SYMMY,
      producerModuleKey: SYMMY,
      topic: `${SYMMY_TOPIC}.v1`,
    });
  });
});

describe('payload schema pins', () => {
  it('reads every owner worker registry', () => {
    const owners = readdirSync(path.join(appRoot, 'verticals')).filter((owner) =>
      existsSync(path.join(appRoot, 'verticals', owner, 'src', 'workers', 'index.ts')),
    );
    expect(Object.keys(TENANT_WORKER_REGISTRIES).toSorted()).toEqual(owners.toSorted());
  });

  it('pins every tenant worker payload schema to its topic version', () => {
    const pins: unknown = JSON.parse(
      readFileSync(path.join(appRoot, 'scripts/tests/outbox-worker-payload-schema-pins.json'), 'utf-8'),
    );
    const actual = Object.fromEntries(
      tenantWorkerDeliveryContracts().map(({ payloadSchemaSha256, topic, workerKey }) => [
        workerKey,
        { payloadSchemaSha256, topic },
      ]),
    );
    // A changed payload schema under an unchanged topic fails here: give the changed shape a new topic version
    // (`.v<N+1>`) and pin it, so tried work of the old version never reaches a handler that reads it differently.
    expect(actual).toEqual(pins);
  });

  it('keeps each pre-terms proof true of the code being released', () => {
    const contracts = tenantWorkerDeliveryContracts();
    for (const proof of PRE_TERMS_DELIVERY_PROOFS) {
      expect(contracts.find(({ workerKey }) => workerKey === proof.workerKey)).toEqual(proof);
    }
    // The Symmy proof rests on these sources being byte-identical to 93a8c77fa33570b0ce40f5070d4e4acbefecf2ef.
    expect(contentSha256('verticals/symmy-integration/shared/outbox/integration-symmy-job-admitted-v1.ts')).toBe(
      'ebbb6377e34794fa46c415eb058dcb87fe6647b1e61284e3f86e19fd92ba8d70',
    );
    expect(contentSha256('verticals/symmy-integration/shared/domain/symmy-job-identities.ts')).toBe(
      'df965244b5517045231c0e1a8bb38e3f52267c3f6204c7e6d6736008622179ef',
    );
  });
});

describe('a refusal names the supported action', () => {
  it('says why a backing-off row did not carry over and how to move it', () => {
    const described = describeUndrainableOutboxWork([row(SCHEDULED)]);
    expect(described).toContain(`--message-id ${MESSAGE_ID}`);
    expect(described).toContain(`not carried over: ${DEBT_DENIAL})`);
    expect(described).toContain('node scripts/outbox-retry-pending-delivery.mts');
  });

  it('names each reason once with its own action', () => {
    const described = describeUndrainableOutboxWork([row(SCHEDULED), row(SCHEDULED), row('no-eligible-consumer')]);
    expect(described.split('What to do:')[1]?.match(/scheduled-beyond-budget:/gu)).toHaveLength(1);
    expect(described).toContain('activate the consumer module in that tenant');
    expect(describeUndrainableOutboxWork([])).toBe('');
  });
});
