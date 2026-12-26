import examples from '@app/commerce-storefront-api-contracts/examples/storefront-v1.json' with { type: 'json' };
import { Effect, Layer, Redacted, Result, Schema } from 'effect';

import { StorefrontDeployment } from '../host/deployment.ts';
import { StorefrontDeploymentProfileSchema } from '../host/profile.ts';
import { StorefrontResolutionSchema, StorefrontUrlResolution } from '../resolution/url-resolution.ts';
import { json } from './d24-network.ts';
import type { SeenRequest } from './d24-network.ts';

type ProfileInput = typeof StorefrontDeploymentProfileSchema.Encoded;

export const referenceClientId = 'reference-client-id';
const referenceClientSecret = 'test-only-secret-value';
const referenceHost = 'shop.example.test';

const language = (code: string, segment: string) => ({
  catalogLocale: code,
  language: code,
  namespaces: { content: `${segment}-content`, product: `${segment}-product`, productCategory: `${segment}-category` },
  preferredHost: referenceHost,
  urlSegment: segment,
});

export interface ReferenceDeploymentOptions {
  /** Where the Storefront API is, for a suite that runs a real one. */
  readonly apiBaseUrl?: string;
  /** The Storefront Application the deployment is for; a Tenant, an app id and an application id, all stated. */
  readonly application?: ProfileInput['application'];
  readonly channel?: ProfileInput['d24']['channel'];
  readonly clientId?: string;
  readonly clientSecret?: Redacted.Redacted;
  /** The Content uses the homepage reads, each in the scope it states. */
  readonly homepageUses?: ProfileInput['contentUses']['homepage'];
  /** The paths the deployment reserves for the application's own pages; `/health` when none are stated. */
  readonly reservedPaths?: ProfileInput['reservedPaths'];
  readonly tokenUrl?: string;
}

const profileOf = ({
  apiBaseUrl = 'https://api.example.test/commerce-storefront-api-api',
  application = {
    storefrontAppId: 'reference-shop',
    storefrontApplicationId: '0198c000-0000-7000-8000-000000000003',
    tenantId: '0198c000-0000-7000-8000-000000000001',
  },
  channel = 'B2C',
  homepageUses = [{ scope: { kind: 'TENANT' }, useKey: 'about-us' }],
  reservedPaths = ['/health'],
  tokenUrl = 'https://api.example.test/shell-super-app-api/auth/oauth2/token',
}: ReferenceDeploymentOptions): ProfileInput => ({
  application,
  approvedHosts: [{ host: referenceHost, origin: `https://${referenceHost}` }],
  contentUses: { homepage: homepageUses, product: [] },
  d24: { apiBaseUrl, channel, tokenUrl },
  ingress: { hostSource: 'HOST' },
  languages: [language('cs-CZ', 'cs'), language('en-GB', 'en')],
  profileVersion: 1,
  queryClasses: { measurementParameters: ['gclid'], measurementPrefixes: ['utm_'], variantParameter: 'variant' },
  reservedPaths,
});

/** A deployment for a test: its statement is decoded as a real one is, and its credentials are made up. */
export const referenceDeployment = (options: ReferenceDeploymentOptions = {}) =>
  Layer.effect(
    StorefrontDeployment,
    Schema.decodeUnknownEffect(StorefrontDeploymentProfileSchema)(profileOf(options)).pipe(
      Effect.orDie,
      Effect.map((profile) => ({
        credentials: {
          clientId: Redacted.make(options.clientId ?? referenceClientId),
          clientSecret: options.clientSecret ?? Redacted.make(referenceClientSecret),
        },
        profile,
      })),
    ),
  );

/** The address resolution of the same deployment: its homepage, in Czech, is the one address that is found. */
export const referenceResolution = (options: ReferenceDeploymentOptions = {}) =>
  Layer.effect(
    StorefrontUrlResolution,
    Schema.decodeUnknownEffect(StorefrontResolutionSchema)({
      publicOutcome: {
        application: profileOf(options).application,
        canonical: `https://${referenceHost}/cs`,
        language: 'cs-CZ',
        outcome: 'OK',
        revision: 1,
        target: { kind: 'HOMEPAGE' },
      },
    }).pipe(
      Effect.orDie,
      Effect.map((resolution) => ({ resolve: () => Effect.succeed(resolution) })),
    ),
  );

export const referenceTokenIssued = (value: string) =>
  json(200, { access_token: value, expires_in: 300, token_type: 'Bearer' });

interface Exchange {
  readonly response: { readonly body?: Schema.Json; readonly status: number };
}

/** The documented body of one status, or none: a test that asks for a status the contract has no example of fails. */
const documented = (exchanges: readonly Exchange[], status: number) =>
  json(status, exchanges.find((exchange) => exchange.response.status === status)?.response.body ?? null);

/** What the Storefront API answers a homepage with: the documented examples of its own contract. */
export const referenceApiRules = [
  [(seen: SeenRequest) => seen.url.pathname.endsWith('/auth/oauth2/token'), referenceTokenIssued('token-1')],
  [
    (seen: SeenRequest) => seen.url.pathname.endsWith('/context'),
    documented(examples.routes['context.read'].exchanges, 200),
  ],
  [
    (seen: SeenRequest) => seen.url.pathname.includes('/contents/'),
    documented(examples.routes['contents.read'].exchanges, 200),
  ],
] as const;

/** The contract's own example of a refusal of the homepage Content, as the API words it. */
export const referenceContentProblem = (status: 403 | 404 | 503) =>
  documented(examples.routes['contents.read'].exchanges, status);

const ExampleRoutes = Schema.Record(
  Schema.String,
  Schema.Struct({
    exchanges: Schema.Array(
      Schema.Struct({
        request: Schema.Struct({ query: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }),
        response: Schema.Struct({ body: Schema.optionalKey(Schema.Json), status: Schema.Int }),
      }),
    ),
  }),
);
const exampleRoutes = Result.getOrThrow(Schema.decodeUnknownResult(ExampleRoutes)(examples.routes));

const isJsonObject = Schema.is(Schema.JsonObject);

/** `base` with the fields of `changes` laid over it, an object by an object field by field, anything else replaced. */
const laidOver = (base: Schema.Json, changes: Schema.Json): Schema.Json =>
  isJsonObject(base) && isJsonObject(changes)
    ? Object.fromEntries([
        ...Object.entries(base),
        ...Object.entries(changes).map(([key, value]) => [key, laidOver(base[key] ?? null, value)] as const),
      ])
    : changes;

/**
 * The documented body of one exchange of the Storefront API's published examples: of the route, the status and, when
 * several exchanges share both, the one whose request carries these query values; with `changes` laid over it where a
 * test needs a field of its own. A test that asks for an exchange the contract does not document gets no body, and fails.
 */
export const documentedBody = (
  route: string,
  status: number,
  query?: Readonly<Record<string, string>>,
  changes: Schema.Json = {},
): Schema.Json =>
  laidOver(
    exampleRoutes[route]?.exchanges.find(
      ({ request, response }) =>
        response.status === status &&
        (query === undefined || Object.entries(query).every(([name, value]) => request.query?.[name] === value)),
    )?.response.body ?? null,
    changes,
  );
