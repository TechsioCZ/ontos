// Zerops sends a new container traffic once its readiness check answers 2xx (zerops.yaml deploy.readinessCheck:
// /api/ontos/ready); until then the old container serves. The boot warm-up (instrumentation.ts) sets both marks.
declare global {
  // The instrumentation hook and the route handlers are separate bundles of one process: the marks are process-wide.
  var ontosLandingAnswered: boolean | undefined;
  var ontosSearchAnswered: boolean | undefined;
}

/** The landing rendered from real owner answers, and so did a first category and product: no shop works without it. */
export const markLandingAnswered = () => {
  globalThis.ontosLandingAnswered = true;
};
export const landingAnswered = () => globalThis.ontosLandingAnswered === true;

/** The header's search answered from its filled memory. The shop sells without it. */
export const markSearchAnswered = () => {
  globalThis.ontosSearchAnswered = true;
};
export const searchAnswered = () => globalThis.ontosSearchAnswered === true;

/** How old a process may get before it takes shoppers without its search: a slow owner must not hold a deploy. */
export const READY_WITHOUT_SEARCH_S = 60;

export const readyForShoppers = (uptime: number) =>
  landingAnswered() && (searchAnswered() || uptime > READY_WITHOUT_SEARCH_S);
