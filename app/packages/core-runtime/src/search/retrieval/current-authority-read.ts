import { Context } from 'effect';
import type { CoreHybridRetrievalReadService } from './ports.ts';

export interface CoreRetrievalCurrentAuthorityReadService {
  readonly readCurrentAuthority: CoreHybridRetrievalReadService['readCurrentAuthority'];
}
/** Governed owner adapter, separate from model/retrieval providers. */
export class CoreRetrievalCurrentAuthorityRead extends Context.Service<
  CoreRetrievalCurrentAuthorityRead,
  CoreRetrievalCurrentAuthorityReadService
>()('@app/core-runtime/search/retrieval/current-authority-read/CoreRetrievalCurrentAuthorityRead') {}
