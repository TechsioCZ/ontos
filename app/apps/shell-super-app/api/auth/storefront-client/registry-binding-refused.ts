import { Schema } from 'effect';

/**
 * Registry refused the Principal's own binding Read: it holds no lookup workload there. Whether that is a client that
 * is simply not bound or a missing grant of a client that should be bound is not the Read's to say.
 */
export class StorefrontRegistryBindingRefused extends Schema.TaggedError<StorefrontRegistryBindingRefused>()(
  'StorefrontRegistryBindingRefused',
  {},
) {}
