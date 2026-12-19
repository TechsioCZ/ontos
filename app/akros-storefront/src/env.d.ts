declare namespace NodeJS {
  interface ProcessEnv {
    /** Inlined by next.config.ts: the release commit in a production build, else the mode. */
    readonly ONTOS_SOURCE_REVISION: string;
  }
}
