import type { PublicDocumentKey } from '@app/channel-publication-contracts/public-document';
import { Context, Effect, Layer, Option } from 'effect';
import type { Digest } from 'effect/crypto';

import { derivedPublicKeys, publicKeyDigestOf, PublicKeyPort } from '../operations/public-key.ts';
import { answerFor } from './answer.ts';
import { answersNotFound, observationClient, publicBaseUrlConfig, publicDocumentUrl } from './public-address.ts';
import type { PublicAnswer } from './answer.ts';
import { PublicDocuments } from './public-documents.service.ts';

/*
 * What the public serving path answers for a target now, which is what the response-cache proof of a withdrawal rests on
 * (#1737). The request goes through `PublicDocuments` like any other, so the proof says what a caller would be told and
 * not what the reason behind it would suggest.
 */

interface PublicPathQuestion {
  /** The mark this database gives the target's address, so that another deployment's answer is never taken for it. */
  readonly originMark: string;
  /** The digest the target stores, so that the answer of another address is never taken for the target's. */
  readonly publicKeyDigest: Uint8Array;
  readonly targetId: string;
  readonly tenantId: string;
}

export class PublicPathProbe extends Context.Service<
  PublicPathProbe,
  {
    /** None when the target's address cannot be asked, so nothing is known about the answer. */
    readonly answer: (question: PublicPathQuestion) => Effect.Effect<Option.Option<PublicAnswer>, never, Digest.Digest>;
  }
>()('@app/channel-publication/serving/public-path-probe/PublicPathProbe') {}

/** No answer of the path can be observed. */
export const PublicPathProbeUnavailable = Layer.succeed(PublicPathProbe, {
  answer: () => Effect.succeed(Option.none()),
});

/** The key of the target, only when it is the one the target stores: the answer of another address proves nothing. */
const ownKeyOf = Effect.fnUntraced(function* ownKeyOf(
  derived: Option.Option<PublicDocumentKey>,
  publicKeyDigest: Uint8Array,
) {
  return Option.isSome(derived) && (yield* publicKeyDigestOf(derived.value)).equals(publicKeyDigest)
    ? derived
    : Option.none<PublicDocumentKey>();
});

/** The path as the serving service of this process decides it. */
export const PublicPathProbeLive = Layer.effect(
  PublicPathProbe,
  Effect.gen(function* makePublicPathProbe() {
    const keys = yield* PublicKeyPort;
    const documents = yield* PublicDocuments;
    const answer = Effect.fn('PublicPathProbe.answer')(function* answer(question: PublicPathQuestion) {
      const key = yield* ownKeyOf(yield* keys.keyFor(question.tenantId, question.targetId), question.publicKeyDigest);
      if (Option.isNone(key)) {
        return Option.none<PublicAnswer>();
      }
      // `*` matches any stored entity tag, so a document that would still be served is not opened and not read.
      const outcome = yield* documents.open({ ifNoneMatch: '*', method: 'GET', publicKey: key.value });
      return Option.some(answerFor(outcome));
    });
    return { answer };
  }),
);

/**
 * The path as a caller reaches it: the deployed public address is asked over HTTP, from whichever host confirms the
 * withdrawal. Only the publication's own not found, read from this database, is an observation; anything else leaves the
 * answer unknown, so a wrong base URL proves nothing.
 */
export const PublicPathProbeHttp = Layer.effect(
  PublicPathProbe,
  Effect.gen(function* makeHttpPublicPathProbe() {
    const keys = yield* derivedPublicKeys;
    const base = yield* publicBaseUrlConfig.pipe(Effect.orDie);
    const client = yield* observationClient;
    const answer = Effect.fn('PublicPathProbe.answer')(function* answer(question: PublicPathQuestion) {
      const key = yield* ownKeyOf(yield* keys.keyFor(question.tenantId, question.targetId), question.publicKeyDigest);
      if (Option.isNone(base) || Option.isNone(key)) {
        return Option.none<PublicAnswer>();
      }
      return (yield* answersNotFound(client, publicDocumentUrl(base.value, key.value), question.originMark))
        ? Option.some(answerFor({ _tag: 'NotFound' }))
        : Option.none<PublicAnswer>();
    });
    return { answer };
  }),
);
