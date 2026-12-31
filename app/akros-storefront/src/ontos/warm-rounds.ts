export const WARM_EVERY_MS = 4 * 60_000;

/**
 * Rounds start at fixed minutes of the clock, whenever a release started the shops: ŠroubShop, the same code on the same
 * owners, in the middle between two rounds of AKROS.
 */
export const nextRoundIn = (now: number, isAkros: boolean) =>
  WARM_EVERY_MS - ((now + (isAkros ? 0 : WARM_EVERY_MS / 2)) % WARM_EVERY_MS);
