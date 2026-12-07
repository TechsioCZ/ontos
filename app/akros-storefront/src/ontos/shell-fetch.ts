import "server-only";

/** Reaches the OntOS Shell at its configured URL. */
export const shellFetch = async (url: string, init: RequestInit): Promise<Response> =>
  await fetch(url, init);
