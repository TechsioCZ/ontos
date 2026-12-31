import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Audience, Sample } from './verdict.ts';

/** Inside the results directory, which the runner empties when a run starts and CI uploads with the report. */
const fileOf = (outputDir: string, audience: Audience) =>
  path.join(outputDir, 'results', 'page-times', `${audience}.json`);

export function saveSamples(outputDir: string, audience: Audience, samples: readonly Sample[]): void {
  const file = fileOf(outputDir, audience);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(samples, null, 1)}\n`);
}

/** No file means this run did not measure the audience. */
export function readSamples(outputDir: string, audience: Audience): Sample[] {
  try {
    return JSON.parse(readFileSync(fileOf(outputDir, audience), 'utf8')) as Sample[];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}
