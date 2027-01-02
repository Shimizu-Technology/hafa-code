"""Netlify reads exit 0 as "skip this build" and anything else as "build it"."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT = REPO_ROOT / 'web/scripts/netlify-ignore-build.sh'
SKIP, BUILD = 0, 1
MISSING = '1' * 40
RUNTIME_PACKAGE = '@shimizu/hafa-runtime'


def find_local_runtime_resolutions(pkg_data, lock_data):
    """Return any local-path resolution of @shimizu/hafa-runtime in web manifests."""
    errors = []

    def is_local_specifier(spec):
        if not isinstance(spec, str):
            return False
        stripped = spec.strip()
        return (
            stripped.startswith(('file:', 'link:', 'workspace:', './', '../', '/', '~/'))
            or 'packages/runtime' in stripped
        )

    for section in ('dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides'):
        spec = (pkg_data.get(section) or {}).get(RUNTIME_PACKAGE)
        if spec is not None and is_local_specifier(spec):
            errors.append(f'web/package.json {section}[{RUNTIME_PACKAGE}] uses local path: {spec}')

    packages = lock_data.get('packages') or {}
    root_entry = packages.get('') or {}
    for section in ('dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'):
        spec = (root_entry.get(section) or {}).get(RUNTIME_PACKAGE)
        if spec is not None and is_local_specifier(spec):
            errors.append(f'web/package-lock.json packages[""].{section}[{RUNTIME_PACKAGE}] uses local path: {spec}')

    for pkg_key, entry in packages.items():
        if not isinstance(entry, dict):
            continue
        is_runtime_entry = (
            pkg_key == f'node_modules/{RUNTIME_PACKAGE}'
            or pkg_key.endswith(f'/node_modules/{RUNTIME_PACKAGE}')
            or entry.get('name') == RUNTIME_PACKAGE
        )
        if not is_runtime_entry:
            continue
        if entry.get('link') is True:
            errors.append(f'web/package-lock.json packages[{pkg_key!r}] links to a local path')
        resolved = entry.get('resolved')
        if is_local_specifier(resolved):
            errors.append(f'web/package-lock.json packages[{pkg_key!r}].resolved uses local path: {resolved}')
        if not pkg_key.startswith('node_modules/') and 'packages/runtime' in pkg_key:
            errors.append(f'web/package-lock.json packages[{pkg_key!r}] points to local packages/runtime')

    legacy_dep = (lock_data.get('dependencies') or {}).get(RUNTIME_PACKAGE)
    if isinstance(legacy_dep, dict):
        if is_local_specifier(legacy_dep.get('version')):
            errors.append(
                f'web/package-lock.json dependencies[{RUNTIME_PACKAGE}].version uses local path: {legacy_dep["version"]}'
            )
        if is_local_specifier(legacy_dep.get('resolved')):
            errors.append(
                f'web/package-lock.json dependencies[{RUNTIME_PACKAGE}].resolved uses local path: {legacy_dep["resolved"]}'
            )

    return errors


class NetlifyIgnoreTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name, 'repo')
        (self.root / 'web').mkdir(parents=True)
        self.git('init')
        self.git('config', 'user.name', 'Netlify filter test')
        self.git('config', 'user.email', 'ci@example.test')
        self.first = self.commit('web/src/App.tsx', 'web/src/App.test.tsx', 'web/e2e/go.spec.ts', 'api/app.rb')

    def git(self, *args):
        return subprocess.check_output(['git', *args], cwd=self.root, stderr=subprocess.DEVNULL).decode().strip()

    def commit(self, *paths):
        for path in paths:
            file = self.root / path
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(file.read_text() + 'changed\n' if file.exists() else f'{path}\n')
        self.git('add', '-A')
        self.git('commit', '-m', 'change')
        return self.git('rev-parse', 'HEAD')

    def check(self, expected, built, commit, context='production', cwd=None, **more):
        env = {k: v for k, v in os.environ.items() if k not in ('CONTEXT', 'CACHED_COMMIT_REF', 'COMMIT_REF')}
        given = {'CONTEXT': context, 'CACHED_COMMIT_REF': built, 'COMMIT_REF': commit, **more}
        env.update({k: v for k, v in given.items() if v is not None})
        result = subprocess.run(['bash', str(SCRIPT)], cwd=cwd or self.root / 'web', env=env, capture_output=True, text=True)
        self.assertEqual(result.returncode, expected, result.stdout + result.stderr)

    def test_skips_what_the_build_never_reads(self):
        for path in (
            'api/app.rb',
            'docs/CI.md',
            '.github/workflows/ci.yml',
            '.github/workflows/engine-release.yml',
            'packages/runtime/package.json',
            'packages/runtime/package-lock.json',
            'packages/runtime/src/index.ts',
            'packages/runtime/scripts/inspect-pack.mjs',
            'web/e2e/go.spec.ts',
            'web/playwright.config.ts',
        ):
            with self.subTest(path):
                built = self.git('rev-parse', 'HEAD')
                self.check(SKIP, built, self.commit(path))

    def test_skips_package_and_release_workflow_only_changes(self):
        built = self.git('rev-parse', 'HEAD')
        self.check(
            SKIP,
            built,
            self.commit(
                'packages/runtime/src/protocol.ts',
                'packages/runtime/package.json',
                '.github/workflows/engine-release.yml',
            ),
        )

    def test_builds_what_the_build_reads(self):
        for path in (
            'web/src/App.tsx', 'web/public/_headers', 'web/index.html', 'web/package-lock.json', 'web/vite.config.ts',
            'web/runtimes/go/go.mod', 'web/netlify.toml', 'web/scripts/netlify-ignore-build.sh', 'netlify.toml',
            'package.json', 'package-lock.json', 'packages/shared/index.ts',
            # `tsc -b` type-checks these with the app.
            'web/src/App.test.tsx', 'web/src/test/setup.ts',
        ):
            with self.subTest(path):
                built = self.git('rev-parse', 'HEAD')
                self.check(BUILD, built, self.commit(path))

    def test_builds_when_package_change_is_mixed_with_web_input(self):
        built = self.git('rev-parse', 'HEAD')
        self.check(BUILD, built, self.commit('packages/runtime/src/index.ts', 'web/src/App.tsx'))

    def test_builds_a_mix_of_tests_and_source(self):
        self.check(BUILD, self.first, self.commit('web/e2e/go.spec.ts', 'api/app.rb', 'web/src/App.tsx'))

    def test_builds_a_file_that_moves_out_of_the_browser_tests(self):
        (self.root / 'web/e2e/go.spec.ts').rename(self.root / 'web/src/go.ts')
        self.git('add', '-A')
        self.git('commit', '-m', 'move')
        self.check(BUILD, self.first, self.git('rev-parse', 'HEAD'))

    def test_builds_unbuilt_source_after_a_test_only_change(self):
        self.commit('web/src/App.tsx')
        self.check(BUILD, self.first, self.commit('web/e2e/go.spec.ts'))

    def test_builds_on_any_doubt(self):
        latest = self.commit('api/app.rb')
        self.check(SKIP, self.first, latest)
        self.check(BUILD, latest, latest)
        self.check(BUILD, MISSING, latest)
        self.check(BUILD, self.first, MISSING)
        self.check(BUILD, None, latest)
        self.check(BUILD, self.first, None)
        for context in ('deploy-preview', 'branch-deploy', 'something-new', None):
            self.check(BUILD, self.first, latest, context=context)
        self.check(BUILD, self.first, latest, cwd=self.root.parent)

    def test_builds_when_git_cannot_compare(self):
        latest = self.commit('api/app.rb')
        real = subprocess.check_output(['which', 'git'], text=True).strip()
        fake = self.root.parent / 'bin'
        fake.mkdir()
        (fake / 'git').write_text(f'#!/bin/sh\ncase " $* " in *" diff "*) exit 128;; esac\nexec "{real}" "$@"\n')
        (fake / 'git').chmod(0o755)
        self.check(BUILD, self.first, latest, PATH=f'{fake}:{os.environ["PATH"]}')


class RuntimeLocalPathGuardTest(unittest.TestCase):
    def test_web_manifests_do_not_resolve_runtime_via_local_path(self):
        web_pkg = json.loads((REPO_ROOT / 'web/package.json').read_text(encoding='utf-8'))
        web_lock = json.loads((REPO_ROOT / 'web/package-lock.json').read_text(encoding='utf-8'))
        self.assertEqual(find_local_runtime_resolutions(web_pkg, web_lock), [])

    def test_accepts_pinned_release_tarball_url(self):
        release_url = (
            'https://github.com/Shimizu-Technology/hafa-code/releases/download/'
            'engine-v0.1.0/shimizu-hafa-runtime-0.1.0.tgz'
        )
        pkg = {'dependencies': {RUNTIME_PACKAGE: release_url}}
        lock = {
            'packages': {
                '': {'dependencies': {RUNTIME_PACKAGE: release_url}},
                f'node_modules/{RUNTIME_PACKAGE}': {
                    'version': '0.1.0',
                    'resolved': release_url,
                    'integrity': 'sha512-example',
                },
            },
        }
        self.assertEqual(find_local_runtime_resolutions(pkg, lock), [])

    def test_rejects_local_path_in_web_package_json(self):
        for bad_spec in (
            'file:../packages/runtime',
            'link:../packages/runtime',
            'workspace:*',
            '../packages/runtime',
            './vendor/packages/runtime.tgz',
        ):
            with self.subTest(spec=bad_spec):
                errors = find_local_runtime_resolutions(
                    {'dependencies': {RUNTIME_PACKAGE: bad_spec}},
                    {'packages': {'': {}}},
                )
                self.assertTrue(errors, f'Expected failure for {bad_spec}')

    def test_rejects_local_path_in_web_package_lock(self):
        bad_locks = [
            {
                'packages': {
                    f'node_modules/{RUNTIME_PACKAGE}': {
                        'resolved': '../packages/runtime',
                        'link': True,
                    },
                    '../packages/runtime': {'name': RUNTIME_PACKAGE, 'version': '0.1.0'},
                },
            },
            {
                'packages': {
                    f'node_modules/{RUNTIME_PACKAGE}': {
                        'version': '0.1.0',
                        'resolved': 'file:../packages/runtime/shimizu-hafa-runtime-0.1.0.tgz',
                    },
                },
            },
            {
                'packages': {
                    '': {'dependencies': {RUNTIME_PACKAGE: 'file:../packages/runtime'}},
                },
            },
        ]
        for index, bad_lock in enumerate(bad_locks):
            with self.subTest(case=index):
                errors = find_local_runtime_resolutions({}, bad_lock)
                self.assertTrue(errors, f'Expected failure for lock case {index}')


if __name__ == '__main__':
    unittest.main()
