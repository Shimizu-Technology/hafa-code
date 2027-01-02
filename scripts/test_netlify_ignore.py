"""Netlify reads exit 0 as "skip this build" and anything else as "build it"."""
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parent.parent / 'web/scripts/netlify-ignore-build.sh'
SKIP, BUILD = 0, 1
MISSING = '1' * 40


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


if __name__ == '__main__':
    unittest.main()
