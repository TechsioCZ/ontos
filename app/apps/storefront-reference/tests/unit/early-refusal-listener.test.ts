import { PassThrough } from 'node:stream';

import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { NodeServerSchema, refuseBeforeFramework } from '../../src/bff/early-refusal-listener.ts';

interface Incoming {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly method?: string;
  readonly socket: object;
  readonly url?: string;
}

interface Outgoing {
  readonly end: (body: string) => void;
  readonly writeHead: (status: number, headers: Record<string, string>) => void;
}

/** A server, as far as its request listeners go, with a stand-in for the framework's listener already on it. */
const server = () => {
  const emitter = new PassThrough();
  const reached: string[] = [];
  emitter.on('request', (request: Incoming) => {
    reached.push(`${request.method} ${request.url}`);
  });
  refuseBeforeFramework(emitter, {});
  return { reached, receive: (request: Incoming, response: Outgoing) => emitter.emit('request', request, response) };
};

interface Written {
  body: string;
  headers: Readonly<Record<string, string>>;
  status: number;
}

const response = () => {
  const written: Written[] = [];
  const outgoing: Outgoing = {
    end: (body) => {
      const last = written.at(-1);
      if (last !== undefined) {
        last.body = body;
      }
    },
    writeHead: (status, headers) => {
      written.push({ body: '', headers, status });
    },
  };
  return { outgoing, written };
};

const incoming = (method: string, host: string, url = '/cs'): Incoming => ({
  headers: { host },
  method,
  socket: {},
  url,
});

it('answers TRACE and a host the framework cannot read itself, with the safe headers and without the framework', () => {
  const { reached, receive } = server();
  const { outgoing, written } = response();
  receive(incoming('TRACE', 'shop.example.test'), outgoing);
  receive(incoming('GET', 'shop.example.test@evil.test'), outgoing);
  receive(incoming('GET', 'a, b'), outgoing);
  expect(written.map(({ status }) => status)).toEqual([405, 404, 404]);
  expect(written[0]?.headers['allow']).toBe('GET, HEAD');
  for (const { body, headers } of written) {
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['cache-control']).toBe('no-store');
    expect(headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(body).not.toContain('evil');
    expect(body).not.toContain('Error:');
  }
  expect(reached).toEqual([]);
});

it('hands every other request to the framework untouched', () => {
  const { reached, receive } = server();
  const { outgoing, written } = response();
  receive(incoming('GET', 'shop.example.test'), outgoing);
  receive(incoming('POST', 'shop.example.test', '/cs?x=1'), outgoing);
  expect(written).toEqual([]);
  expect(reached).toEqual(['GET /cs', 'POST /cs?x=1']);
});

it('reads the protocol of the socket and the authority of an HTTP/2 request, as the framework does', () => {
  const { reached, receive } = server();
  const { outgoing, written } = response();
  receive({ headers: { ':authority': 'a@b' }, method: 'GET', socket: { encrypted: true }, url: '/' }, outgoing);
  receive(
    { headers: { ':authority': 'shop.example.test' }, method: 'GET', socket: { encrypted: true }, url: '/' },
    outgoing,
  );
  expect(written.map(({ status }) => status)).toEqual([404]);
  expect(reached).toEqual(['GET /']);
});

it('recognises the Node server of the framework as an event emitter, as every Node server is, and nothing else', () => {
  const is = Schema.is(NodeServerSchema);
  expect(is(new PassThrough())).toBe(true);
  expect(is(undefined)).toBe(false);
  expect(is({})).toBe(false);
  expect(is({ listeners: () => [], on: () => null, removeAllListeners: () => null })).toBe(false);
});
