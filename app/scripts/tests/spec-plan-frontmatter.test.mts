import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Exit, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { parse } from 'yaml';

const specsDirectory = fileURLToPath(new URL('../../specs', import.meta.url));
const SpecType = Schema.Literals(['feature', 'bug', 'chore']);
const FrontmatterSchema = Schema.Struct({
  created: Schema.DateTimeUtcFromString,
  status: Schema.Literals(['planned', 'in_progress', 'blocked', 'done', 'complete', 'superseded']),
  type: SpecType,
});

const problemsFor = (filename: string): readonly string[] => {
  const prefix = /^(?<prefix>feature|bug|chore)-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/u.exec(filename)?.groups?.['prefix'];
  if (prefix === undefined) {
    return [`${filename}: name must be <feature|bug|chore>-<kebab-case>.md`];
  }
  const frontmatter = /^---\n(?<yaml>[\s\S]*?)\n---\n/u.exec(readFileSync(path.join(specsDirectory, filename), 'utf-8'))
    ?.groups?.['yaml'];
  if (frontmatter === undefined) {
    return [`${filename}: missing YAML frontmatter`];
  }
  return Exit.match(Schema.decodeUnknownExit(FrontmatterSchema)(parse(frontmatter)), {
    onFailure: (cause) => [`${filename}: ${String(cause)}`],
    onSuccess: ({ type }) => (type === prefix ? [] : [`${filename}: type must be ${prefix}`]),
  });
};

it('every specification plan has a typed name and lifecycle frontmatter', () => {
  const problems = readdirSync(specsDirectory)
    .filter((filename) => filename.endsWith('.md'))
    .flatMap(problemsFor);
  expect(problems).toEqual([]);
});
