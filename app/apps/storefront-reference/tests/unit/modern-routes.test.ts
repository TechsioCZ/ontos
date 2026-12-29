import { NodeServices } from '@effect/platform-node';
import { Effect, FileSystem, Path, Stream } from 'effect';
import { expect, it } from 'effect-rstest';
import { ChildProcess, ChildProcessSpawner } from 'effect/process';
import { fileURLToPath } from 'node:url';

const APPLICATION = fileURLToPath(new URL('../../', import.meta.url));

/** Loads a copy of the route statement, as the framework does, and says whether the route's file is where it says. */
const PROBE = `
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const { default: routes } = await import(pathToFileURL(process.argv[1]).href);
const [root] = routes({ $: (file) => ({ file }) }, [{}]);
process.stdout.write(String(root.children.length === 2 && root.children.every(({ file }) => existsSync(file))));
`;

// final review minor 6: a URL's path is percent-encoded, so it is no file path under a directory named with a space
it.layer(NodeServices.layer)((suite) => {
  suite.effect(
    'states the address and the B2B product routes by a file path a checkout under a space or an accent keeps',
    () =>
      Effect.gen(function* spaced() {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const checkout = path.join(yield* fs.makeTempDirectoryScoped(), 'a checkout é');
        const statement = path.join(checkout, 'src', 'modern.routes.ts');
        yield* fs.makeDirectory(path.join(checkout, 'src', 'routes'), { recursive: true });
        yield* fs.symlink(path.join(APPLICATION, 'node_modules'), path.join(checkout, 'node_modules'));
        yield* fs.copyFile(path.join(APPLICATION, 'src', 'modern.routes.ts'), statement);
        yield* fs.writeFileString(path.join(checkout, 'package.json'), '{"type":"module"}');
        yield* fs.writeFileString(path.join(checkout, 'src', 'routes', 'address.tsx'), '');
        yield* fs.writeFileString(path.join(checkout, 'src', 'routes', 'b2b-product.tsx'), '');
        const found = yield* spawner
          .spawn(ChildProcess.make('node', ['--input-type=module', '-e', PROBE, statement], { stderr: 'inherit' }))
          .pipe(Effect.flatMap((handle) => Stream.mkString(Stream.decodeText(handle.stdout))));
        expect(found).toBe('true');
      }),
  );
});
