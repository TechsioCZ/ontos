import { HOST } from './browser-facts.ts';

/*
 * The origin Chromium visits in the Cart's browser journeys. The composed world serves the deployment over `https`
 * (`../local-tls.ts`) and hands the project the origin and the fingerprint of the certificate's key through these
 * variables; a journey of a deployment that is still plain http (the Market choice) sets neither and gets `http`.
 */
export const ORIGIN_VARIABLE = 'ONTOS_CART_BROWSER_ORIGIN';
export const CERTIFICATE_VARIABLE = 'ONTOS_CART_BROWSER_SPKI';

const nodeProcess = process.getBuiltinModule('node:process');

/**
 * The host of a world served over https. A loopback name (`localhost`, `*.localhost`) is `http` by the storefront's URL
 * contracts (`publicOrigin`), so an `https` origin needs a name outside them; `.test` is reserved (RFC 6761) and the
 * browser project maps it to loopback itself, so nothing resolves it and nothing is written to the machine.
 */
export const HTTPS_HOST = 'shop.ontos.test';
/** The host of the Counterparty Buyer's B2B deployment. */
export const HTTPS_B2B_HOST = 'b2b.ontos.test';

/** The origin the specs visit: the one the world stated, or plain http on the host of the run. */
export const BROWSER_ORIGIN = nodeProcess.env[ORIGIN_VARIABLE] ?? `http://${HOST}`;
/** The host of that origin. */
export const BROWSER_HOST = new URL(BROWSER_ORIGIN).hostname;
