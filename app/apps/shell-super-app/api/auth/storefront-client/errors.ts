import { Schema } from 'effect';

export class StorefrontClientRefused extends Schema.TaggedError<StorefrontClientRefused>()('StorefrontClientRefused', {
  reason: Schema.Literals([
    'company_inactive',
    'company_not_allowed',
    'company_required',
    'credential',
    'module_state',
    'principal',
    'unbound',
    'workload',
  ]),
}) {}
