import { NodeServices } from '@effect/platform-node';
import { Layer, Effect, Option, Result } from 'effect';
import { Command } from 'effect/cli';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { HttpApiClient } from 'effect/http-api';
import { expect, it } from 'effect-rstest';

import { ShellAuthenticationApi } from '../../apps/shell-super-app/shared/browser-api.ts';
import { fingerprintConfigurationSection } from '../../verticals/commerce-search/src/configuration/lifecycle/fingerprint.ts';
import { discoveryDefaultsV1 } from '../../verticals/commerce-search/src/configuration/policy/defaults.ts';
import { resolveEffectivePolicy } from '../../verticals/commerce-search/src/configuration/policy/effective.ts';
import {
  ConfigurationRefused,
  configureDemoGroups,
  storefrontConfigurationCommand,
} from './storefront-configuration.mts';

const shellOrigin = 'https://demo.example.test';
const compositionRevision = 'a'.repeat(64);
const tenantId = '00000000-0000-4000-8000-000000000001';
const principalId = '00000000-0000-4000-8000-000000000002';
const activeId = '00000000-0000-4000-8000-000000000003';
const revisionId = '00000000-0000-4000-8000-000000000004';
const validationId = '00000000-0000-4000-8000-000000000005';
const target = { kind: 'STOREFRONT', storefrontAppId: 'ontos-demo-search' } as const;
const saved = { draftVersion: 8, revisionId };
const ready = { observedGeneration: 4, outcome: 'READY', problems: [], revisionId, validationId, warnings: [] };
const activated = { activationId: '00000000-0000-4000-8000-000000000006', generation: 5, revisionId };
const apply = { apply: true, resumeRevision: Option.none<string>() };
const resume = { apply: true, resumeRevision: Option.some(revisionId) };
const deployed = {
  autocompleteLimits: { categories: 0, content: 0 },
  fullSearch: { categories: false, content: false },
  priceAvailabilityPolicy: 'PRODUCT_LEVEL',
} as const;
const reactivated = {
  ...deployed,
  autocompleteLimits: { categories: 2, content: 2 },
  fullSearch: { categories: true, content: true },
} as const;
const disabled = {
  ...deployed,
  autocompleteLimits: { categories: 0, content: 0, products: 9 },
  defaultSort: 'TITLE_DESC',
  facetSelections: [{ enabled: false, key: { kind: 'BRAND' } }],
  fields: [{ key: { kind: 'BRAND_NAME' }, typo: false }],
} as const;
const enabled = {
  ...disabled,
  autocompleteLimits: { categories: 2, content: 2, products: 9 },
  fullSearch: { categories: true, content: true },
} as const;

// Model the owner's sparse revision separately from the effective current view the client receives.
const fixture = (variant: 'custom' | 'deployed' | 'hidden-locale' = 'custom') =>
  Effect.gen(function* configuration() {
    const empty = yield* fingerprintConfigurationSection({ layers: [], schemaVersion: 1 });
    const snapshot = (options: typeof deployed | typeof reactivated, id: string, revisionNumber: number) =>
      Effect.gen(function* snapshotOf() {
        const section = {
          layers: [
            { ...target, options },
            ...(variant === 'hidden-locale'
              ? [{ ...target, kind: 'STOREFRONT_LOCALE', languageTag: 'de', options: { typoEnabled: false } } as const]
              : []),
          ],
          schemaVersion: 1,
        } as const;
        const {
          businessDefaultsVersion,
          options: effective,
          provenance,
          scope,
        } = yield* resolveEffectivePolicy({
          businessDefaults: discoveryDefaultsV1,
          revisionId: id,
          scope: { languageTag: 'cs', storefrontAppId: target.storefrontAppId, tenantId },
          section,
        });
        const fingerprint = yield* fingerprintConfigurationSection({
          businessDefaultsVersion,
          lexiconFingerprint: empty,
          merchandisingFingerprint: empty,
          optionsFingerprint: yield* fingerprintConfigurationSection(section),
        });
        const revision = {
          actionInvocationId: '00000000-0000-4000-8000-000000000007',
          businessDefaultsVersion,
          editedSection: 'OPTIONS',
          editedTarget: target,
          fingerprint,
          principalId,
          recordedAt: '2026-12-01T00:00:00.000Z',
          revisionId: id,
          revisionNumber,
        };
        return {
          item: {
            kind: 'REVISION',
            revision: id === revisionId ? { ...revision, basedOnRevisionId: activeId } : revision,
          },
          view: {
            businessDefaultsVersion,
            draftVersion: revisionNumber,
            options: effective,
            provenance: Object.fromEntries(provenance),
            revisionId: id,
            scope,
          },
        };
      });
    const base = yield* snapshot(variant === 'deployed' ? deployed : disabled, activeId, 7);
    const draft = yield* snapshot(variant === 'deployed' ? reactivated : enabled, revisionId, 8);
    const before = { ...base.view, activationId: '00000000-0000-4000-8000-000000000008', generation: 4 };
    return {
      after: { ...draft.view, ...activated },
      before,
      history: { items: [base.item] },
      pending: { ...before, draftVersion: 8 },
      updated: { items: [draft.item, base.item] },
    };
  });

// Exercise the real generated clients and codecs with an in-process transport, never a DEV session.
const run = (flags: Parameters<typeof configureDemoGroups>[1], ...replies: object[]) => {
  const actions: object[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path === '/shell-super-app-api/auth/gateway-context') {
      return Response.json({
        apiBaseUrl: '/commerce-search-api',
        compositionRevision,
        expiresAt: 12_345,
        token: 'offline',
      });
    }
    if (path.includes('/actions/')) {
      const payload: unknown = await request.json();
      actions.push({ path: path.split('/').at(-1), payload });
    }
    return Response.json(replies.shift());
  };
  return Effect.gen(function* execute() {
    const client = yield* HttpApiClient.make(ShellAuthenticationApi, { baseUrl: `${shellOrigin}/shell-super-app-api` });
    const result = yield* Effect.result(
      configureDemoGroups(
        {
          client,
          compositionRevision,
          email: 'owner@example.test',
          principalId,
          shellOrigin,
          tenantId,
        },
        flags,
      ),
    ).pipe(Effect.provideContext(yield* Layer.build(SecureRandom.layerWebCrypto)));
    expect(replies).toHaveLength(0);
    if (Result.isFailure(result)) {
      expect(result.failure).toBeInstanceOf(ConfigurationRefused);
    }
    return { actions, result };
  }).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
};

it.layer(NodeServices.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    'no arguments and --inspect select read-only mode; combining --inspect and --apply never runs the handler',
    () =>
      Effect.gen(function* parseFlags() {
        const writes: boolean[] = [];
        const command = Command.withHandler(storefrontConfigurationCommand, (flags) =>
          Effect.sync(() => {
            writes.push(flags.apply);
          }),
        );
        const parse = Command.runWith(command, { version: '1.0.0' });
        yield* parse([]);
        yield* parse(['--inspect']);
        yield* parse(['--apply']);
        expect(yield* Effect.flip(parse(['--inspect', '--apply']))).toBeInstanceOf(ConfigurationRefused);
        expect(writes).toEqual([false, false, true]);
      }),
  );
});

it.layer(FetchHttpClient.layer, { excludeTestServices: true })((suite) => {
  suite.effect(
    're-activates the provisioned Demo patch without pinning inherited defaults or accepting a different saved patch',
    () =>
      Effect.gen(function* provisioned() {
        const { after, before, history, updated } = yield* fixture('deployed');
        const { actions, result } = yield* run(
          apply,
          before,
          { items: [], next: 'older' },
          history,
          saved,
          updated,
          ready,
          activated,
          after,
        );
        expect(Result.getOrThrow(result).revisionId).toBe(revisionId);
        expect(actions[0]).toEqual({
          path: 'save-storefront-search-configuration-draft',
          payload: { expectedDraftVersion: 7, options: [{ ...target, options: reactivated }], target },
        });
        const different = yield* fixture('custom');
        const refused = yield* run(apply, before, history, saved, different.updated);
        expect(Result.isFailure(refused.result)).toBe(true);
        expect(refused.actions).toEqual([actions[0]]);
      }),
  );

  suite.effect(
    'only changes the four group leaves, validates and activates the exact saved revision, and verifies readback',
    () =>
      Effect.gen(function* activate() {
        const { after, before, history, updated } = yield* fixture();
        const { actions, result } = yield* run(apply, before, history, saved, updated, ready, activated, after);
        expect(Result.getOrThrow(result)).toEqual({ generation: 5, revisionId, state: 'activated and verified' });
        expect(actions).toEqual([
          {
            path: 'save-storefront-search-configuration-draft',
            payload: { expectedDraftVersion: 7, options: [{ ...target, options: enabled }], target },
          },
          { path: 'validate-storefront-search-configuration', payload: { expectedGeneration: 4, revisionId, target } },
          {
            path: 'activate-storefront-search-configuration',
            payload: {
              expectedGeneration: 4,
              operation: { kind: 'ACTIVATE', revisionId, validationId },
              storefrontAppId: target.storefrontAppId,
            },
          },
        ]);
        const changed = { ...after, options: { ...after.options, defaultSort: 'TITLE_ASC' } };
        const mismatch = yield* run(apply, before, history, saved, updated, ready, activated, changed);
        expect(Result.isFailure(mismatch.result)).toBe(true);
      }),
  );

  suite.effect(
    'inspection and already-enabled retries are read-only; refuses newer drafts and unseen locale layers before save',
    () =>
      Effect.gen(function* preflight() {
        const { after, before, history, pending, updated } = yield* fixture();
        const hidden = yield* fixture('hidden-locale');
        const plan = yield* run({ ...apply, apply: false }, before, history);
        const done = yield* run(apply, after, updated);
        expect(Result.getOrThrow(plan.result).state).toBe('would enable categories and content');
        expect(Result.getOrThrow(done.result).state).toBe('already enabled');
        expect([...plan.actions, ...done.actions]).toEqual([]);
        for (const refused of [
          yield* run(apply, pending, updated),
          yield* run(apply, hidden.before, hidden.history),
          yield* run({ ...resume, resumeRevision: Option.some(activeId) }, pending, updated, updated),
        ]) {
          expect(Result.isFailure(refused.result)).toBe(true);
          expect(refused.actions).toEqual([]);
        }
      }),
  );

  suite.effect(
    'resumes only the exact pending edit without resaving; blocked, foreign or stale validation never activates',
    () =>
      Effect.gen(function* revalidate() {
        const { after, pending, updated } = yield* fixture();
        for (const verdict of [
          { ...ready, outcome: 'BLOCKED', problems: ['PROFILE_GENERATION_REQUIRED'] },
          { ...ready, revisionId: activeId },
          { ...ready, observedGeneration: 5 },
        ]) {
          const { actions, result } = yield* run(resume, pending, updated, updated, verdict);
          expect(Result.isFailure(result)).toBe(true);
          expect(actions).toEqual([
            {
              path: 'validate-storefront-search-configuration',
              payload: { expectedGeneration: 4, revisionId, target },
            },
          ]);
        }
        const success = yield* run(resume, pending, updated, updated, ready, activated, after);
        expect(Result.getOrThrow(success.result).revisionId).toBe(revisionId);
        expect(success.actions).toHaveLength(2);
      }),
  );
});
