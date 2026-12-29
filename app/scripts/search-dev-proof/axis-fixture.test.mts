import { Layer, Effect, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { openShellClient } from '../search-local/session.mts';
import { FIXTURE_NAMES, ensureAxisFixture, fixtureUuid } from './axis-fixture.mts';
import type { JsonValue } from './http.mts';
import { ProofRecorder, proofRecorder } from './report.mts';

/*
 * The fixed axis fixture against a scripted Catalog: the first run creates each item under its fixed key; a later run
 * sends the very same requests and gets the committed results back, from the Action's reply or, once Core answers
 * `action_already_committed`, from the recovery read; a found item that no longer carries its fixture name fails.
 */

const tenantId = '95cd8479-ca6c-4054-8791-0b448f3c1f3a';
const compositionRevision = 'a'.repeat(64);
const shellOrigin = 'https://shell.invalid';
const Body = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const AttributeRequest = Schema.Struct({ label: Schema.String });
const NameRequest = Schema.Struct({ name: Schema.String });
const UnitRequest = Schema.Struct({ unitRef: Schema.Record(Schema.String, Schema.String) });
const BindingRequest = Schema.Struct({ changes: Schema.Array(Schema.Unknown) });
const TestResourceIdSchema = Schema.String.pipe(Schema.brand('TestResourceId'));
const RefRequest = Schema.Struct({
  attributeDefinitionRef: Schema.optional(Schema.Struct({ resourceId: TestResourceIdSchema })),
  productTypeRef: Schema.optional(Schema.Struct({ resourceId: TestResourceIdSchema })),
});
const RecoveryRequest = Schema.Struct({ invocationId: Schema.String.pipe(Schema.brand('TestInvocationId')) });

/** `foreign`: another account made the fixture, so this account's keys are new and the Unit ids are taken. */
const CREATE_UNIT = 'create-configuration-unit';
const ModeSchema = Schema.Literals(['expired', 'foreign', 'fresh', 'renamed']);
type Mode = typeof ModeSchema.Type;
interface Call {
  readonly body: string;
  readonly key: string | null;
  readonly slug: string;
}

const pascal = (slug: string) =>
  slug
    .split('-')
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
    .join('');

const ref = (resourceType: string, resourceId: string) => ({
  moduleId: 'commerce.catalog',
  resourceId,
  resourceType,
  tenantId,
});

/** A scripted Catalog that keeps what each fixed key committed, as Core and Catalog do. */
const scriptedCatalog = () => {
  const committed = new Map<
    string,
    { readonly body: string; readonly invocationId: string; readonly result: unknown }
  >();
  const byInvocation = new Map<string, JsonValue>();
  const names = new Map<string, string>();
  const calls: Call[] = [];
  let serial = 0;
  const nextId = () => {
    serial += 1;
    return `a0000000-0000-4000-8000-${String(serial).padStart(12, '0')}`;
  };
  const create = (slug: string, body: string): JsonValue => {
    const fields = Schema.decodeUnknownSync(Body)(body);
    if (slug === 'create-attribute-definition') {
      const resourceId = nextId();
      names.set(resourceId, Schema.decodeUnknownSync(AttributeRequest)(fields).label);
      return { attributeDefinitionRef: ref('commerce.catalog.attribute-definition', resourceId), revision: 1 };
    }
    if (slug === 'create-product-type') {
      const resourceId = nextId();
      names.set(resourceId, Schema.decodeUnknownSync(NameRequest)(fields).name);
      return { productTypeRef: ref('commerce.catalog.product-type', resourceId), revision: 1 };
    }
    if (slug === CREATE_UNIT) {
      return { revision: 1, unit: Schema.decodeUnknownSync(UnitRequest)(fields).unitRef };
    }
    return {
      changes: Schema.decodeUnknownSync(BindingRequest)(fields).changes.map(() => ({
        id: nextId(),
        kind: 'MEASUREMENT_UNIT_BINDING',
        revision: 1,
      })),
    };
  };
  const fetchFor =
    (mode: Mode): typeof fetch =>
    async (input, init) => {
      const request = new Request(input, init);
      const { pathname } = new URL(request.url);
      if (pathname.endsWith('gateway-context')) {
        return Response.json({ apiBaseUrl: '/catalog-api', compositionRevision, expiresAt: 2_000_000_000, token: 'x' });
      }
      const slug = pathname.split('/').at(-1) ?? '';
      const body = await request.text();
      const key = request.headers.get('idempotency-key');
      calls.push({ body, key, slug });
      if (slug.endsWith('-detail')) {
        const asked = Schema.decodeUnknownSync(RefRequest)(Schema.decodeUnknownSync(Body)(body));
        const resourceId = asked.attributeDefinitionRef?.resourceId ?? asked.productTypeRef?.resourceId ?? '';
        const name = mode === 'renamed' ? 'Renamed by someone' : names.get(resourceId);
        return Response.json({ record: { name, revision: 1 } });
      }
      if (slug.endsWith('-recovery')) {
        return Response.json(
          byInvocation.get(
            Schema.decodeUnknownSync(RecoveryRequest)(Schema.decodeUnknownSync(Body)(body)).invocationId,
          ),
        );
      }
      const found = key === null ? undefined : committed.get(key);
      if (found !== undefined) {
        expect(body).toBe(found.body);
        if (mode === 'expired') {
          return Response.json(
            {
              _tag: `${pascal(slug)}ActionAlreadyCommittedProblem`,
              code: 'action_already_committed',
              detail: 'The Action already committed.',
              invocationId: found.invocationId,
              resolution: `RECOVER_${slug.replaceAll('-', '_').toUpperCase()}`,
              retryCommand: false,
              status: 409,
              title: 'Action already committed',
              type: 'https://ontos.dev/problems/action-already-committed',
            },
            { headers: { 'content-type': 'application/problem+json' }, status: 409 },
          );
        }
        return Response.json(found.result);
      }
      if (mode === 'foreign' && slug === CREATE_UNIT) {
        return Response.json(
          {
            _tag: 'CreateConfigurationUnitActionInvalidProblem',
            detail: 'Configuration Unit identity already exists',
            status: 400,
            title: 'Invalid',
            type: 'https://ontos.dev/problems/invalid',
          },
          { headers: { 'content-type': 'application/problem+json' }, status: 400 },
        );
      }
      const result = create(slug, body);
      const invocationId = nextId();
      if (key !== null) {
        committed.set(key, { body, invocationId, result });
      }
      byInvocation.set(invocationId, result);
      return Response.json(result);
    };
  return { calls, fetchFor };
};

const ensure = (catalog: ReturnType<typeof scriptedCatalog>, mode: Mode) =>
  Effect.gen(function* fixture() {
    const services = yield* Layer.build(Layer.merge(FetchHttpClient.layer, SecureRandom.layerWebCrypto));
    const session = {
      client: yield* openShellClient(shellOrigin).pipe(Effect.provideContext(services)),
      compositionRevision,
      email: 'owner@example.invalid',
      principalId: 'owner',
      shellOrigin,
      tenantId,
    };
    const found = yield* ensureAxisFixture(session).pipe(Effect.provideContext(services));
    const checks = yield* (yield* ProofRecorder).checks;
    return { checks, found };
  }).pipe(
    Effect.provideService(FetchHttpClient.Fetch, catalog.fetchFor(mode)),
    Effect.provideServiceEffect(ProofRecorder, proofRecorder),
  );

const ITEMS = 11;

it.effect('creates the fixture once under fixed keys and finds the same items on every later run', () =>
  Effect.gen(function* reused() {
    const catalog = scriptedCatalog();
    const first = yield* ensure(catalog, 'fresh');
    expect(first.checks).toHaveLength(ITEMS);
    expect(first.checks.every((c) => c.verdict === 'PASS')).toBe(true);
    expect(Option.isSome(first.found)).toBe(true);
    const writes = catalog.calls.filter(({ slug }) => !slug.endsWith('-detail'));
    expect(writes).toHaveLength(ITEMS);
    expect(writes.every(({ key }) => key?.startsWith('search-dev-proof:fixture:v1:axis fixture:') === true)).toBe(true);
    expect(new Set(writes.map(({ key }) => key)).size).toBe(ITEMS);
    const second = yield* ensure(catalog, 'fresh');
    expect(second.found).toEqual(first.found);
    expect(second.checks.every((c) => c.verdict === 'PASS')).toBe(true);
    const { units } = Option.getOrThrow(first.found);
    expect(units.cm.unitRef.resourceId).toBe(fixtureUuid(tenantId, FIXTURE_NAMES.unitCm));
    expect(units.mm.unitRef.resourceId).toBe(fixtureUuid(tenantId, FIXTURE_NAMES.unitMm));
  }),
);

it.effect("recovers every item through Catalog's recovery read once Core no longer keeps the reply", () =>
  Effect.gen(function* recovered() {
    const catalog = scriptedCatalog();
    const first = yield* ensure(catalog, 'fresh');
    const later = yield* ensure(catalog, 'expired');
    expect(later.found).toEqual(first.found);
    expect(later.checks.every((c) => c.verdict === 'PASS')).toBe(true);
    expect(catalog.calls.filter(({ slug }) => slug.endsWith('-recovery'))).toHaveLength(ITEMS);
  }),
);

it.effect('blocks on a found definition that no longer carries its fixture name, naming it, and creates no other', () =>
  Effect.gen(function* renamed() {
    const catalog = scriptedCatalog();
    const run = yield* ensure(catalog, 'renamed');
    expect(Option.isNone(run.found)).toBe(true);
    const colour = run.checks.find((c) => c.step === `axis fixture: definition "${FIXTURE_NAMES.colour}"`);
    expect(colour?.verdict).toBe('BLOCKED');
    expect(colour?.expected).toMatch(
      new RegExp(`^Catalog record [0-9a-f-]{36} named "${FIXTURE_NAMES.colour}" again, as the fixture made it$`, 'u'),
    );
    expect(catalog.calls.filter(({ slug }) => slug === 'create-attribute-definition')).toHaveLength(5);
    expect(catalog.calls.some(({ slug }) => slug === 'create-product-type')).toBe(false);
  }),
);

it.effect('stops another account at the first fixture Unit before it creates a definition of a second set', () =>
  Effect.gen(function* foreign() {
    const catalog = scriptedCatalog();
    const run = yield* ensure(catalog, 'foreign');
    expect(Option.isNone(run.found)).toBe(true);
    expect(run.checks.map(({ step, verdict }) => [step, verdict])).toEqual([
      [`axis fixture: Unit ${FIXTURE_NAMES.unitCm}`, 'FAIL'],
    ]);
    expect(catalog.calls.map(({ slug }) => slug)).toEqual([CREATE_UNIT]);
  }),
);
