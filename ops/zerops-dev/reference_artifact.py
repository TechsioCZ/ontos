"""Build the DEV reference app in a clean CI checkout. No deployment or runtime configuration."""
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import tempfile

APP = Path(__file__).resolve().parents[2] / 'app/apps/storefront-reference'
PACKAGE = '@app/storefront-reference'
ARCHIVE = 'reference.tar.gz'
MANIFEST = 'reference.json'
# The app's build script uses these public probes when no credentials are supplied.
ENV = {key: os.environ[key] for key in ('PATH', 'HOME')}
ENV.update(ONTOS_STOREFRONT_CLIENT_ID='build-canary-client-id',
           ONTOS_STOREFRONT_CLIENT_SECRET='build-canary-client-secret')


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def digest(stream):
    return hashlib.file_digest(stream, 'sha256').hexdigest()


def entries(directory):
    # Unlike glob, propagate unreadable directories rather than silently dropping files.
    for path in directory.iterdir():
        yield path
        if not path.is_symlink() and path.is_dir():
            yield from entries(path)


def link_modern_packages(app):
    # The generated entry imports app-tools-extensions' dependency. ndepe traces
    # physical packages, so restore their declared npm aliases before sealing.
    tools = app / 'node_modules/@modern-js/app-tools-extensions/package.json'
    server = '@modern-js/prod-server'
    pending = [(server, json.loads(tools.read_text())['dependencies'][server])]
    root = app / '.output'
    modules = root / 'node_modules'
    scope = modules / '@modern-js'
    for directory in (root, modules, modules / '@bleedingdev', scope):
        require(not directory.is_symlink(), 'linked package directory')
    scope.mkdir(exist_ok=True)
    resolved = {}
    while pending:
        alias, spec = pending.pop()
        require(re.fullmatch(r'@modern-js/[a-z0-9-]+', alias), 'invalid Modern alias')
        match = re.fullmatch(r'npm:(@bleedingdev/[a-z0-9-]+)@([0-9][a-zA-Z0-9.-]*)', spec)
        require(match, f'invalid alias declaration for {alias}')
        if alias in resolved:
            require(resolved[alias] == spec, f'conflicting versions for {alias}')
            continue
        resolved[alias] = spec
        name, version = match.groups()
        target = modules / name
        # This release exports only .d.ts files. ndepe correctly omits it;
        # recheck the export map before exempting any other release.
        if alias == '@modern-js/types':
            require(spec == 'npm:@bleedingdev/modern-js-types@3.11.3-ultramodern.18',
                    'unexpected Modern types dependency')
            if not target.is_symlink() and not target.exists():
                require(not (modules / alias).is_symlink() and not (modules / alias).exists(),
                        'unexpected Modern types link')
                continue
        manifest = target / 'package.json'
        require(not target.is_symlink() and not manifest.is_symlink() and manifest.is_file(),
                f'missing or linked {name}')
        package = json.loads(manifest.read_text())
        require(package.get('name') == name and package.get('version') == version, f'wrong {name}')
        link = modules / alias
        if link.is_symlink():
            require(str(link.readlink()) == os.path.relpath(target, scope), f'wrong link for {alias}')
        else:
            link.symlink_to(os.path.relpath(target, scope))
        pending.extend((key, value) for key, value in package.get('dependencies', {}).items()
                       if key.startswith('@modern-js/'))


def inventory(root):
    require(not root.is_symlink() and root.is_dir(), 'missing or linked .output')
    files = {}
    for path in entries(root):
        name = path.relative_to(root).as_posix()
        require(not re.search(r'[\\\x00-\x1f\x7f]', name) and not path.name.lower().startswith('.env')
                and path.suffix.lower() not in ('.node', '.pem', '.key') and path.name != '.npmrc',
                'unsafe output path')
        if path.is_symlink():
            target = path.readlink()
            require(name.startswith('node_modules/') and not target.is_absolute()
                    and not re.search(r'[\\\x00-\x1f\x7f]', str(target))
                    and path.resolve(strict=True).is_relative_to(root / 'node_modules')
                    and str(target) == os.path.relpath(path.resolve(), path.parent), 'unsafe link')
            files[name] = ('link', str(target))
        elif not path.is_dir():
            require(path.is_file(), 'special file')
            with path.open('rb') as stream:
                files[name] = ('file', digest(stream))
    for name in ('package.json', 'index.js', 'route.json', 'src/runtime/storefront-server-runtime.js',
                 'node_modules/@modern-js/prod-server/package.json'):
        path = root / name
        require(path.is_file() and path.stat().st_size, f'missing {name}')
    require(any(n.startswith('static/') and n.endswith('.js') and (root / n).stat().st_size
                for n in files), 'missing client assets')
    require(json.loads((root / 'route.json').read_text()).get('routes'), 'missing routes')
    package = json.loads((root / 'package.json').read_text())
    require(package.get('name') == PACKAGE + '-prod' and package.get('type') == 'module', 'wrong app')
    entry = (root / 'index.js').read_text()
    require("from '@modern-js/prod-server'" in entry and 'await createProdServer(' in entry
            and 'app.listen(' in entry, 'wrong entrypoint')
    subprocess.run(['node', '--check', 'index.js'], cwd=root, env=ENV, check=True)
    return files


def metadata(folder, revision):
    with (folder / ARCHIVE).open('rb') as stream:
        return dict(setup='dev-reference', package=PACKAGE, sourceRevision=revision,
                    entrypoint='node index.js', archiveSha256=digest(stream), nativeAddons=0)


def verify(folder, revision, expected):
    require(json.loads((folder / MANIFEST).read_text()) == metadata(folder, revision), 'wrong manifest')
    seen = {}
    with tarfile.open(folder / ARCHIVE, 'r:gz') as archive:
        for item in archive:
            require(item.name in expected and item.name not in seen, 'unexpected archive path')
            if item.issym():
                seen[item.name] = ('link', item.linkname)
            else:
                require(item.isfile(), 'unexpected archive member')
                with archive.extractfile(item) as stream:
                    seen[item.name] = ('file', digest(stream))
    require(seen == expected, 'archive differs from scanned output')


def package(app, destination, revision):
    root = app / '.output'
    files = inventory(root)
    subprocess.run(['node', APP / 'scripts/scan-client-bundle.mts'], cwd=app, env=ENV, check=True)
    require(not destination.exists() and not destination.is_symlink(), 'destination already exists')
    with tempfile.TemporaryDirectory(dir=destination.parent) as tmp:
        folder = Path(tmp)
        with tarfile.open(folder / ARCHIVE, 'w:gz') as archive:
            for name in sorted(files):
                info = archive.gettarinfo(str(root / name), arcname=name)
                info.mode &= 0o755
                if info.isfile():
                    with (root / name).open('rb') as stream:
                        archive.addfile(info, stream)
                else:
                    archive.addfile(info)
        (folder / MANIFEST).write_text(json.dumps(metadata(folder, revision), indent=2) + '\n')
        verify(folder, revision, files)
        folder.rename(destination)


if __name__ == '__main__':
    require(len(sys.argv) == 1, 'no arguments accepted')
    temp = Path(os.environ['RUNNER_TEMP'])
    require(temp.is_absolute() and temp.is_dir(), 'absolute RUNNER_TEMP required')
    revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=APP, text=True).strip()
    require(revision == os.environ['RELEASE_SHA'], 'wrong release checkout')
    require(json.loads((APP / 'package.json').read_text())['name'] == PACKAGE, 'wrong source app')
    require(not (APP / '.output').exists() and not (APP / '.output').is_symlink(), 'clean checkout required')
    subprocess.run(['pnpm', 'run', 'build'], cwd=APP, env=ENV, check=True)
    link_modern_packages(APP)
    package(APP, temp / 'dev-reference', revision)
