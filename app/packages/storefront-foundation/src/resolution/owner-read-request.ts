import type { StorefrontRequestContext } from '@app/storefront-url-contracts';
import type { Redacted } from 'effect';

/** What every owner read is made for. */
export interface OwnerReadRequest {
  readonly context: StorefrontRequestContext;
  /**
   * Present only for a signed-in visitor. A public read never forwards it, and a read that needs it is never answered
   * by a public one instead.
   */
  readonly customerSession?: Redacted.Redacted;
}
