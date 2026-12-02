import { moduleOperation } from '@app/core-runtime/sdk';
import {
  SourceProcessingEligibilityRequestSchema,
  SourceProcessingEligibilityResponseSchema,
} from '../apis/source-processing-eligibility.ts';

/** Privacy-owned operation reference; each native export row still requires its exact current authority. */
export const sourceProcessingEligibilityOperation = moduleOperation({
  kind: 'read',
  path: '/reads/source-processing-eligibility',
  provider: {
    entrypointKey: 'privacy.core.api.source-processing-eligibility',
    moduleId: 'privacy.core',
    schemaVersion: '1',
  },
  request: SourceProcessingEligibilityRequestSchema,
  response: SourceProcessingEligibilityResponseSchema,
});
