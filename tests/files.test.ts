import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { collectCandidateFiles, MAX_CANDIDATE_BYTES, readCandidateText } from '../src/utils/files.ts';

async function makeTree(files: string[]): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rbt-files-'));
    for (const file of files) {
        const absolute = path.join(root, file);
        await fs.mkdir(path.dirname(absolute), { recursive: true });
        await fs.writeFile(absolute, '// content\n', 'utf8');
    }
    return root;
}

function relativeSorted(root: string, files: string[]): string[] {
    return files.map((file) => path.relative(root, file).replace(/\\/g, '/')).sort();
}

describe('collectCandidateFiles', () => {
    it('collects Go and Python files and skips their dependency and cache directories', async () => {
        const root = await makeTree([
            'pkg/server_test.go', 'tests/test_app.py', 'notes.md',
            'vendor/dep/dep_test.go', 'venv/lib/test_x.py', 'pkg/__pycache__/test_app.py',
        ]);
        const { files } = await collectCandidateFiles(['.'], ['**/*'], [], root);
        assert.deepEqual(relativeSorted(root, files), ['pkg/server_test.go', 'tests/test_app.py']);
    });

    it('does not scan cwd for empty seeds and rejects unsupported glob seeds', async () => {
        const root = await makeTree(['tests/a.test.ts']);
        assert.deepEqual(await collectCandidateFiles([], ['**/*'], [], root), { files: [], truncated: false });
        await assert.rejects(collectCandidateFiles(['tests/*.test.ts'], ['**/*'], [], root), /use --include-file/);
    });

    it('ignores missing literal seeds when cwd contains glob metacharacters', async (t) => {
        const root = await makeTree(['project[1]/tests/a.test.ts']);
        t.after(() => fs.rm(root, { recursive: true, force: true }));
        const cwd = path.join(root, 'project[1]');

        const result = await collectCandidateFiles(['missing.ts', 'tests/a.test.ts'], ['**/*'], [], cwd);
        assert.deepEqual(relativeSorted(cwd, result.files), ['tests/a.test.ts']);
    });

    it('collects allowed source files from seed directories', async () => {
        const root = await makeTree([
            'tests/a.test.ts',
            'tests/nested/b.spec.tsx',
            'tests/readme.md',
            'src/c.ts',
        ]);

        const result = await collectCandidateFiles(['tests'], ['**/*'], [], root);
        assert.deepEqual(relativeSorted(root, result.files), ['tests/a.test.ts', 'tests/nested/b.spec.tsx']);
        assert.equal(result.truncated, false);
    });

    it('skips well-known build and dependency directories', async () => {
        const root = await makeTree([
            'node_modules/pkg/index.ts',
            'dist/out.ts',
            '.git/hook.ts',
            'tests/a.test.ts',
        ]);

        const result = await collectCandidateFiles(['.'], ['**/*'], [], root);
        assert.deepEqual(relativeSorted(root, result.files), ['tests/a.test.ts']);
    });

    it('applies include and exclude patterns', async () => {
        const root = await makeTree([
            'tests/a.test.ts',
            'tests/b.test.ts',
            'tests/helper.ts',
        ]);

        const result = await collectCandidateFiles(['tests'], ['**/*.test.ts'], ['**/b.test.ts'], root);
        assert.deepEqual(relativeSorted(root, result.files), ['tests/a.test.ts']);
    });

    it('accepts individual files as seeds and ignores missing seeds', async () => {
        const root = await makeTree(['tests/a.test.ts']);

        const result = await collectCandidateFiles(
            ['tests/a.test.ts', 'does-not-exist'],
            ['**/*'],
            [],
            root
        );
        assert.deepEqual(relativeSorted(root, result.files), ['tests/a.test.ts']);
    });

    it('deduplicates files reachable through multiple seeds', async () => {
        const root = await makeTree(['tests/a.test.ts']);

        const result = await collectCandidateFiles(
            ['tests', 'tests/a.test.ts'],
            ['**/*'],
            [],
            root
        );
        assert.equal(result.files.length, 1);
    });

    it('skips candidate files too large to profile, with a warning', async (t) => {
        const root = await makeTree(['tests/small.spec.ts']);
        const large = path.join(root, 'tests/large.spec.ts');
        await fs.writeFile(large, 'x'.repeat(MAX_CANDIDATE_BYTES + 1));
        const warn = t.mock.method(console, 'warn', () => {});

        assert.equal(await readCandidateText(large), undefined);
        assert.match(String(warn.mock.calls[0]?.arguments[0]), /skipped .*large\.spec\.ts/);
        assert.equal(typeof await readCandidateText(path.join(root, 'tests/small.spec.ts')), 'string');
    });
});
