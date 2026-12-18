import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The nonce of the response being rendered, as seen by everything the framework runs for that request: the guard renders a
 * request inside `frameworkNonces.run(nonce, next)`, and the framework reads it back through `exposeNonceToFramework`.
 */
export const frameworkNonces = new AsyncLocalStorage<string>();

/** The server configuration as far as the nonce goes: the framework reads `security.nonce` whenever it renders a request. */
export interface NoncedServerConfig {
  readonly security?: { readonly nonce?: string | undefined } | undefined;
}

/**
 * Makes the framework write the nonce of the response itself, on the inline scripts it renders per request: its server
 * configuration answers with the nonce of the request being rendered and with none anywhere else. The guard never puts a
 * nonce on markup, so nothing that reaches the page by another way, such as content, can receive one.
 */
export const exposeNonceToFramework = (serverConfig: NoncedServerConfig): void => {
  const { security } = serverConfig;
  Object.defineProperty(serverConfig, 'security', {
    configurable: true,
    enumerable: true,
    get: () => ({ ...security, nonce: frameworkNonces.getStore() }),
  });
};
