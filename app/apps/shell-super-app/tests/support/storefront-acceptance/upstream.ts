import { Effect, Match, Schema } from 'effect';

import type { Repository } from './repository.ts';
import { UpstreamKeySchema } from './scenario.ts';
import type { UpstreamKey } from './scenario.ts';

// A missing D24 operation blocks the row. A published capability still needs a runner and the right
// fixtures (withheld.ts). The D24 document cannot decide whether a different owner serves a route.
export interface UpstreamBlock {
  readonly detect:
    | { readonly blocked: boolean; readonly confirmedOn: string; readonly kind: 'declared'; readonly statement: string }
    | { readonly kind: 'openapi-absent'; readonly parameter?: string | undefined; readonly pathPattern: RegExp };
  readonly operation: string;
  readonly ownerIssues: readonly [number, ...number[]];
}

const absentFromOpenApi = (pathPattern: RegExp, parameter?: string): UpstreamBlock['detect'] => ({
  kind: 'openapi-absent',
  parameter,
  pathPattern,
});

export const upstreamBlocks = {
  'availability-evidence': {
    detect: absentFromOpenApi(/\/products\/[^/]+\/variants\/[^/]+\/availability$/u),
    operation: 'Informational availability for the selected Variant, quantity and unit',
    ownerIssues: [874, 2354],
  },
  'b2b-browse': {
    detect: absentFromOpenApi(/\/b2b-products\/[^/]+\/variants\/[^/]+\/price$/u),
    operation: 'Public B2B Variant price',
    ownerIssues: [1562, 2377],
  },
  'category-public-read': {
    detect: absentFromOpenApi(/\/(?:product-)?categories\b/u),
    operation: 'GET /storefront/v1/product-categories (the public Product Category read)',
    ownerIssues: [451, 700, 1422, 2373],
  },
  'guest-purchase-proof': {
    // A purchase needs a cart or an order operation of the Storefront API: while none is published there is no proof.
    detect: absentFromOpenApi(/\/(?:carts?|orders?|checkouts?)\b/u),
    operation: 'Guest purchase proof of the Display Price',
    ownerIssues: [895, 1419],
  },
  'media-bytes': {
    detect: {
      blocked: false,
      confirmedOn: '2026-12-26',
      kind: 'declared',
      statement: 'Core Media serves granted Content images at GET /core/media/public/{publicId} on the Shell (#2293).',
    },
    operation: 'Public Content image delivery by Core Media',
    ownerIssues: [2293, 2357, 2369],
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
        Match.discriminator('kind')('declared', ({ blocked, confirmedOn, statement }): UpstreamFinding => ({
          blocked,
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
