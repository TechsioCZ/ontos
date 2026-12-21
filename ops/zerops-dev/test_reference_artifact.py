import json
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest

import reference_artifact as artifact


class ReferenceArtifact(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix='reference fixture ')
        self.addCleanup(temp.cleanup)
        self.app = Path(temp.name).resolve()
        self.out = self.app / '.output'
        self.dest = self.app / 'artifact'
        self.revision = 'a' * 40
        self.write('package.json', '{"name":"@app/storefront-reference-prod","type":"module"}')
        self.write('index.js', "import { createProdServer } from '@modern-js/prod-server';\n"
                   'const app = await createProdServer({}); app.listen({port: 8080});')
        self.write('node_modules/@modern-js/prod-server/package.json', '{}')
        self.write('src/runtime/storefront-server-runtime.js', 'export {};')
        self.write('route.json', '{"routes":[{"path":"/"}]}')
        self.write('static/path with spaces/client.js', 'console.log(1)')

    def write(self, name, content):
        path = self.out / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)

    def pack(self):
        artifact.package(self.app, self.dest, self.revision)

    def test_round_trip_and_tampering(self):
        (self.out / 'node_modules/alias').symlink_to('@modern-js/prod-server')
        self.pack()
        files = artifact.inventory(self.out)
        with tarfile.open(self.dest / artifact.ARCHIVE) as archive:
            self.assertEqual(archive.getnames(), sorted(files))
            self.assertTrue(archive.getmember('index.js').isfile())
            self.assertTrue(archive.getmember('node_modules/alias').issym())
        with self.assertRaisesRegex(ValueError, 'manifest'):
            artifact.verify(self.dest, 'b' * 40, files)
        with tarfile.open(self.dest / artifact.ARCHIVE, 'w:gz') as archive:
            archive.addfile(tarfile.TarInfo('../index.js'))
        with self.assertRaisesRegex(ValueError, 'manifest'):
            artifact.verify(self.dest, self.revision, files)
        (self.dest / artifact.MANIFEST).write_text(json.dumps(artifact.metadata(self.dest, self.revision)))
        with self.assertRaisesRegex(ValueError, 'archive path'):
            artifact.verify(self.dest, self.revision, files)

    def test_traced_npm_aliases(self):
        modules = self.out / 'node_modules'
        server = modules / '@modern-js/prod-server'
        physical = modules / '@bleedingdev/modern-js-prod-server'
        physical.parent.mkdir()
        server.rename(physical)
        version = '3.11.3-ultramodern.18'
        tools = self.app / 'node_modules/@modern-js/app-tools-extensions'
        tools.mkdir(parents=True)
        (tools / 'package.json').write_text(json.dumps({'dependencies': {
            '@modern-js/prod-server': f'npm:@bleedingdev/modern-js-prod-server@{version}'}}))
        (physical / 'package.json').write_text(json.dumps({
            'name': '@bleedingdev/modern-js-prod-server', 'version': version,
            'dependencies': {'@modern-js/utils': f'npm:@bleedingdev/modern-js-utils@{version}'}}))
        utils = modules / '@bleedingdev/modern-js-utils/package.json'
        with self.assertRaisesRegex(ValueError, 'missing or linked'):
            artifact.link_modern_packages(self.app)
        utils.parent.mkdir()
        utils.symlink_to(tools / 'package.json')
        with self.assertRaisesRegex(ValueError, 'missing or linked'):
            artifact.link_modern_packages(self.app)
        utils.unlink()
        utils.write_text(json.dumps({'name': '@bleedingdev/modern-js-utils', 'version': '1.0.0'}))
        with self.assertRaisesRegex(ValueError, 'wrong @bleedingdev'):
            artifact.link_modern_packages(self.app)
        types = modules / '@modern-js/types'
        for spec in ('npm:@bleedingdev/modern-js-types@1.0.0',
                     f'npm:@bleedingdev/modern-js-utils@{version}',
                     f'npm:@bleedingdev/modern-js-types@{version}'):
            utils.write_text(json.dumps({
                'name': '@bleedingdev/modern-js-utils', 'version': version,
                'dependencies': {'@modern-js/types': spec}}))
            if spec == f'npm:@bleedingdev/modern-js-types@{version}':
                types.symlink_to(tools)
            with self.assertRaisesRegex(ValueError, 'unexpected Modern types'):
                artifact.link_modern_packages(self.app)
        types.unlink()
        installed = tools.parent / 'types'
        installed.mkdir()
        (installed / '.npmrc').write_text('not for export')
        self.write('node_modules/@bleedingdev/modern-js-unrelated/package.json', '{}')
        artifact.link_modern_packages(self.app)
        self.pack()
        with tarfile.open(self.dest / artifact.ARCHIVE) as archive:
            self.assertFalse(any('types' in name or '.pnpm' in name or '.npmrc' in name
                                 for name in archive.getnames()))
            for name in ('prod-server', 'utils'):
                item = archive.getmember(f'node_modules/@modern-js/{name}')
                self.assertTrue(item.issym())
                self.assertEqual(item.linkname, f'../@bleedingdev/modern-js-{name}')
            self.assertNotIn('node_modules/@modern-js/unrelated', archive.getnames())

    def test_missing_and_wrong_build(self):
        for name in ('index.js', 'package.json', 'route.json', 'static/path with spaces/client.js',
                     'src/runtime/storefront-server-runtime.js', 'node_modules/@modern-js/prod-server/package.json'):
            with self.subTest(name=name):
                path = self.out / name
                original = path.read_text()
                path.unlink()
                with self.assertRaises(ValueError):
                    self.pack()
                path.write_text(original)
        self.write('index.js', 'console.log(1)')
        with self.assertRaisesRegex(ValueError, 'entrypoint'):
            self.pack()
        self.write('package.json', '{"name":"n1-storefront","type":"module"}')
        with self.assertRaisesRegex(ValueError, 'wrong app'):
            self.pack()

    def test_unsafe_files(self):
        for name in ('native.node', 'private.key', 'bad\\name', 'bad\nname'):
            self.write(name, 'fixture')
            with self.assertRaisesRegex(ValueError, 'unsafe'):
                self.pack()
            (self.out / name).unlink()
        for target in ('../../', self.app, '../index.js'):
            link = self.out / 'node_modules/link'
            link.symlink_to(target)
            with self.assertRaisesRegex(ValueError, 'unsafe link'):
                self.pack()
            link.unlink()

    def test_real_scanner_rejects_leaked_public_assets_before_publish(self):
        self.write('html/index.html', 'build-canary-client-secret')
        self.write('static/client.map', 'ONTOS_STOREFRONT_CLIENT_SECRET')
        with self.assertRaises(subprocess.CalledProcessError) as failure:
            self.pack()
        self.assertEqual(Path(failure.exception.cmd[1]).name, 'scan-client-bundle.mts')
        self.assertFalse(self.dest.exists())
