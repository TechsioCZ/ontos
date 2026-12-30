import type { WebRequest } from '@e2e-dev/web';
import { expect } from 'e2e';
import { Layer, ManagedRuntime } from 'effect';

import { rawRequest } from '../storefront-acceptance/raw-http.ts';
import type { Surface } from '../storefront-acceptance/recorder.ts';
import { test } from '../shell-page.ts';
import type { ShellPage } from '../shell-page.ts';
import { input } from './composed-input.ts';
import { askedVariant } from './product-page.ts';

/*
 * Everything a page asks for and is sent, headers and body: what the leak scanner reads of a visit. The test carries each
 * request to the deployment that serves its host and hands the page the very bytes of the answer, so no answer is left
 * unread, whatever document the browser has gone to since.
 */

/** The runner takes promises: this is where a test enters Effect. */
const wireRuntime = ManagedRuntime.make(Layer.empty);

/** Asks the deployment of the request's host; a host of no deployment is reached by nobody. */
export const answerOf = ({ headers, method, postData, url }: WebRequest) =>
  test.step(`The deployment answers ${url}`, async () => {
    const { host, pathname, search } = new URL(url);
    const deployment = input.deployments.find(({ hosts }) => hosts.includes(host));
    expect(deployment, `${host} is a deployment of the run`).toBeDefined();
    const path = `${pathname}${search}`;
    const answer = await wireRuntime.runPromise(
      rawRequest({ body: postData, headers, host, method, path, port: deployment?.port ?? 0 }),
    );
    const sent = new Map<string, string>();
    for (const [name, value] of answer.headers) {
      const earlier = sent.get(name.toLowerCase());
      sent.set(name.toLowerCase(), earlier === undefined ? value : `${earlier}\n${value}`);
    }
    return { answer, fulfilment: { body: answer.bytes, headers: Object.fromEntries(sent), status: answer.status } };
  });

/** Carries and records the traffic of a page from now on. */
export const recordWire = ({ browser }: ShellPage) =>
  test.step('Record what the page is sent', async () => {
    const surfaces: Surface[] = [];
    const origins = new Set<string>();
    const answeredAsks = new Set<string>();
    await browser.route('**/*', async (route) => {
      const { request } = route;
      const { origin, pathname, search } = new URL(request.url);
      origins.add(origin);
      surfaces.push({
        name: `request ${pathname}`,
        text: `${pathname}${search}\n${JSON.stringify(request.headers)}\n${request.postData ?? ''}`,
      });
      const { answer, fulfilment } = await answerOf(request);
      surfaces.push(
        { name: `response headers ${pathname}`, text: JSON.stringify(answer.headers) },
        { name: `response body ${pathname}`, text: answer.body },
      );
      if (askedVariant(request) !== undefined) {
        answeredAsks.add(origin);
      }
      await route.fulfill(fulfilment);
    });
    return { answeredAsks, origins, surfaces };
  });
