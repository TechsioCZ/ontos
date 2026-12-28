import { Effect, HttpEffect, HttpServerResponse } from '@modern-js/bff-effect/effect-edge';

const bearerChallenge = HttpEffect.appendPreResponseHandler((_request, response) =>
  response.pipe(HttpServerResponse.setHeader('www-authenticate', 'Bearer'), Effect.succeed),
);

export const failAuthenticatedProblem = <Problem>(mapped: Problem, isAuthentication: (problem: Problem) => boolean) =>
  (isAuthentication(mapped) ? bearerChallenge : Effect.void).pipe(Effect.andThen(Effect.fail(mapped)));
