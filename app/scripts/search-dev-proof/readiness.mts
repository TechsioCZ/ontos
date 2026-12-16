import { Effect, Option } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';
import { ShellCompositionSchema } from '../../apps/shell-super-app/shared/browser-api.ts';
import {
  commerceStorefrontApiApiContract as edge,
  commerceStorefrontApiReadinessSchema,
} from '../../verticals/commerce-storefront-api/shared/api.ts';
import { decodeAnswer, exchange, httpStatusField, shellGet } from './http.mts';
import { check, record } from './report.mts';
import type { ProofAccountKey } from './config.mts';
import type { StaffBrowser } from './staff.mts';

export const devOrigin = 'https://ontos.web-revolution.cz';
export const devEdge = `${devOrigin}${edge.apiPrefix}`;

export const validSha = (sha: string) => /^[a-f0-9]{40}$/u.test(sha);

interface Observation {
  readonly release: { readonly buildMarker: string; readonly edgeSha: string } | null;
  readonly status: number | null;
}

// A reused edge unit identifies only itself, not the installed deployment commit.
export const observeRelease = Effect.gen(function* observe() {
  const http = yield* HttpClient.HttpClient;
  const answer = yield* exchange(http, HttpClientRequest.get(`${devOrigin}${edge.readinessPath}`));
  const decoded = decodeAnswer(commerceStorefrontApiReadinessSchema, answer);
  if (answer.status !== 200 || Option.isNone(decoded)) {
    return { release: null, status: answer.status };
  }
  const { appId, buildMarker, sourceRevision, surface } = decoded.value.marker;
  const release =
    appId === edge.ownerId && surface === 'api' && validSha(sourceRevision) && buildMarker.trim().length > 0
      ? { buildMarker, edgeSha: sourceRevision }
      : null;
  return { release, status: answer.status };
}).pipe(
  Effect.timeoutOrElse({ duration: '10 seconds', orElse: () => Effect.succeed({ release: null, status: null }) }),
);

const canonical = (revision: string) => /^[a-f0-9]{64}$/u.test(revision);
export const shellPin = (owner: string | undefined, revisions: readonly (string | undefined)[]) => {
  if (owner === undefined || !canonical(owner)) {
    return { releaseStatus: 'refused' } as const;
  }
  if (revisions.length === 0 || revisions.some((revision) => revision === undefined || !canonical(revision))) {
    return { releaseStatus: 'inconclusive' } as const;
  }
  if (revisions.some((revision) => revision !== owner)) {
    return { releaseStatus: 'changed' } as const;
  }
  return { compositionRevision: owner, releaseStatus: 'stable' } as const;
};

const verdict = { changed: 'FAIL', inconclusive: 'BLOCKED', refused: 'BLOCKED', stable: 'PASS' } as const;
export const withShellPin = <A, E, R>(
  sessions: Readonly<Partial<Record<ProofAccountKey, StaffBrowser>>>,
  proof: (revision: string) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* shellProof() {
    const { owner } = sessions;
    const revisions = Object.values(sessions).flatMap((session) => Option.toArray(session.compositionRevision));
    const pin = shellPin(owner && Option.getOrUndefined(owner.compositionRevision), revisions);
    yield* record(
      check('release', 'signed-in Shell compositions', verdict[pin.releaseStatus], {
        expected: 'one canonical owner revision shared by all available sessions',
        fields: {
          available: revisions.length,
          ...pin,
        },
      }),
    );
    if (!owner || pin.releaseStatus !== 'stable') {
      return pin;
    }
    yield* proof(pin.compositionRevision);
    const answer = yield* shellGet(owner.browser, '/shell/composition');
    const decoded = decodeAnswer(ShellCompositionSchema, answer);
    const observed =
      answer.status === 200 && Option.isSome(decoded) && decoded.value.state === 'available'
        ? decoded.value.compositionRevision
        : undefined;
    const result = shellPin(pin.compositionRevision, [observed]);
    yield* record(
      check('release', 'owner Shell after timings', verdict[result.releaseStatus], {
        ...httpStatusField(answer.status),
        expected: 'same available owner composition revision',
        fields: {
          observedRevision: observed !== undefined && canonical(observed) ? observed : null,
          releaseStatus: result.releaseStatus,
        },
      }),
    );
    return { compositionRevision: pin.compositionRevision, releaseStatus: result.releaseStatus };
  });

export const withPinnedRelease = <R, E, Env>(
  read: Effect.Effect<Observation, never, R>,
  proof: (
    buildMarker: string,
  ) => Effect.Effect<{ readonly compositionRevision?: string; readonly releaseStatus: keyof typeof verdict }, E, Env>,
) =>
  Effect.gen(function* pinned() {
    const before = yield* read;
    const pin = before.release;
    yield* record(
      check('release', 'edge before proof', pin ? 'PASS' : 'BLOCKED', {
        ...httpStatusField(before.status),
        expected: 'healthy DEV edge unit with SHA and build marker',
        fields: pin ?? {},
      }),
    );
    if (!pin) {
      return { releaseStatus: 'refused' } as const;
    }
    const shell = yield* proof(pin.buildMarker);
    const after = yield* read;
    const current = after.release;
    let edgeStatus: 'stable' | 'changed' | 'inconclusive' = 'stable';
    if (!current) {
      edgeStatus = 'inconclusive';
    } else if (current.edgeSha !== pin.edgeSha || current.buildMarker !== pin.buildMarker) {
      edgeStatus = 'changed';
    }
    yield* record(
      check('release', 'edge after proof', verdict[edgeStatus], {
        ...httpStatusField(after.status),
        expected: 'same healthy DEV edge unit SHA and build marker',
        fields: current ?? {},
      }),
    );
    const releaseStatus = edgeStatus === 'stable' ? shell.releaseStatus : edgeStatus;
    return { ...shell, edgeBuildMarker: pin.buildMarker, edgeSha: pin.edgeSha, releaseStatus };
  });
