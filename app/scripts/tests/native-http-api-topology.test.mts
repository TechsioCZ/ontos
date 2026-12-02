import { expect, it } from 'effect-rstest';

import { nativeHttpApiTopology } from '../native-http-api-topology.mts';

const nativeImports = `import { Context, Schema } from 'effect';
import { HttpApi, HttpApiGroup, HttpApiEndpoint } from 'effect/http-api';
class Metadata extends Context.Service<Metadata, { readonly labels: readonly string[]; readonly decoy?: { readonly name: string } }>()('Metadata') {}`;
const apiName = 'StockApi';
const groupName = 'stock';
const stockPath = '/reads/stock';
const endpoint = "HttpApiEndpoint.post('execute', '/reads/stock', { payload: Schema.String, success: Schema.String })";
const group = (member: string): string => `HttpApiGroup.make('stock').add(${member})`;
const api = (member: string): string => `HttpApi.make('StockApi').add(${member})`;
const exported = (expression: string): string => `${nativeImports}\nexport const StockApi = ${expression};`;
const annotate = ".annotate(Metadata, { labels: ['arbitrary', 'metadata'] })";
const annotateMerge = ".annotateMerge(Context.make(Metadata, { labels: ['merged'] }))";
const accepts = (source: string): boolean => {
  const topology = nativeHttpApiTopology(source, apiName);
  return topology?.group === groupName && topology.path === stockPath;
};
const plain = exported(api(group(endpoint)));

it('native metadata preserves API, group and endpoint topology independent of its key and value', () => {
  const annotatedEndpoint = `${endpoint}${annotateMerge}${annotate}`;
  const annotatedGroup = `${group(annotatedEndpoint)}${annotate}${annotateMerge}`;
  const expressions = [
    api(group(`${endpoint}${annotate}`)),
    api(`${group(endpoint)}${annotateMerge}`),
    `${api(group(endpoint))}${annotate}`,
    `${api(annotatedGroup)}${annotateMerge}${annotate}`,
    `HttpApi.make('StockApi')${annotate}.add(HttpApiGroup.make('stock')${annotateMerge}.add(${endpoint}))`,
  ];
  for (const expression of expressions) {
    const source = exported(expression);
    expect(accepts(source), expression).toBe(true);
    const topology = nativeHttpApiTopology(source, apiName);
    expect(topology?.group).toBe(groupName);
    expect(topology?.path).toBe(stockPath);
    expect(topology?.options?.type).toBe('ObjectExpression');
    expect(topology === undefined ? '' : source.slice(topology.endpoint.start, topology.endpoint.end)).toBe(endpoint);
  }
});

it('native metadata constructor decoys never replace the reachable endpoint', () => {
  const metadata = ".annotate(Metadata, { labels: [], decoy: HttpApiEndpoint.get('decoy', '/decoy') })";
  for (const expression of [
    api(group(`${endpoint}${metadata}`)),
    api(`${group(endpoint)}${metadata}`),
    `${api(group(endpoint))}${metadata}`,
  ]) {
    const source = exported(expression);
    expect(accepts(source)).toBe(true);
    const topology = nativeHttpApiTopology(source, apiName);
    expect(topology?.path).toBe(stockPath);
    expect(topology === undefined ? '' : source.slice(topology.endpoint.start, topology.endpoint.end)).toBe(endpoint);
  }
});

it('metadata property names are not references to protected native or API bindings', () => {
  for (const value of [
    '{ HttpApiEndpoint: true }',
    '{ StockApi: true }',
    'config.StockApi',
    'config.HttpApiEndpoint',
  ]) {
    expect(accepts(exported(`${api(group(endpoint))}.annotate(Metadata, ${value})`)), value).toBe(true);
  }
});

const attacks = [
  { name: 'fake native import', source: plain.replace("'effect/http-api'", "'./fake-api.ts'") },
  { name: 'shadowed constructor', source: `${plain}\nfunction shadow(HttpApiEndpoint) { return HttpApiEndpoint; }` },
  { name: 'replaced constructor', source: `${plain}\nHttpApiEndpoint.post = fake;` },
  { name: 'namespace escape through mutation', source: `${plain}\nObject.assign(HttpApiEndpoint, { post: fake });` },
  { name: 'aliased constructor', source: `${plain}\nconst post = HttpApiEndpoint.post;` },
  {
    name: 'constructor method escape inside metadata',
    source: exported(`${api(group(endpoint))}.annotate(Metadata, { decoy: capture(HttpApiEndpoint.post) })`),
  },
  {
    name: 'factory method escape inside metadata',
    source: exported(`${api(group(endpoint))}.annotate(Metadata, { decoy: capture(HttpApi.make) })`),
  },
  {
    name: 'shorthand namespace escape inside metadata',
    source: exported(`${api(group(endpoint))}.annotate(Metadata, { HttpApiEndpoint })`),
  },
  {
    name: 'constructor replacement inside metadata',
    source: exported(`${api(group(endpoint))}.annotate(Metadata, { labels: [], decoy: (HttpApiEndpoint.get = fake) })`),
  },
  {
    name: 'namespace escape inside metadata',
    source: exported(
      `${api(group(endpoint))}.annotate(Metadata, { labels: [], decoy: Object.assign(HttpApiEndpoint, { get: fake }) })`,
    ),
  },
  {
    name: 'constructor shadow inside metadata',
    source: exported(
      `${api(group(endpoint))}.annotate(Metadata, { labels: [], decoy: ((HttpApiEndpoint) => HttpApiEndpoint.get('decoy', '/decoy'))(fake) })`,
    ),
  },
  { name: 'mutated API', source: `${plain}\nStockApi.groups.stock = fake;` },
  { name: 'unknown endpoint combinator', source: exported(api(group(`${endpoint}.prefix('/bypass')`))) },
  { name: 'unknown group combinator', source: exported(api(`${group(endpoint)}.prefix('/bypass')`)) },
  { name: 'unknown API combinator', source: exported(`${api(group(endpoint))}.prefix('/bypass')`) },
  {
    name: 'duplicate endpoint identity and route',
    source: exported(api(`HttpApiGroup.make('stock').add(${endpoint}, ${endpoint})`)),
  },
  {
    name: 'duplicate group identity',
    source: exported(`HttpApi.make('StockApi').add(${group(endpoint)}, ${group(endpoint)})`),
  },
  { name: 'extra endpoint addition', source: exported(api(`${group(endpoint)}.add(${endpoint})`)) },
  { name: 'changed endpoint identity', source: plain.replace("'execute'", "'bypass'") },
  { name: 'changed route', source: plain.replace(stockPath, '/reads/private') },
  { name: 'changed API identity', source: plain.replace("make('StockApi')", "make('OtherApi')") },
  { name: 'metadata spread', source: exported(`${api(group(endpoint))}.annotate(...untrusted)`) },
  { name: 'wrong metadata arity', source: exported(`${api(group(endpoint))}.annotate(Metadata)`) },
  { name: 'wrong merged metadata arity', source: exported(`${api(group(endpoint))}.annotateMerge(Metadata, other)`) },
];

for (const { name, source } of attacks) {
  it(`native metadata never admits ${name}`, () => {
    expect(source).not.toBe(plain);
    expect(accepts(source)).toBe(false);
  });
}
