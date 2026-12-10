import { NodeRuntime, NodeServices } from '@effect/platform-node';
import { Effect, Layer, Schema, Stdio, Stream } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { GatewayScopeGrantRegistrar, GatewayScopeGrantRegistrarLive } from '../../src/auth/gateway-scope-grant.ts';
import { PrincipalIdSchema, TenantIdSchema } from '../../src/auth/external-identity-contracts.ts';
import { DatabaseIdentityEnrollmentContext } from '../../src/db/database-identities.ts';
import { FIXTURE_DATABASE_IDENTITY_ENROLLMENT } from './database-identities.ts';

const LegalEntityIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('PreproposalLegalEntityId'));
const commandSchema = Schema.Struct({
  assertion: Schema.RedactedFromValue(Schema.String),
  audience: Schema.Literal('party-registry'),
  expiresAtEpochSeconds: Schema.Int,
  jti: Schema.String.check(Schema.isUUID()),
  legalEntityId: Schema.optionalKey(LegalEntityIdSchema),
  principalId: PrincipalIdSchema,
  tenantId: TenantIdSchema,
});
const FailureStageSchema = Schema.Literals(['command', 'registration', 'transport']);
const responseSchema = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ type: Schema.Literals(['ready', 'registered']) }),
    // Only the failing step is named; the command, the assertion and the Cause stay private.
    Schema.Struct({ stage: FailureStageSchema, type: Schema.Literal('failed') }),
  ]),
);

// Authentication test seam only. Dedicated piped stdin/stdout carry commands and
// acknowledgments; no command or parser Cause is logged. The real registrar and
// issuer login enforce the same exact signed assertion grant as the Shell issuer.
const serve = Effect.gen(function* serveSignedAssertionRegistration() {
  const registrar = yield* GatewayScopeGrantRegistrar;
  const stdio = yield* Stdio.Stdio;
  const write = (response: typeof responseSchema.Type) =>
    Schema.encodeEffect(responseSchema)(response).pipe(
      Effect.flatMap((document) => Stream.run(Stream.make(`${document}\n`), stdio.stdout())),
    );
  yield* write({ type: 'ready' });
  yield* stdio.stdin.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((document) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(commandSchema))(document).pipe(
        Effect.catchCause(() => Effect.fail('command' as const)),
        Effect.flatMap((command) =>
          registrar.register(command).pipe(Effect.catchCause(() => Effect.fail('registration' as const))),
        ),
        Effect.andThen(write({ type: 'registered' })),
      ),
    ),
    Effect.catch((error) =>
      write({ stage: Schema.is(FailureStageSchema)(error) ? error : 'transport', type: 'failed' }),
    ),
  );
});

NodeRuntime.runMain(
  Effect.scoped(
    Effect.gen(function* scopeGrantMain() {
      // The Party receiver uses gateway-grant scope. Match the clone's explicit test-owned enrollment;
      // an empty enrollment would acknowledge registration without persisting the assertion's grant.
      const enrollment = Layer.succeed(DatabaseIdentityEnrollmentContext, FIXTURE_DATABASE_IDENTITY_ENROLLMENT);
      const services = yield* Layer.build(
        GatewayScopeGrantRegistrarLive.pipe(
          Layer.provide(enrollment),
          Layer.provide(Reactivity.layer),
          Layer.provideMerge(NodeServices.layer),
        ),
      );
      yield* serve.pipe(
        Effect.catchCause(() =>
          Effect.sync(() => {
            process.exitCode = 1;
          }),
        ),
        Effect.provideContext(services),
      );
    }),
  ),
);
