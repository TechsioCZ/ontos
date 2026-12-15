import type { ComponentType } from 'react';
import type { ResolvedModuleTarget } from '../shared/browser-api.ts';

/** Public page exports supplied by the Shell compiler for SSR and hydration. */
export declare const pages: readonly {
  readonly appId: string;
  readonly buildMarker: string;
  readonly expose: string;
  readonly load: () => ComponentType<{
    readonly routeParams: Readonly<Record<string, string>>;
    readonly target: ResolvedModuleTarget;
  }>;
  readonly remoteName: string;
}[];
