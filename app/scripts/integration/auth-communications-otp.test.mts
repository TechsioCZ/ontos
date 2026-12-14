import { createHash, randomUUID } from 'node:crypto';

import { eq, inArray, like } from 'drizzle-orm';
import { DateTime, Effect, Exit, Option, Redacted } from 'effect';
import { TestClock } from 'effect/testing';
import { assert, describe, expect, it } from 'effect-rstest';

import {
  COMMERCE_PORTAL_AUTH_MFA_POLICY,
  user,
  verification,
} from '@app/commerce-customer-context/testing/portal-auth-communications';
import {
  FICTIONAL_COPY,
  authWorld,
  worldServices,
  pendingIntentsOf,
  step,
  decisionIdOf,
  issuanceRefOf,
} from './support/auth-communications-world.spec.mts';
import type { AuthWorld } from './support/auth-communications-world.spec.mts';
import { PASSWORD, makeOtpRealm } from './support/auth-communications-realms.spec.mts';
import type { OtpRealm } from './support/auth-communications-realms.spec.mts';
import {
  captureLogs,
  expectNoSecretAnywhere,
  historyReads,
  textOf,
} from './support/auth-communications-checks.spec.mts';

/**
 * #1406 END-TO-END of the ONE-TIME CODE e-mail: the real two-factor plugin of the Portal Auth realm issues the code, Auth's
 * Communications-routed delivery submits the request, Communications decides and pins it, and Auth's own owner-slot completion
 * is the only thing that ever hands the code to the labelled Messaging Adapter double. Issuing a code is NOT a verification:
 * the second step stays pending until the account owner presents the code to the provider.
 *
 * Owner ports: PRODUCTION (`communicationsOwnerPortsOver`): the Portal Auth source authority and recipient gate asking Auth's
 * published Read, the Privacy gate over the REAL Privacy owner. Labelled stubs that remain: the producer's Privacy-scope
 * declaration (production declares none: open owner gate #1396 J), the Messaging Adapter (step 22), the in-process transport to
 * the public Action and to Auth's Read (HTTP and Shell assertion not run here), and, where a case asks for it, the trusted
 * language (no owner publishes one). Every text is FICTIONAL; no approved copy exists. Nothing here is delivery evidence.
 */

const MINE = 'user-mine';
const FOREIGN = 'user-foreign';
/** How Better Auth stores a verification identifier at rest in this realm: SHA-256, base64url. */
const hashed = (identifier: string) => createHash('sha256').update(identifier).digest('base64url');
const POLL_MS = 25;
const POLL_LIMIT = 200;

const setup = Effect.fn('OtpE2E.setup')(function* setupWorld(options?: Parameters<typeof authWorld>[0]) {
  const world = yield* authWorld(options ?? { mode: 'B' });
  const realm = yield* makeOtpRealm(world);
  const challenge = yield* realm.pendingChallenge;
  return { challenge, realm, world };
});

/** The provider may run the code callback in the background: relay until its committed request has been submitted. */
const sendCode = Effect.fn('OtpE2E.sendCode')(function* send(
  world: AuthWorld,
  realm: OtpRealm,
  headers: Headers,
  expectedSubmissions?: number,
) {
  const wanted = expectedSubmissions ?? world.submissions.length + 1;
  yield* Effect.promise(async () => await realm.auth.api.sendTwoFactorOTP({ body: { trustDevice: false }, headers }));
  for (let attempt = 0; attempt < POLL_LIMIT && world.submissions.length < wanted; attempt += 1) {
    yield* world.relay;
    if (world.submissions.length < wanted) {
      yield* Effect.sleep(POLL_MS);
    }
  }
  expect(world.submissions.length).toBeGreaterThanOrEqual(wanted);
});

const onlyIntent = (world: AuthWorld, index = 0) => {
  const intentId = pendingIntentsOf(world)[index];
  return Option.match(Option.fromNullishOr(intentId), {
    onNone: () => Effect.die('the code request decided no pending intent'),
    onSome: (found) => Effect.succeed(found),
  });
};
const codeIn = (text: string) => /\b(?<code>\d{6})\b/u.exec(text)?.groups?.['code'] ?? '';
const verifyCode = (realm: OtpRealm, headers: Headers, code: string) =>
  Effect.tryPromise(async () => await realm.auth.api.verifyTwoFactorOTP({ body: { code }, headers }));
/** The challenge rows Better Auth keeps the code under, as the test's own reading of the realm database. */
const challengeRowsOf = (realm: OtpRealm, code: string | undefined) =>
  realm.realm.database.executor
    .select({ expiresAt: verification.expiresAt, identifier: verification.identifier })
    .from(verification)
    .where(like(verification.value, `${code ?? 'no-code'}:%`));
/** The stored deadline of the code's challenge passes, well inside the nominal period of a code. */
const expireChallenge = Effect.fn('OtpE2E.expireChallenge')(function* expire(
  realm: OtpRealm,
  code: string | undefined,
) {
  const [row] = yield* challengeRowsOf(realm, code);
  const past = DateTime.toDate(DateTime.add(yield* DateTime.now, { seconds: -1 }));
  yield* realm.realm.database.executor
    .update(verification)
    .set({ expiresAt: past })
    .where(eq(verification.identifier, row?.identifier ?? ''));
});

describe('One-time code e-mail: real Auth source -> public Action -> durable decision/intent -> authorized Read (#1406)', () => {
  it.live(
    '[AC-05 S1.7] an issued code is committed, decided once and reaches the recipient with the approved Czech copy, completed by Auth alone',
    () =>
      Effect.gen(function* happyPath() {
        const { challenge, realm, world } = yield* setup();
        yield* sendCode(world, realm, challenge.headers);
        const [entry] = world.submissions;
        assert(entry !== undefined);
        const { request, submission } = entry;
        expect(submission).toMatchObject({
          decision: { kind: 'MESSAGE_INTENTS' },
          outcome: 'DECIDED',
          replayed: false,
        });
        expect(request.originalRecipients[0]?.recipientRef.resourceId).toBe(challenge.subjectId);
        expect(request.idempotency.key).toMatch(/^portal-auth\.otp\.pa-/u);
        // nothing in the request can hold the code
        expect(JSON.stringify(request)).not.toContain(realm.issued[0] ?? 'no-code');

        expect((yield* step(world, world.messageHandoff, yield* onlyIntent(world))).kind).toBe('HANDED_OFF');
        const [mail] = world.mailbox;
        expect(mail?.language).toBe('cs');
        expect(mail?.subject).toContain(FICTIONAL_COPY);
        expect(codeIn(textOf(mail))).toBe(realm.issued[0]);
        expect(Redacted.value(mail?.to ?? Redacted.make(''))).toBe(realm.email);
        expect((yield* (yield* historyReads(world)).list()).items[0]).toMatchObject({
          headline: { deliveryProven: false, providerAccepted: true, status: 'PROVIDER_ACCEPTED' },
          template: { language: 'cs', mode: 'B', revisionNumber: 1 },
        });
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );

  it.live('[AUTH-COM-04 #1678] the ORIGINAL address is bound: a later address change does not redirect the code', () =>
    Effect.gen(function* originalBinding() {
      const { challenge, realm, world } = yield* setup();
      yield* sendCode(world, realm, challenge.headers);
      yield* realm.realm.database.executor
        .update(user)
        .set({ email: `moved-${realm.email}` })
        .where(eq(user.email, realm.email));
      expect((yield* step(world, world.messageHandoff, yield* onlyIntent(world))).kind).toBe('HANDED_OFF');
      expect(world.mailbox.map(({ to }) => Redacted.value(to))).toEqual([realm.email]);
    }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );

  it.live(
    '[AC-04 S2.1] the code is never in a request, intent, history row, preview or log; Communications never sees it',
    () =>
      Effect.gen(function* secretFree() {
        const { challenge, realm, world } = yield* setup();
        const { lines } = yield* captureLogs(
          Effect.gen(function* run() {
            yield* sendCode(world, realm, challenge.headers);
            yield* step(world, world.messageHandoff, yield* onlyIntent(world));
          }),
        );
        const [code] = realm.issued;
        const found = yield* expectNoSecretAnywhere(world, [code ?? 'no-code', PASSWORD, realm.email], lines);
        expect(found).toStrictEqual([]);
        expect(JSON.stringify(world.mailbox[0]?.text)).toBe('"<redacted>"');
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );

  it.live(
    '[S1.7 AUTH-COM-07] issuing a code is NOT a verification: the second step stays pending and no session exists',
    () =>
      Effect.gen(function* notVerification() {
        const { challenge, realm, world } = yield* setup();
        yield* sendCode(world, realm, challenge.headers);
        yield* step(world, world.messageHandoff, yield* onlyIntent(world));
        expect((yield* (yield* historyReads(world)).list()).items[0]?.headline.status).toBe('PROVIDER_ACCEPTED');
        // the realm keeps a pending (not yet authenticated) session for the second step; no AUTHENTICATED session may exist
        expect(yield* realm.authenticatedSessionCount).toBe(0);
        const session = yield* Effect.promise(
          async () => await realm.auth.api.getSession({ headers: challenge.headers }),
        );
        // the provider's raw reader still shows the pending row; it was never authenticated (no second factor was presented)
        expect(session?.session).not.toHaveProperty('authenticatedAt', expect.anything());
        // the challenge is still answerable: the provider accepted a message, nobody answered the challenge
        const verified = yield* Effect.promise(
          async () =>
            await realm.auth.api.verifyTwoFactorOTP({
              body: { code: realm.issued[0] ?? '' },
              headers: challenge.headers,
            }),
        );
        expect(verified).toBeDefined();
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );

  it.live(
    '[S1.2 S1.4 outline] trusted English with an approved English revision but no usable Czech one: stopped in B, pinned in A',
    () =>
      Effect.gen(function* outline() {
        const modeB = yield* setup({
          languages: ['en'],
          mode: 'B',
          recipientLanguage: 'LABELLED_DOUBLE',
          retiredLanguages: ['cs'],
        });
        yield* modeB.world.setTrustedLanguage('en');
        yield* sendCode(modeB.world, modeB.realm, modeB.challenge.headers);
        expect(modeB.world.mailbox).toHaveLength(0);
        expect(pendingIntentsOf(modeB.world)).toHaveLength(0);
        expect((yield* (yield* historyReads(modeB.world)).list()).items[0]?.headline.reasonCodes).toEqual([
          'CZECH_REVISION_REQUIRED_BY_MODE_B',
        ]);

        const modeA = yield* setup({
          languages: ['en'],
          mode: 'A',
          recipientLanguage: 'LABELLED_DOUBLE',
          retiredLanguages: ['cs'],
        });
        yield* modeA.world.setTrustedLanguage('en');
        yield* sendCode(modeA.world, modeA.realm, modeA.challenge.headers);
        yield* step(modeA.world, modeA.world.messageHandoff, yield* onlyIntent(modeA.world));
        expect(modeA.world.mailbox[0]?.language).toBe('en');
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );

  it.live(
    '[S2.4 AC-06] an expired code and one the owner already used stop before the handoff with a reason and are never reproduced',
    () =>
      Effect.gen(function* stops() {
        const expired = yield* setup();
        yield* sendCode(expired.world, expired.realm, expired.challenge.headers);
        const now = yield* DateTime.now;
        const later = yield* Effect.gen(function* laterStep() {
          yield* TestClock.setTime(DateTime.add(now, { minutes: 11 }).epochMilliseconds);
          return yield* step(expired.world, expired.world.messageHandoff, yield* onlyIntent(expired.world));
        }).pipe(Effect.provide(TestClock.layer()));
        expect(later.kind).not.toBe('HANDED_OFF');
        expect(expired.world.mailbox).toHaveLength(0);
        // the source stops it (Auth's own expiry); the REAL Privacy owner adds that its binding, valid only as long as the issuance, has lapsed
        expect((yield* (yield* historyReads(expired.world)).list()).items[0]?.headline.reasonCodes).toEqual([
          'SOURCE_NO_LONGER_VALID',
          'PRIVACY_INDETERMINATE',
        ]);

        const consumed = yield* setup();
        yield* sendCode(consumed.world, consumed.realm, consumed.challenge.headers);
        yield* Effect.promise(
          async () =>
            await consumed.realm.auth.api.verifyTwoFactorOTP({
              body: { code: consumed.realm.issued[0] ?? '' },
              headers: consumed.challenge.headers,
            }),
        );
        // Auth's own lifecycle event for a spent code. The MFA verification path does not call it yet (see the #1406 report).
        yield* consumed.world.handoff.settle({
          issuanceRef: issuanceRefOf(consumed.world),
          state: 'CONSUMED',
        });
        expect(
          (yield* step(consumed.world, consumed.world.messageHandoff, yield* onlyIntent(consumed.world))).kind,
        ).not.toBe('HANDED_OFF');
        expect(consumed.world.mailbox).toHaveLength(0);
        expect(consumed.realm.issued).toHaveLength(1);
        const codes = (yield* (yield* historyReads(consumed.world)).list()).items[0]?.headline.reasonCodes ?? [];
        // the source-state fact is the PRIMARY reason (Auth's production recipient gate adds its own SOURCE_NO_LONGER_VALID for an
        // issuance whose original endpoint Auth no longer offers); the generic category SOURCE_STALE is never the reason shown
        expect(codes[0]).toBe('SOURCE_CONSUMED');
        expect(codes).not.toContain('SOURCE_STALE');
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );

  it.live('[AUTH-COM-07] a newer code revokes the older one: only the current code can be completed', () =>
    Effect.gen(function* supersede() {
      const { challenge, realm, world } = yield* setup();
      yield* sendCode(world, realm, challenge.headers);
      yield* sendCode(world, realm, challenge.headers);
      expect(world.submissions).toHaveLength(2);
      const older = yield* onlyIntent(world, 0);
      const newer = yield* onlyIntent(world, 1);
      expect((yield* step(world, world.messageHandoff, older)).kind).not.toBe('HANDED_OFF');
      // the newer message, not yet evaluated, reads HANDOFF_NOT_EVALUATED (#1672): the older one is told by its own headline
      const { items } = yield* (yield* historyReads(world)).list();
      const reasons = items.find(({ intentId }) => intentId === older)?.headline.reasonCodes ?? [];
      expect(reasons[0]).toBe('SOURCE_SUPERSEDED');
      expect(items.flatMap(({ headline }) => headline.reasonCodes)).not.toContain('SOURCE_STALE');
      expect((yield* step(world, world.messageHandoff, newer)).kind).toBe('HANDED_OFF');
      expect(world.mailbox).toHaveLength(1);
      expect(codeIn(textOf(world.mailbox[0]))).toBe(realm.issued[1]);
      expect(new Set(world.submissions.map(({ request }) => request.idempotency.key)).size).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );

  it.live(
    '[AC-06 D2] a code whose protected value Auth cleared is resumed by no Auth process, restarted or not: a truthful stop, nothing reproduced or reissued',
    () =>
      Effect.gen(function* restart() {
        const { challenge, realm, world } = yield* setup();
        yield* sendCode(world, realm, challenge.headers);
        const intentId = yield* onlyIntent(world);
        yield* world.handoff.forget(issuanceRefOf(world));
        yield* world.restartAuth;
        expect((yield* step(world, world.messageHandoff, intentId)).kind).not.toBe('HANDED_OFF');
        expect(world.mailbox).toHaveLength(0);
        expect(realm.issued).toHaveLength(1);
        const codes = (yield* (yield* historyReads(world)).list()).items[0]?.headline.reasonCodes ?? [];
        // the source-state fact is the PRIMARY reason (Auth's production recipient gate adds its own SOURCE_NO_LONGER_VALID for an
        // issuance whose original endpoint Auth no longer offers); the generic category SOURCE_STALE is never the reason shown
        expect(codes[0]).toBe('SOURCE_NOT_RESUMABLE');
        expect(codes).not.toContain('SOURCE_STALE');
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );

  it.live(
    "[AC-08 S2.5] an operator without access learns nothing about an account's code; an authorized one sees status only",
    () =>
      Effect.gen(function* access() {
        const { challenge, realm, world } = yield* setup();
        yield* sendCode(world, realm, challenge.headers);
        const intentId = yield* onlyIntent(world);
        yield* step(world, world.messageHandoff, intentId);
        const denied = yield* historyReads(world, 'denied');
        const failures = JSON.stringify([
          yield* Effect.flip(denied.list()),
          yield* Effect.flip(denied.detail(intentId)),
        ]);
        expect(failures).not.toContain(realm.email);
        expect(failures).not.toContain(challenge.subjectId);
        const allowed = yield* historyReads(world);
        const detail = yield* allowed.detail(intentId);
        expect(JSON.stringify(detail)).not.toContain(realm.issued[0] ?? 'no-code');
        expect(JSON.stringify(detail)).not.toContain(realm.email);
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );

  it.live(
    '[S3.1 S3.2 AC-07] the same issuance replayed returns the original decision; an unknown provider outcome is never resent',
    () =>
      Effect.gen(function* idempotency() {
        const { challenge, realm, world } = yield* setup();
        world.providerAnswer.current = () => ({ kind: 'INDETERMINATE', reason: 'timeout' });
        yield* sendCode(world, realm, challenge.headers);
        const [entry] = world.submissions;
        assert(entry !== undefined);
        const { request, submission } = entry;
        const replayed = yield* world.submitter.submit(request);
        expect(replayed).toMatchObject({
          decisionId: decisionIdOf(submission),
          replayed: true,
        });
        expect(yield* world.intentRows).toHaveLength(1);
        const intentId = yield* onlyIntent(world);
        yield* step(world, world.messageHandoff, intentId);
        yield* step(world, world.messageHandoff, intentId);
        expect(world.mailbox).toHaveLength(1);
        expect(yield* world.attemptRows).toHaveLength(1);
        expect((yield* (yield* historyReads(world)).list()).items[0]?.headline).toMatchObject({
          attention: 'UNKNOWN',
          providerAccepted: false,
        });
        expect(realm.issued).toHaveLength(1);
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );

  it.live(
    '[S2.7] Privacy: a prohibition stops the code; a missing Privacy binding stops it without ever asking Privacy',
    () =>
      Effect.gen(function* privacyStops() {
        const prohibited = yield* setup();
        // Privacy ITSELF records the prohibition (a withdrawal) before it answers
        prohibited.world.prohibitProcessing();
        yield* sendCode(prohibited.world, prohibited.realm, prohibited.challenge.headers);
        expect(prohibited.world.mailbox).toHaveLength(0);
        expect((yield* (yield* historyReads(prohibited.world)).list()).items[0]?.headline.reasonCodes).toEqual([
          'PRIVACY_NOT_ALLOWED',
        ]);

        const unbound = yield* setup({ evidencing: false, mode: 'B' });
        yield* sendCode(unbound.world, unbound.realm, unbound.challenge.headers);
        expect(unbound.world.mailbox).toHaveLength(0);
        expect(unbound.world.privacyQueries).toHaveLength(0);
        expect((yield* (yield* historyReads(unbound.world)).list()).items[0]?.headline.status).toBe('SUPPRESSED');
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );

  it.live(
    '[#1797 AC-04] the code that was sent completes the second step, and the deadline is the one Auth stored for its challenge',
    () =>
      Effect.gen(function* journey() {
        const { challenge, realm, world } = yield* setup();
        yield* sendCode(world, realm, challenge.headers);
        const [stored] = yield* challengeRowsOf(realm, realm.issued[0]);
        assert(stored !== undefined);
        const issuance = Option.getOrThrow(yield* world.handoff.issuanceOf(issuanceRefOf(world)));
        expect(issuance.expiresAt.epochMilliseconds).toBe(stored.expiresAt.getTime());
        expect((yield* step(world, world.messageHandoff, yield* onlyIntent(world))).kind).toBe('HANDED_OFF');
        // only the code the recipient was sent is used from here on
        const verified = yield* verifyCode(realm, challenge.headers, codeIn(textOf(world.mailbox[0])));
        expect(verified.user.id).toBe(challenge.subjectId);
        expect(yield* world.handoff.currentness(issuanceRefOf(world))).toBe('CONSUMED');
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );

  it.live(
    "[#1797 AC-04] of two pending sign-ins only the newer code is released, and another account's code is not touched",
    () =>
      Effect.gen(function* overlap() {
        const { challenge, realm, world } = yield* setup();
        const bystander = yield* makeOtpRealm(world);
        const bystanderChallenge = yield* bystander.pendingChallenge;
        yield* sendCode(world, bystander, bystanderChallenge.headers);
        const secondSignIn = yield* realm.anotherPendingSignIn;
        yield* sendCode(world, realm, challenge.headers);
        yield* sendCode(world, realm, secondSignIn);
        const [firstRow] = yield* challengeRowsOf(realm, realm.issued[0]);
        const [secondRow] = yield* challengeRowsOf(realm, realm.issued[1]);
        expect(firstRow?.identifier).not.toBe(secondRow?.identifier);

        // the queue serves them late and out of order: the older one stops whatever its own challenge still holds
        const [others, older, newer] = [
          yield* onlyIntent(world, 0),
          yield* onlyIntent(world, 1),
          yield* onlyIntent(world, 2),
        ];
        expect((yield* step(world, world.messageHandoff, newer)).kind).toBe('HANDED_OFF');
        expect((yield* step(world, world.messageHandoff, older)).kind).not.toBe('HANDED_OFF');
        expect((yield* step(world, world.messageHandoff, others)).kind).toBe('HANDED_OFF');
        expect(world.mailbox.map(({ text, to }) => [Redacted.value(to), codeIn(Redacted.value(text))])).toEqual([
          [realm.email, realm.issued[1]],
          [bystander.email, bystander.issued[0]],
        ]);
        const { items } = yield* (yield* historyReads(world)).list();
        expect(items.find(({ intentId }) => intentId === older)?.headline.reasonCodes[0]).toBe('SOURCE_SUPERSEDED');
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );

  it.live(
    '[#1797 AC-04] a challenge exhausted by wrong codes, or whose stored deadline passed inside the nominal period, releases nothing',
    () =>
      Effect.gen(function* spentChallenge() {
        const exhausted = yield* setup();
        yield* sendCode(exhausted.world, exhausted.realm, exhausted.challenge.headers);
        const wrong = exhausted.realm.issued[0] === '000000' ? '111111' : '000000';
        for (let attempt = 0; attempt < COMMERCE_PORTAL_AUTH_MFA_POLICY.maxFailedAttempts; attempt += 1) {
          const answer = yield* Effect.exit(verifyCode(exhausted.realm, exhausted.challenge.headers, wrong));
          expect(Exit.isFailure(answer)).toBe(true);
        }
        const expired = yield* setup();
        yield* sendCode(expired.world, expired.realm, expired.challenge.headers);
        yield* expireChallenge(expired.realm, expired.realm.issued[0]);

        for (const [{ realm, world }, reason] of [
          [exhausted, 'SOURCE_CONSUMED'],
          [expired, 'SOURCE_EXPIRED'],
        ] as const) {
          expect((yield* step(world, world.messageHandoff, yield* onlyIntent(world))).kind).not.toBe('HANDED_OFF');
          expect(world.mailbox).toHaveLength(0);
          expect(yield* world.attemptRows).toHaveLength(0);
          expect(realm.issued).toHaveLength(1);
          expect((yield* (yield* historyReads(world)).list()).items[0]?.headline.reasonCodes[0]).toBe(reason);
        }
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );

  it.live(
    '[#1797 AC-06] a code replaced or expired after the safe assessment is refused at the release, with the owner reason',
    () =>
      Effect.gen(function* changedBetween() {
        const replaced = yield* setup();
        yield* sendCode(replaced.world, replaced.realm, replaced.challenge.headers);
        replaced.world.beforeRelease.current = sendCode(
          replaced.world,
          replaced.realm,
          replaced.challenge.headers,
        ).pipe(Effect.orDie);

        const expired = yield* setup();
        yield* sendCode(expired.world, expired.realm, expired.challenge.headers);
        expired.world.beforeRelease.current = expireChallenge(expired.realm, expired.realm.issued[0]).pipe(
          Effect.orDie,
        );

        for (const [{ world }, reason] of [
          [replaced, 'SOURCE_SUPERSEDED'],
          [expired, 'SOURCE_EXPIRED'],
        ] as const) {
          const intentId = yield* onlyIntent(world);
          expect((yield* step(world, world.messageHandoff, intentId)).kind).not.toBe('HANDED_OFF');
          // the assessment passed, the release was asked and refused: no address, no code, no provider call
          expect(world.releaseAsked).toHaveLength(1);
          expect(world.mailbox).toHaveLength(0);
          expect(yield* world.attemptRows).toHaveLength(0);
          const { items } = yield* (yield* historyReads(world)).list();
          expect(items.find((item) => item.intentId === intentId)?.headline.reasonCodes).toEqual([reason]);
        }
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );

  /**
   * [#1406 binding] The challenge of a code is found by the KEY Better Auth stores it under and bound to the user, on the real
   * Postgres schema: another live challenge that holds the SAME code can neither fail the lookup closed nor be taken for it.
   * The rows below are exactly the shapes the two-factor plugin writes (a hashed `2fa-otp-<key>` identifier holding
   * `<code>:<count>`, and the pending sign-in row that names the user).
   */
  it.live(
    '[AUTH-COM-07] a foreign live challenge holding the SAME code never cross-binds and never blocks the real one',
    () =>
      Effect.gen(function* binding() {
        const { realm: otpRealm } = yield* setup();
        const { database, store } = otpRealm.realm;
        const code = '613204';
        const mine = `cookie-${randomUUID()}`;
        const foreign = `cookie-${randomUUID()}`;
        const now = yield* DateTime.nowAsDate;
        const future = DateTime.toDate(DateTime.add(DateTime.makeUnsafe(now), { minutes: 10 }));
        const row = (identifier: string, value: string) => ({
          createdAt: now,
          expiresAt: future,
          id: randomUUID(),
          identifier: hashed(identifier),
          updatedAt: now,
          value,
        });
        const rows = [
          row(`2fa-otp-${mine}`, `${code}:0`),
          row(mine, MINE),
          row(`2fa-otp-${foreign}`, `${code}:0`),
          row(foreign, FOREIGN),
        ];
        yield* database.executor.insert(verification).values(rows);
        yield* Effect.addFinalizer(() =>
          database.executor
            .delete(verification)
            .where(
              inArray(
                verification.id,
                rows.map(({ id }) => id),
              ),
            )
            .pipe(Effect.orDie),
        );
        const locate = (cookie: string, userId: string, otp = code) =>
          store.locateOtpChallenge({
            challengeKey: { cookie: Redacted.make(cookie), kind: 'SIGN_IN' },
            otp: Redacted.make(otp),
            userId,
          });
        // two live challenges hold the same code: each user still finds exactly its OWN challenge
        expect(Option.isSome(yield* locate(mine, MINE))).toBe(true);
        expect(Option.isSome(yield* locate(foreign, FOREIGN))).toBe(true);
        expect((yield* locate(mine, MINE)).pipe(Option.map(({ challenge }) => Redacted.value(challenge)))).toEqual(
          Option.some(hashed(`2fa-otp-${mine}`)),
        );
        // a challenge named by another user's cookie is never taken for this user's, whatever code it holds
        expect(Option.isNone(yield* locate(foreign, MINE))).toBe(true);
        expect(Option.isNone(yield* locate(mine, FOREIGN))).toBe(true);
        // another code, or a key no row exists for, locates nothing
        expect(Option.isNone(yield* locate(mine, MINE, '000000'))).toBe(true);
        expect(Option.isNone(yield* locate(`cookie-${randomUUID()}`, MINE))).toBe(true);
        // a session challenge is keyed by the user too: another user's id can never name this one
        expect(
          Option.isNone(
            yield* store.locateOtpChallenge({
              challengeKey: { kind: 'SESSION', sessionId: 'session-1' },
              otp: Redacted.make(code),
              userId: MINE,
            }),
          ),
        ).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );

  it.live(
    '[AUTH-COM-07] the state of a code is read from its real challenge: current, superseded by a newer code, then consumed',
    () =>
      Effect.gen(function* states() {
        const { challenge, realm, world } = yield* setup();
        yield* sendCode(world, realm, challenge.headers);
        yield* sendCode(world, realm, challenge.headers);
        const [first, second] = realm.issued;
        expect(first).not.toBe(second);
        // the plugin stored both codes under the SAME challenge; the test reads that challenge's stored identifier
        const [stored] = yield* realm.realm.database.executor
          .select({ identifier: verification.identifier })
          .from(verification)
          .where(like(verification.value, `${second ?? ''}:%`));
        const stateOf = (code: string | undefined) =>
          realm.realm.store.readOtpIssuanceState({
            challenge: Redacted.make(stored?.identifier ?? ''),
            maxFailedAttempts: 5,
            otp: Redacted.make(code ?? ''),
          });
        expect(yield* stateOf(second)).toBe('CURRENT');
        expect(yield* stateOf(first)).toBe('SUPERSEDED');
        yield* Effect.promise(
          async () =>
            await realm.auth.api.verifyTwoFactorOTP({ body: { code: second ?? '' }, headers: challenge.headers }),
        );
        // the verification consumed the challenge: no row is left, which is "spent", never "current" or "revoked"
        expect(yield* stateOf(second)).toBe('CONSUMED');
      }).pipe(Effect.scoped, Effect.provide(worldServices)),
  );
});
