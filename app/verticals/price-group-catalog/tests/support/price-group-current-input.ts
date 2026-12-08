export const catalogInputFrameLimitStage = 'CATALOG_INPUT_FRAME_LIMIT' as const;

/** Emits only complete LF-terminated frames, bounded in UTF-8 bytes including the LF. */
export const priceGroupCurrentInputGuard = () => {
  const frame = new Uint8Array(524_288);
  let frameBytes = 0;
  return function* guardChunk(chunk: Uint8Array) {
    for (const byte of chunk) {
      if (byte !== 0x0a && frameBytes === frame.byteLength - 1) {
        yield catalogInputFrameLimitStage;
        return;
      }
      frame[frameBytes] = byte;
      frameBytes += 1;
      if (byte === 0x0a) {
        const payload = frame.slice(0, frameBytes - 1);
        frameBytes = 0;
        yield payload;
      }
    }
  };
};
