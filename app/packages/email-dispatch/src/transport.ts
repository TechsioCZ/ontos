export { emailEnvironment, emailTransport } from '#email-transport';

export type { CloudflareEmailBinding } from './cloudflare.ts';
export { recipientDelivery } from './transport-runtime.ts';
export type { EmailDeliveryLayer, EmailEnvironmentInput } from './transport-runtime.ts';
