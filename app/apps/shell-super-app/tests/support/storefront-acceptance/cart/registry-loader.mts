import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { decodeRegistryWithOverlays } from './bullet-registry.mts';
import type { OverlayFile, Registry } from './bullet-registry.mts';

/*
 * The bullet registry as the harness reads it: `bullet-registry.json` and the overlays of `bullet-registry.d/*.json`
 * (format: `bullet-registry.d/README.md`). Every reader of the registry (the final proof, the tests) goes through here.
 */

const overlaysIn = (overlayDirectory: string): readonly OverlayFile[] => {
  try {
    return readdirSync(overlayDirectory)
      .filter((name) => name.endsWith('.json'))
      .map((name) => ({ name, text: readFileSync(path.join(overlayDirectory, name), 'utf-8') }));
  } catch {
    return [];
  }
};

/** `directory` holds `bullet-registry.json` and, optionally, the folder `bullet-registry.d`. */
export const loadRegistry = (directory: string): Registry =>
  decodeRegistryWithOverlays(
    readFileSync(path.join(directory, 'bullet-registry.json'), 'utf-8'),
    overlaysIn(path.join(directory, 'bullet-registry.d')),
  );
