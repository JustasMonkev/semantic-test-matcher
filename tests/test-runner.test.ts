import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { detectTestCommand, runSelectedTests } from '../src/services/test-runner.ts';
import { quoteShellArgument } from '../src/utils/shell.ts';

describe('selected test execution', () => {
    let root: string;
    let command: string;

    beforeEach(async () => {
        root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'rbt-runner-')));
        await fs.writeFile(path.join(root, 'runner script.mjs'), [
            "import fs from 'node:fs';",
            "fs.writeFileSync('args.json', JSON.stringify(process.argv.slice(2)));",
            "process.exitCode = Number(process.env.RBT_FIXTURE_EXIT ?? 0);",
        ].join('\n'));
        command = `"${process.execPath}" "runner script.mjs"`;
    });

    afterEach(async () => {
        delete process.env.RBT_FIXTURE_EXIT;
        await fs.rm(root, { recursive: true, force: true });
    });

    it('appends deduplicated paths as separate arguments and does not evaluate shell syntax', async () => {
        const files = ['tests/a b.test.ts', 'tests/$(touch injected).test.ts', 'tests/a b.test.ts', '-option.test.ts'];
        const status = await runSelectedTests(`${command} --flag 'two words' ""`, files, root);
        assert.equal(status, 0);
        assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'args.json'), 'utf8')), [
            '--flag', 'two words', '', path.join(root, files[0]), path.join(root, files[1]), path.join(root, files[3]),
        ]);
        await assert.rejects(fs.stat(path.join(root, 'injected')), { code: 'ENOENT' });
    });

    it('preserves a failing runner exit status and removes signal listeners', async () => {
        process.env.RBT_FIXTURE_EXIT = '7';
        const interrupts = process.listenerCount('SIGINT');
        const terminations = process.listenerCount('SIGTERM');
        assert.equal(await runSelectedTests(command, ['tests/price.test.ts'], root), 7);
        assert.equal(process.listenerCount('SIGINT'), interrupts);
        assert.equal(process.listenerCount('SIGTERM'), terminations);
    });

    it('does not pass the Jev API key to the test runner', async () => {
        await fs.writeFile(path.join(root, 'env.mjs'), [
            "import fs from 'node:fs';",
            "fs.writeFileSync('env.json', JSON.stringify({ key: process.env.TYPESAFE_API_KEY ?? null, lowerKey: process.env.typesafe_api_key ?? null, path: Boolean(process.env.PATH) }));",
        ].join('\n'));
        const savedKey = process.env.TYPESAFE_API_KEY;
        process.env.TYPESAFE_API_KEY = 'secret-key';
        // Windows matches environment names case-insensitively, so every spelling is dropped.
        process.env.typesafe_api_key = 'secret-key';
        try {
            assert.equal(await runSelectedTests(`"${process.execPath}" env.mjs`, ['tests/price.test.ts'], root), 0);
        } finally {
            if (savedKey === undefined) delete process.env.TYPESAFE_API_KEY;
            else process.env.TYPESAFE_API_KEY = savedKey;
            delete process.env.typesafe_api_key;
        }
        assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'env.json'), 'utf8')), { key: null, lowerKey: null, path: true });
        assert.equal(process.env.TYPESAFE_API_KEY, savedKey);
    });

    it('removes canonical and alias provider keys case-insensitively without changing parent credentials', async () => {
        const names = ['OPENAI_API_KEY', 'openai_api_key', 'OPEN_AI', 'open_ai', 'JEF', 'jef'];
        const saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
        await fs.writeFile(path.join(root, 'provider-env.mjs'), [
            "import fs from 'node:fs';",
            `const names = ${JSON.stringify(names)};`,
            "fs.writeFileSync('provider-env.json', JSON.stringify(names.map(name => process.env[name] ?? null)));",
        ].join('\n'));
        for (const name of names) process.env[name] = 'fixture-secret';
        try {
            assert.equal(await runSelectedTests(`"${process.execPath}" provider-env.mjs`, ['tests/price.test.ts'], root), 0);
            assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'provider-env.json'), 'utf8')), names.map(() => null));
            assert.ok(names.every(name => process.env[name] === 'fixture-secret'));
        } finally {
            for (const name of names) {
                if (saved[name] === undefined) delete process.env[name];
                else process.env[name] = saved[name];
            }
        }
    });

    it('never launches a command with an empty selection', async () => {
        assert.equal(await runSelectedTests(command, [], root), 0);
        await assert.rejects(fs.stat(path.join(root, 'args.json')), { code: 'ENOENT' });
    });

    it('rejects invalid commands and missing executables', async () => {
        for (const invalid of ['', '""', '"unterminated']) {
            await assert.rejects(runSelectedTests(invalid, ['tests/price.test.ts'], root));
        }
        await assert.rejects(runSelectedTests('rbt-nonexistent-test-executable', ['tests/price.test.ts'], root), { code: 'ENOENT' });
    });

    it('gives go test package directories relative to the module root instead of test files', async t => {
        const bin = path.join(root, 'bin');
        await fs.mkdir(bin);
        await fs.writeFile(path.join(bin, 'go'), `#!/bin/sh\nexec "${process.execPath}" "${path.join(root, 'runner script.mjs')}" "$@"\n`, { mode: 0o755 });
        const savedPath = process.env.PATH;
        process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
        t.after(() => { process.env.PATH = savedPath; });
        const files = ['pkg/a_test.go', 'pkg/b_test.go', 'root_test.go', 'internal/db/c_test.go'];
        assert.equal(await runSelectedTests('go test -count=1', files, root), 0);
        assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'args.json'), 'utf8')), [
            'test', '-count=1', './pkg', '.', './internal/db',
        ]);
    });

    it('reports signal termination as a nonzero exit', async () => {
        await fs.writeFile(path.join(root, 'signal.mjs'), "process.kill(process.pid, 'SIGTERM');");
        const status = await runSelectedTests(`"${process.execPath}" signal.mjs`, ['test.ts'], root);
        assert.equal(status, 128 + os.constants.signals.SIGTERM);
    });
});

describe('test command detection', () => {
    let root: string;

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), 'rbt-detect-'));
    });

    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
    });

    const detect = async (manifest: {
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
    }) => {
        await fs.writeFile(path.join(root, 'package.json'), JSON.stringify(manifest));
        return detectTestCommand(root);
    };

    it('reuses the test script, keeping its flags', async () => {
        assert.equal(await detect({ scripts: { test: 'vitest run' } }), 'npx vitest run');
        assert.equal(await detect({ scripts: { test: 'jest --ci' } }), 'npx jest --ci');
        assert.equal(
            await detect({ scripts: { test: 'playwright test --config=tests/library/playwright.config.ts' } }),
            'npx playwright test --config=tests/library/playwright.config.ts'
        );
    });

    it('runs Vitest once instead of starting watch mode', async () => {
        assert.equal(await detect({ scripts: { test: 'vitest' } }), 'npx vitest run');
        assert.equal(await detect({ scripts: { test: 'vitest --coverage' } }), 'npx vitest run --coverage');
    });

    it('prefers the test script over installed runners', async () => {
        assert.equal(
            await detect({ scripts: { test: 'vitest run' }, dependencies: { playwright: '1' }, devDependencies: { jest: '1' } }),
            'npx vitest run'
        );
    });

    it('falls back to an installed runner when the script cannot take file arguments', async () => {
        assert.equal(await detect({ scripts: { test: 'tsc && vitest run' }, devDependencies: { vitest: '1' } }), 'npx vitest run');
        assert.equal(await detect({ devDependencies: { '@playwright/test': '1' } }), 'npx playwright test');
        assert.equal(await detect({ devDependencies: { mocha: '1' } }), 'npx mocha');
    });

    it('keeps option values given as separate words', async () => {
        assert.equal(await detect({ scripts: { test: 'jest --config jest.integration.js --ci' } }), 'npx jest --config jest.integration.js --ci');
        assert.equal(await detect({ scripts: { test: 'playwright test --project chromium' } }), 'npx playwright test --project chromium');
        assert.equal(await detect({ scripts: { test: 'mocha -r ts-node/register --timeout 5000' } }), 'npx mocha -r ts-node/register --timeout 5000');
    });

    it('does not reuse a script that already selects test paths', async () => {
        assert.equal(await detect({ scripts: { test: "mocha 'tests/**/*.test.js'" }, devDependencies: { mocha: '1' } }), 'npx mocha');
        assert.equal(await detect({ scripts: { test: 'jest tests' }, devDependencies: { jest: '1' } }), 'npx jest');
        assert.equal(
            await detect({ scripts: { test: 'playwright test tests/e2e' }, devDependencies: { '@playwright/test': '1' } }),
            'npx playwright test'
        );
        assert.equal(await detect({ scripts: { test: 'vitest run src' } }), undefined);
        assert.equal(await detect({ scripts: { test: 'jest --ci tests' }, devDependencies: { jest: '1' } }), 'npx jest');
        assert.equal(await detect({ scripts: { test: "mocha --spec 'tests/**'" }, devDependencies: { mocha: '1' } }), 'npx mocha');
    });

    it('suggests go test or pytest for Go or Python selections, ahead of package.json', async () => {
        await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ devDependencies: { vitest: '1' } }));
        await fs.writeFile(path.join(root, 'go.mod'), 'module example.com/shop\n');
        await fs.writeFile(path.join(root, 'conftest.py'), '');
        assert.equal(await detectTestCommand(root, ['pkg/a_test.go', 'pkg/b_test.go']), 'go test');
        assert.equal(await detectTestCommand(root, ['tests/test_a.py']), 'python -m pytest');
        assert.equal(await detectTestCommand(root, ['tests/a.test.ts']), 'npx vitest run');
        assert.equal(await detectTestCommand(root, ['pkg/a_test.go', 'tests/test_a.py']), undefined);
        assert.equal(await detectTestCommand(root, ['pkg/a_test.go', 'tests/a.test.ts']), undefined);
        assert.equal(await detectTestCommand(root, ['tests/test_a.py', 'tests/a.test.ts']), undefined);
        await fs.rm(path.join(root, 'go.mod'));
        await fs.rm(path.join(root, 'conftest.py'));
        assert.equal(await detectTestCommand(root, ['pkg/a_test.go']), undefined);
        assert.equal(await detectTestCommand(root, ['tests/test_a.py']), undefined);
    });

    it('gives no guess when the runner is unknown or package.json is missing or invalid', async () => {
        assert.equal(await detect({ scripts: { test: 'node --test "tests/**/*.test.ts"' } }), undefined);
        assert.equal(await detect({ scripts: { test: 'vitest run $FILTER' } }), undefined);
        await fs.writeFile(path.join(root, 'package.json'), '{');
        assert.equal(await detectTestCommand(root), undefined);
        await fs.rm(path.join(root, 'package.json'));
        assert.equal(await detectTestCommand(root), undefined);
    });
});

describe('quoteShellArgument', () => {
    it('leaves plain paths alone and quotes anything a shell would interpret', () => {
        assert.equal(quoteShellArgument('tests/a-b_c.test.ts'), 'tests/a-b_c.test.ts');
        assert.equal(quoteShellArgument('tests/a b.test.ts'), "'tests/a b.test.ts'");
        assert.equal(quoteShellArgument('tests/$(touch x).ts'), "'tests/$(touch x).ts'");
        assert.equal(quoteShellArgument("tests/it's.ts"), "'tests/it'\\''s.ts'");
    });
});
