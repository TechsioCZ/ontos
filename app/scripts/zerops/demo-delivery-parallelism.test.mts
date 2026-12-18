import { deepStrictEqual } from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';
import { Schema } from 'effect';

const read = (name: string) => readFileSync(new URL(`../../../.github/workflows/${name}`, import.meta.url), 'utf-8');
const branches = Schema.Struct({ branches: Schema.Array(Schema.String) });

await test('demo pushes deploy to dev and run the gates while stable is dispatch-only and main retains its engineering gates', () => {
  const gates = Schema.decodeUnknownSync(
    Schema.Struct({
      on: Schema.Struct({
        merge_group: Schema.Struct({ types: Schema.Array(Schema.String) }),
        pull_request: branches,
        push: branches,
      }),
    }),
  )(parse(read('ultramodern-workspace-gates.yml')));
  const dev = Schema.decodeUnknownSync(
    Schema.Struct({
      on: Schema.Struct({ push: branches }),
    }),
  )(parse(read('zerops-dev.yml')));
  const stable = Schema.decodeUnknownSync(
    Schema.Struct({
      on: Schema.Record(Schema.String, Schema.Unknown),
    }),
  )(parse(read('zerops-stage.yml')));
  deepStrictEqual(gates.on.push.branches, ['main', 'demo/sales-crm']);
  deepStrictEqual(gates.on.pull_request.branches, ['main']);
  deepStrictEqual(gates.on.merge_group.types, ['checks_requested']);
  deepStrictEqual(dev.on.push.branches, ['demo/sales-crm']);
  deepStrictEqual(Object.keys(stable.on), ['workflow_dispatch']);
});
