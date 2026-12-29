import type { EffectBffDefinition, EffectBffRuntime } from '@modern-js/bff-effect/effect-edge';
import { Context } from 'effect';
import type { commerceCustomerContextApi } from '../shared/api.ts';

export type CommerceCustomerContextApiRuntimeDefinition = EffectBffDefinition<typeof commerceCustomerContextApi> &
  EffectBffRuntime<typeof commerceCustomerContextApi>;

export class CommerceCustomerContextApiRuntime extends Context.Service<
  CommerceCustomerContextApiRuntime,
  CommerceCustomerContextApiRuntimeDefinition
>()('@app/commerce-customer-context/api/commerce-customer-context-api-runtime/CommerceCustomerContextApiRuntime') {}
