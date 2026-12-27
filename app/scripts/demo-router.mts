import { createServer, request } from 'node:http';
import type { IncomingHttpHeaders } from 'node:http';

interface DemoHost {
  modules: readonly { appId: string; browser: boolean; port: number }[];
  publicOrigin: string;
  shellPort: number;
}

const asset = (path: string) =>
  path === '/mf-manifest.json' ||
  path === '/remoteEntry.js' ||
  (/^\/(?:static|assets|bundles|locales)\//u.test(path) &&
    /\.(?:js|mjs|css|json|woff2?|ttf|svg|png|jpe?g|gif|webp|avif|ico|wasm)$/u.test(path));
const shellPage = /^\/(?:$|(?:cs|en)(?:\/|$)|favicon\.ico$|robots\.txt$|site\.webmanifest$|sitemap\.xml$)/u;
const paymentNotification = /^\/api\/payment\/v1\/notifications\/(?:gopay|stripe|comgate)\/[^/]+\/[^/]+$/u;

// Keep release dispatch on Shell: it checks the composition revision, build and owner before forwarding.
const publicShellApi = (path: string, method: string | undefined) => {
  if (!path.startsWith('/shell-super-app-api/')) {
    return paymentNotification.test(path);
  }
  const api = path.slice('/shell-super-app-api'.length);
  return (
    (method === 'POST' && /^\/telemetry\/(?:enabled|v1\/(?:traces|logs|metrics))$/u.test(api)) ||
    /^\/(?:shell|module-api|core\/(?:actions|reads|media))\//u.test(api) ||
    /^\/auth\/(?:session|sign-in|sign-out|tenants|tenant\/switch|legal-entities|legal-entity\/switch|gateway-context|oauth2\/token)$/u.test(
      api,
    ) ||
    /^\/auth\/identity\/(?:principals|principal-status|system-workload-enrollments|api-keys\/.+|impersonation\/(?:start|stop))$/u.test(
      api,
    )
  );
};

const hopHeader =
  /^(?:connection|keep-alive|proxy-.*|te|trailer|transfer-encoding|upgrade|forwarded|x-forwarded-.*|x-real-ip)$/u;
const endToEnd = (headers: IncomingHttpHeaders): IncomingHttpHeaders => {
  const tokens = new Set(
    (headers.connection ?? '')
      .toLowerCase()
      .split(',')
      .map((token) => token.trim()),
  );
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !hopHeader.test(name) && !tokens.has(name)));
};

export const demoHttpServer = ({ modules, publicOrigin, shellPort }: DemoHost, revision: () => string) => {
  const origin = new URL(publicOrigin);
  const owners = new Map(modules.map((owner) => [owner.appId, owner]));

  const route = (path: string, method: string | undefined) => {
    const read = method === 'GET' || method === 'HEAD';
    // Check the raw target before any URL parser can fold traversal into an allowed route.
    if (!path.startsWith('/') || /\/\/|\/\.|[\\#]|%(?:2f|5c|2e|25|00)/iu.test(path)) {
      return null;
    }
    const remote = /^\/_m\/(?<appId>[a-z][a-z0-9-]*)(?<file>\/.+)$/u.exec(path)?.groups;
    if (remote) {
      const owner = owners.get(remote['appId'] ?? '');
      const file = remote['file'] ?? '';
      return read && owner?.browser === true && asset(file) ? { path: file, port: owner.port } : undefined;
    }
    if (path.startsWith('/commerce-storefront-api-api/storefront/v1/')) {
      const owner = owners.get('commerce-storefront-api');
      return owner && { path, port: owner.port };
    }
    return (read && (shellPage.test(path) || asset(path))) || publicShellApi(path, method)
      ? { path, port: shellPort }
      : undefined;
  };

  return createServer((incoming, outgoing) => {
    const { method, url = '' } = incoming;
    const path = url.split('?', 1)[0] ?? '';
    if (method === 'GET' && path === '/_host/ready') {
      outgoing.writeHead(200, { 'cache-control': 'no-store' }).end('ready');
      return;
    }
    const target = route(path, method);
    if (!target) {
      outgoing.writeHead(404).end();
      return;
    }
    const headers = endToEnd(incoming.headers);
    headers.host = origin.host;
    headers['x-forwarded-host'] = origin.host;
    headers['x-forwarded-proto'] = origin.protocol.slice(0, -1);
    if (/^\/(?:cs|en)\//u.test(path)) {
      headers['x-ontos-composition-revision'] ??= revision();
    }
    if (target.port !== shellPort) {
      delete headers.cookie;
      if (target.path !== path) {
        delete headers.authorization;
      }
    }
    const upstream = request({
      headers,
      host: '127.0.0.1',
      method,
      path: target.path + url.slice(path.length),
      port: target.port,
    });
    upstream.on('error', () => {
      if (outgoing.headersSent) {
        outgoing.destroy();
      } else {
        outgoing.writeHead(502).end();
      }
    });
    upstream.on('response', (response) => {
      const result = endToEnd(response.headers);
      if (target.port !== shellPort) {
        delete result['set-cookie'];
      }
      outgoing.writeHead(response.statusCode ?? 502, result);
      response.on('error', () => {
        outgoing.destroy();
      });
      response.pipe(outgoing);
    });
    outgoing.on('close', () => {
      upstream.destroy();
    });
    incoming.pipe(upstream);
  });
};
