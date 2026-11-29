import { Effect } from 'effect';
import { inspect } from 'node:util';

const METHODS = ['debug', 'error', 'info', 'log', 'trace', 'warn'] as const;

/**
 * Everything printed through the console while the scope is open, which is where the assembly's Effect loggers write.
 * It is still printed. The returned effect reads what was captured so far.
 */
export const captureConsoleOutput = Effect.acquireRelease(
  Effect.sync(() => {
    const captured: string[] = [];
    const restore = METHODS.map((method) => {
      const original = console[method];
      console[method] = (...values: readonly unknown[]) => {
        captured.push(values.map((value) => inspect(value, { depth: 20 })).join(' '));
        original(...values);
      };
      return () => {
        console[method] = original;
      };
    });
    return { captured, restore };
  }),
  ({ restore }) =>
    Effect.sync(() => {
      for (const undo of restore) {
        undo();
      }
    }),
).pipe(Effect.map(({ captured }) => Effect.sync(() => captured.join('\n'))));
