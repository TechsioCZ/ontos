import { Effect, Match, Schema } from 'effect';

import type { Repository } from './repository.ts';
import { UpstreamKeySchema } from './scenario.ts';
import type { UpstreamKey } from './scenario.ts';

/*
 * The operations of other owners that D25 cannot do without and that are not published today. A scenario that needs one
 * is BLOCKED_UPSTREAM naming the operation and its owner issue, never FAIL and never a substitute. Where the OpenAPI
 * document the deployment serves can prove the absence it is read in this run, from the deployed Storefront API and
 * compared with the versioned file; otherwise the plan's own statement is the evidence, carries the date it was last
 * confirmed against the owner issue, and the report says so. A document that cannot be read is a defect of the run, never
 * a block: reading nothing proves no absence.
 */

export interface UpstreamBlock {
  readonly detect:
    | { readonly confirmedOn: string; readonly kind: 'declared'; readonly statement: string }
    | { readonly kind: 'openapi-absent'; readonly parameter?: string | undefined; readonly pathPattern: RegExp };
  readonly operation: string;
  readonly ownerIssues: readonly [number, ...number[]];
}

const planStatement = 'context.md lists this capability as blocked on its owner';
/** The day the owner issues of the declared blocks were last read and found open. */
const CONFIRMED_ON = '2026-12-11';

const absentFromOpenApi = (pathPattern: RegExp, parameter?: string): UpstreamBlock['detect'] => ({
  kind: 'openapi-absent',
  parameter,
  pathPattern,
});

export const upstreamBlocks = {
  'availability-evidence': {
    detect: {
      confirmedOn: CONFIRMED_ON,
      kind: 'declared',
      statement: `The Availability read is a controlled owner answer, not a stock promise; ${planStatement} (#874).`,
    },
    operation: 'Availability evidence a storefront may show as a stock claim',
    ownerIssues: [874],
  },
  'b2b-browse': {
    detect: {
      confirmedOn: CONFIRMED_ON,
      kind: 'declared',
      statement:
        'B2B and signed-in Product browse and price are not published by D24 (an undecided owner question tracked in #1562 section J3).',
    },
    operation: 'B2B or signed-in Product browse and price read',
    ownerIssues: [1562],
  },
  'category-public-read': {
    detect: absentFromOpenApi(/\/(?:product-)?categories\b/u),
    operation: 'GET /storefront/v1/product-categories (the public Product Category read)',
    ownerIssues: [451, 700, 1422],
  },
  'guest-purchase-proof': {
    // A purchase needs a cart or an order operation of the Storefront API: while none is published there is no proof.
    detect: absentFromOpenApi(/\/(?:carts?|orders?|checkouts?)\b/u),
    operation: 'Guest purchase proof of the Display Price',
    ownerIssues: [895, 1419],
  },
  'media-bytes': {
    detect: absentFromOpenApi(/\/(?:media|images|assets)\b/u),
    operation: 'a public Media bytes read of the Storefront API',
    ownerIssues: [1428, 1422],
  },
  'scoped-content-read': {
    detect: absentFromOpenApi(/\/contents?\b/u, 'contentScope'),
    operation: 'the Content reads with an explicit Channel and Storefront scope (contentScope)',
    ownerIssues: [2230, 2231],
  },
} satisfies Record<UpstreamKey, UpstreamBlock>;

const OpenApiSchema = Schema.Struct({
  paths: Schema.Record(
    Schema.String,
    Schema.Record(
      Schema.String,
      Schema.Struct({ parameters: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))) }),
    ),
  ),
});

export const D24_OPENAPI = 'packages/commerce-storefront-api-contracts/openapi/storefront-v1.json';

export interface UpstreamFinding {
  readonly blocked: boolean;
  readonly evidence: { readonly detail: string; readonly kind: 'DECLARED' | 'OPENAPI_ABSENT' };
}

type Paths = Schema.Schema.Type<typeof OpenApiSchema>['paths'];

const publishes = (paths: Paths, pathPattern: RegExp, parameter: string | undefined): boolean => {
  const matching = Object.entries(paths).filter(([path]) => pathPattern.test(path));
  if (parameter === undefined) {
    return matching.length > 0;
  }
  return matching.some(([, operations]) =>
    Object.values(operations).some((operation) => (operation.parameters ?? []).some(({ name }) => name === parameter)),
  );
};

const openApiFinding = (
  paths: Paths,
  source: string,
  detect: { readonly parameter?: string | undefined; readonly pathPattern: RegExp },
): UpstreamFinding => {
  const { parameter, pathPattern } = detect;
  const published = publishes(paths, pathPattern, parameter);
  const wanted = parameter === undefined ? 'a path' : `the parameter ${parameter} on a path`;
  const verb = published ? 'publishes' : 'does not publish';
  return {
    blocked: !published,
    evidence: {
      detail: `${source} (${Object.keys(paths).length} paths) ${verb} ${wanted} matching ${pathPattern.source}`,
      kind: 'OPENAPI_ABSENT',
    },
  };
};

/** The OpenAPI document could not be read: the run has nothing to base an absence on, which is a defect and not a block. */
export class UpstreamProbeFailure extends Schema.TaggedError<UpstreamProbeFailure>()('UpstreamProbeFailure', {
  reason: Schema.String,
  source: Schema.Literals(['deployment', 'repository']),
}) {
  override get message() {
    return this.reason;
  }
}

const decodeOpenApi = (source: 'deployment' | 'repository', text: string) =>
  Schema.decodeUnknownEffect(Schema.fromJsonString(OpenApiSchema))(text).pipe(
    Effect.map(({ paths }) => paths),
    Effect.mapError(
      () =>
        new UpstreamProbeFailure({
          reason: `${source === 'deployment' ? 'The deployed OpenAPI document' : D24_OPENAPI} is missing or is not an OpenAPI document with paths`,
          source,
        }),
    ),
  );

export interface UpstreamDetection {
  /** Paths the deployed document and the versioned file do not both hold; empty when they agree. */
  readonly drift: readonly { readonly only: 'deployed' | 'versioned'; readonly path: string }[];
  readonly findings: ReadonlyMap<UpstreamKey, UpstreamFinding>;
}

/**
 * Which blocks hold in this run: a block holds while the OpenAPI document the deployment serves lacks the operation it
 * names. `deployedText` is that document, fetched from the running Storefront API edge; the versioned file of the
 * checkout is read as well and compared with it, so a deployment that differs from its checkout is seen and not hidden.
 */
export const detectUpstream = Effect.fn('StorefrontAcceptance.detectUpstream')(function* detect(
  repository: Repository,
  deployedText: string,
) {
  const deployed = yield* decodeOpenApi('deployment', deployedText);
  const versioned = yield* decodeOpenApi('repository', yield* repository.read(D24_OPENAPI));
  const drift = [
    ...Object.keys(deployed)
      .filter((path) => !(path in versioned))
      .map((path) => ({ only: 'deployed' as const, path })),
    ...Object.keys(versioned)
      .filter((path) => !(path in deployed))
      .map((path) => ({ only: 'versioned' as const, path })),
  ];
  const findings = new Map<UpstreamKey, UpstreamFinding>();
  for (const key of UpstreamKeySchema.literals) {
    const { detect: how }: UpstreamBlock = upstreamBlocks[key];
    findings.set(
      key,
      Match.value(how).pipe(
        Match.discriminator('kind')('declared', ({ confirmedOn, statement }): UpstreamFinding => ({
          blocked: true,
          evidence: { detail: `${statement} Last confirmed ${confirmedOn}.`, kind: 'DECLARED' },
        })),
        Match.discriminator('kind')('openapi-absent', (absent) =>
          openApiFinding(deployed, 'the deployed /storefront/v1/openapi.json', absent),
        ),
        Match.exhaustive,
      ),
    );
  }
  return { drift, findings } satisfies UpstreamDetection;
});
