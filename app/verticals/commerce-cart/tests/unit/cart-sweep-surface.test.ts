import { readFileSync } from 'node:fs';

import { expect, it } from 'effect-rstest';
import { Effect } from 'effect';

import { sweepInactiveCartsAction } from '../../src/actions/sweep-inactive-carts.action.ts';
import { commerceCartManifest } from '../../vertical.manifest.ts';
import { ENABLED_VARIABLE, TENANTS_VARIABLE } from '../../src/sweep/sweep-scheduler.ts';
import { inactivitySweepWorkload } from '../../src/sweep/system-workloads.ts';

/*
 * Who may run the inactivity sweep (#1978). Humans and agents keep the admin declaration, run-only; the loop in the Cart's
 * worker process is the one registered workload; a workload reaches no other carrier of this Action.
 */

it.effect('lets the declared sweep workload and the admin declaration run the Action, and nothing else', () =>
  Effect.sync(() => {
    const { descriptor } = sweepInactiveCartsAction;
    expect(descriptor.entrypoint.authorization).toEqual({ kind: 'protected' });
    expect(descriptor.accessWorkload).toEqual({
      reason: expect.any(String),
      workloads: ['commerce.cart.inactivity-sweep'],
    });
    expect(descriptor.accessWorkload?.workloads).toEqual([inactivitySweepWorkload.jobKey]);
    // Humans and agents: the admin, sensitive, run-only declaration; the workload path never grants them.
    expect(descriptor.accessDeclaration).toMatchObject({
      key: 'commerce.cart.inactive-carts.sweep',
      kind: 'admin',
      modes: ['run'],
      risk: 'sensitive',
    });
    expect(descriptor.legalEntityScope).toBe('required');
    expect(descriptor.idempotency).toBe('required');
  }),
);

it.effect('declares the sweep workload in the manifest under the Cart namespace, once', () =>
  Effect.sync(() => {
    const keys = (commerceCartManifest.systemWorkloads ?? []).map(({ jobKey }) => jobKey);
    expect(keys).toEqual(['commerce.cart.inactivity-sweep']);
    expect(keys.every((key) => key.startsWith('commerce.cart.'))).toBe(true);
  }),
);

it.effect(
  'is gated by an enable flag and a list of Tenants only, and the deployment document names exactly those',
  () =>
    Effect.sync(() => {
      expect([ENABLED_VARIABLE, TENANTS_VARIABLE]).toEqual([
        'ONTOS_COMMERCE_CART_SWEEP_ENABLED',
        'ONTOS_COMMERCE_CART_SWEEP_TENANTS',
      ]);
      const deployment = readFileSync(new URL('../../../../docs/architecture/DEPLOYMENT.md', import.meta.url), 'utf-8');
      expect(deployment).toContain(ENABLED_VARIABLE);
      expect(deployment).toContain(TENANTS_VARIABLE);
      // The Legal Entities are no longer configuration: the loop reads which ones hold OPEN Carts.
      expect(deployment).not.toContain('ONTOS_COMMERCE_CART_SWEEP_SCOPES');
    }),
);
