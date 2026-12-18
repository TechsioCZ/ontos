import { makeGovernedReadHttpHandler } from '@app/core-runtime/http/governed-read';
import { makeGovernedReadProblems } from '@app/shared-contracts/server/effect-bff-runtime';
import { HttpApiBuilder } from '@modern-js/bff-effect/effect-edge';
import { symmyIntegrationApi } from '../shared/api.ts';
import {
  SymmyVariantSalesTermsAuthenticationProblemSchema,
  SymmyVariantSalesTermsForbiddenProblemSchema,
  SymmyVariantSalesTermsInternalProblemSchema,
  SymmyVariantSalesTermsInvalidProblemSchema,
  SymmyVariantSalesTermsNotFoundProblemSchema,
  SymmyVariantSalesTermsPolicyConflictProblemSchema,
  SymmyVariantSalesTermsPolicyProblemSchema,
  SymmyVariantSalesTermsUnavailableProblemSchema,
} from '../shared/apis/symmy-variant-sales-terms.ts';
import { symmyVariantSalesTermsRead } from '../src/api/symmy-variant-sales-terms.read.ts';
import { authenticateOperationPrincipal } from './auth/action-principal.ts';

const problems = makeGovernedReadProblems({
  authentication: SymmyVariantSalesTermsAuthenticationProblemSchema,
  forbidden: SymmyVariantSalesTermsForbiddenProblemSchema,
  internal: SymmyVariantSalesTermsInternalProblemSchema,
  invalid: SymmyVariantSalesTermsInvalidProblemSchema,
  notFound: SymmyVariantSalesTermsNotFoundProblemSchema,
  policyConflict: SymmyVariantSalesTermsPolicyConflictProblemSchema,
  policyIneligible: SymmyVariantSalesTermsPolicyProblemSchema,
  unavailable: SymmyVariantSalesTermsUnavailableProblemSchema,
});

export const symmyVariantSalesTermsReadApiLive = HttpApiBuilder.group(
  symmyIntegrationApi,
  'symmyVariantSalesTerms',
  (handlers) =>
    handlers.handle(
      'execute',
      makeGovernedReadHttpHandler({
        audience: 'symmy-integration',
        authenticatePrincipal: authenticateOperationPrincipal,
        problems,
        registration: symmyVariantSalesTermsRead,
      }),
    ),
);
