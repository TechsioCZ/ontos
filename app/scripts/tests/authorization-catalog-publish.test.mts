import { DatabaseConfig } from '@app/core-runtime';
import { Effect, Layer, Option } from 'effect';
import { expect, it } from 'effect-rstest';

import { catalogReleaseDigest, catalogReleaseId } from '../../packages/core-runtime/src/access/catalog/release.ts';
import { candidateCheckSummary, publicationServices, reviewedOptions } from '../authorization-catalog-publish.mts';

/** A login that records each pool opened from it: a pool reads its connection string once, when it is built. */
const recordedLogin = (name: string, role: string, opened: string[]) =>
  Layer.succeed(DatabaseConfig, {
    get connectionString() {
      opened.push(name);
      return `postgresql://${role}@127.0.0.1:9/ontos`;
    },
    expectedRole: role,
  });

it.effect('opens the release stores and the tenant intent reader each on its own login', () =>
  Effect.gen(function* publicationLogins() {
    const opened: string[] = [];
    yield* Layer.build(
      publicationServices({
        administrative: recordedLogin('administrative', 'postgres', opened),
        runtime: recordedLogin('runtime', 'ontos_runtime', opened),
      }),
    ).pipe(Effect.scoped);
    // Building opens no connection. Had both shared one memoized pool, only the login built first would be read, and
    // the tenant intent read would install its scope over the administrative login, which refuses it.
    expect(opened).toHaveLength(2);
    expect(opened).toEqual(expect.arrayContaining(['administrative', 'runtime']));
  }),
);

it('never presents a held release as a candidate check', () => {
  expect(candidateCheckSummary({ outcome: 'kept_current' }, 'approved')).toBe(
    'Current release held; candidate not evaluated.',
  );
  expect(candidateCheckSummary({ outcome: 'unchanged' }, 'approved')).toBeUndefined();
});

it('prints the stored predecessor and candidate-wide frozen count for the approved revision', () => {
  const predecessorDigest = catalogReleaseDigest([]);
  const predecessorId = catalogReleaseId(predecessorDigest);
  const candidateCheck = { frozenCount: 3, predecessorDigest, predecessorId, successorDigest: predecessorDigest };
  expect(candidateCheckSummary({ candidateCheck, outcome: 'publication_required' }, 'reviewed-7')).toBe(
    `Candidate check: predecessorId=${predecessorId} predecessorDigest=${predecessorDigest} approvedRevision=reviewed-7 frozen=3`,
  );
});

it.effect('accepts reviewed evidence only for a live forward publication', () =>
  Effect.gen(function* reviewedFlags() {
    const evidence = {
      approvedRevision: 'rev',
      missingFromBuild: ['core.media.asset-current.read'],
      predecessorDigest: 'before',
      successorDigest: 'after',
    };
    const flags = {
      applicationLive: true,
      check: false,
      historicalDeclarations: Option.none<string>(),
      keepSuperseded: false,
      republishSuperseded: false,
      reviewedTransition: Option.some(JSON.stringify(evidence)),
    };
    expect(yield* reviewedOptions(flags)).toEqual({ reviewedTransition: evidence });
    expect(yield* reviewedOptions({ ...flags, keepSuperseded: true, reviewedTransition: Option.none() })).toEqual({});
    for (const invalid of [
      { applicationLive: false },
      { check: true },
      { historicalDeclarations: Option.some('file') },
      { keepSuperseded: true },
      { republishSuperseded: true },
      ...[
        '{',
        '{}',
        JSON.stringify({ ...evidence, missingFromBuild: [] }),
        JSON.stringify({ ...evidence, unexpected: true }),
      ].map((json) => ({ reviewedTransition: Option.some(json) })),
    ]) {
      expect((yield* Effect.flip(reviewedOptions({ ...flags, ...invalid }))).reason).toContain('--reviewed-transition');
    }
  }),
);
