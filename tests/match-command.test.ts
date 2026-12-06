import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Command } from 'commander';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerMatchCommand } from '../src/commands/match.ts';

interface MatchOutput {
    ranker: string;
    cacheEntries?: number;
    requestedRanker?: string;
    effectiveRanker?: string;
    rankerAttempts?: Array<{ ranker: string; status: string; reason?: string }>;
    modelScorer?: { provider: string; requests: number; cacheHits: number };
    rankerFallback?: string;
    selectionPolicy?: string;
    selectionEvidence?: { importOnlyCount?: number };
    selectionFallback?: string;
    selectionLimit?: number | null;
    eligibleCount?: number;
    selectionTruncated?: boolean;
    eligibilityPolicy?: string;
    eligibilityReason?: string;
    selectionMethod?: string;
    selectionObjective?: { metric: string; value: number; tokenLimit: number };
    selectionWarning?: string;
    model?: string;
    jev?: { requests: number; cacheHits: number; models: string[] };
    results: Array<{
        file: string;
        score: number;
        structuralScore: number;
        anchorScore: number;
        modelScore?: number;
        jevScore?: number;
        explanation?: { importChain?: string[]; source: string; scoreBasis: string; exportImportTokens: string[]; phraseTokens: string[] };
    }>;
}

describe('match command rankers', () => {
    let cwd: string;
    let savedKey: string | undefined;
    let savedProviderEnv: Record<string, string | undefined>;
    const originalFetch = globalThis.fetch;

    beforeEach(async () => {
        cwd = process.cwd();
        savedKey = process.env.TYPESAFE_API_KEY;
        delete process.env.TYPESAFE_API_KEY;
        savedProviderEnv = {};
        for (const name of ['OPENAI_API_KEY', 'OPEN_AI', 'JEF', 'RBT_RANKER', 'RBT_FALLBACK_RANKER']) {
            savedProviderEnv[name] = process.env[name];
            delete process.env[name];
        }

        const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rbt-match-'));
        await fs.mkdir(path.join(root, 'src'));
        await fs.mkdir(path.join(root, 'tests'));
        await fs.writeFile(path.join(root, 'src/price.ts'), 'export function applyDiscount(total: number) { return total * 0.9; }');
        await fs.writeFile(
            path.join(root, 'tests/price.test.ts'),
            "import { applyDiscount } from '../src/price'; test('applies the discount', () => applyDiscount(10));"
        );
        await fs.writeFile(path.join(root, 'tests/socket.test.ts'), "test('reconnects after a timeout', () => {});");
        process.chdir(root);
    });

    afterEach(() => {
        process.chdir(cwd);
        globalThis.fetch = originalFetch;
        if (savedKey === undefined) delete process.env.TYPESAFE_API_KEY;
        else process.env.TYPESAFE_API_KEY = savedKey;
        for (const [name, value] of Object.entries(savedProviderEnv)) {
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
    });

    const runMatch = (...args: string[]) => runMatchOn('src/price.ts', ...args);
    const execFileAsync = promisify(execFile);

    async function runCli(...args: string[]): Promise<{ lines: string[]; warnings: string[] }> {
        const lines: string[] = [];
        const warnings: string[] = [];
        const originalLog = console.log;
        const originalWarn = console.warn;
        console.log = (value?: unknown) => lines.push(String(value));
        console.warn = (value?: unknown) => warnings.push(String(value));
        try {
            const program = new Command();
            registerMatchCommand(program);
            await program.parseAsync(['match', '--candidates', 'tests', '--cache-dir', '.cache', ...args], { from: 'user' });
        } finally {
            console.log = originalLog;
            console.warn = originalWarn;
        }
        return { lines, warnings };
    }

    async function runMatchOn(file: string, ...args: string[]): Promise<{ output: MatchOutput; warnings: string[] }> {
        const { lines, warnings } = await runCli(file, '--json', ...args);
        // SAFETY: --json makes the command's last log line its serialized result.
        return { output: JSON.parse(lines[lines.length - 1]) as MatchOutput, warnings };
    }

    it('only reads the provider cache for its entry count when JSON will display it', async t => {
        await fs.mkdir('.cache');
        await fs.writeFile('.cache/jev.json', JSON.stringify({ previous: { model: 'jev-1.13.0', noul: 0.9 } }));
        const read = t.mock.method(fs, 'readFile');
        const cacheReads = () => read.mock.calls.filter(call => path.basename(String(call.arguments[0])) === 'jev.json');

        const flags = ['src/price.ts', '--ranker', 'heuristics'];
        await runCli(...flags, '--paths-only');
        await runCli(...flags);
        assert.equal(cacheReads().length, 0);

        const { lines } = await runCli(...flags, '--json');
        assert.equal(JSON.parse(lines[lines.length - 1]).cacheEntries, 1);
        assert.equal(cacheReads().length, 1);
    });

    it('retains the test of a transitive importer without confusing same-named modules or overriding score limits', async () => {
        await fs.mkdir('src/billing');
        await fs.mkdir('src/shipping');
        const changed = 'src/billing/ceiling.mjs';
        await fs.writeFile(changed, 'export const ceiling = price => Math.min(100, price);');
        await fs.writeFile('src/shipping/ceiling.mjs', 'export const ceiling = price => Math.min(50, price);');
        await fs.writeFile('src/checkout.mjs', "export { ceiling as total } from './billing/ceiling.mjs';");
        const imports = "import test from 'node:test'; import assert from 'node:assert/strict';\n";
        await fs.writeFile('tests/order.test.mjs', imports
            + "import {total} from '../src/checkout.mjs'; test('large order',()=>assert.equal(total(150),100));");
        await fs.writeFile('tests/shipping.test.mjs', imports
            + "import {ceiling} from '../src/shipping/ceiling.mjs'; test('shipping ceiling',()=>assert.equal(ceiling(150),50));");
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        const run = (file: string) => promisify(execFile)(process.execPath, ['--test', file], { env });
        await run('tests/order.test.mjs');
        await fs.writeFile(changed, 'export const ceiling = price => Math.max(100, price);');
        await assert.rejects(run('tests/order.test.mjs'), { code: 1 });
        await run('tests/shipping.test.mjs');
        const match = (...flags: string[]) => runMatchOn(changed, '--ranker', 'heuristics', ...flags);

        const all = (await match('--explain')).output;
        const order = all.results.find(row => row.file === 'tests/order.test.mjs');
        assert.ok(order);
        assert.deepEqual(order.explanation?.importChain, ['tests/order.test.mjs', 'src/checkout.mjs', changed]);
        const shipping = all.results.find(row => row.file === 'tests/shipping.test.mjs');
        assert.ok(shipping && shipping.score > order.score);
        assert.equal(shipping.explanation?.importChain, undefined);
        assert.equal(all.selectionEvidence?.importOnlyCount, 1);
        const capped = (await match('--top-k', '1')).output;
        assert.equal(capped.results[0].file, shipping.file);
        assert.equal(capped.selectionTruncated, true);
        const filtered = (await match('--min-score', '0.1')).output;
        assert.ok(!filtered.results.some(row => row.file === order.file));
        assert.ok(!(await match()).output.results.some(row => row.explanation));
    });

    it('collects import evidence for Go and Python changes', async () => {
        await fs.mkdir('pkg');
        await fs.mkdir('app');
        await fs.writeFile('pkg/limit.go', 'package pkg\n\nfunc Ceiling(price int) int { return min(price, 100) }\n');
        await fs.writeFile('tests/order_test.go', 'package tests\n\nfunc TestOrder(t *testing.T) {}\n');
        await fs.writeFile('pkg/limit_test.go', 'package pkg\n\nfunc TestLarge(t *testing.T) {}\n');
        await fs.writeFile('app/limit.py', 'def ceiling(price):\n    return min(price, 100)\n');
        await fs.writeFile('tests/test_order.py', 'from app import limit\n\ndef test_large():\n    pass\n');
        const chains = async (changed: string) => {
            const { output } = await runMatchOn(changed, '--candidates', 'pkg', '--ranker', 'heuristics', '--explain');
            return output.results.filter(row => row.explanation?.importChain).map(row => row.explanation?.importChain);
        };
        assert.deepEqual(await chains('pkg/limit.go'), [['pkg/limit_test.go', 'pkg/limit.go']]);
        assert.deepEqual(await chains('app/limit.py'), [['tests/test_order.py', 'app/limit.py']]);
    });

    it('keeps a changed file given after a candidate option', async () => {
        const { lines } = await runCli('--candidates', 'tests', 'src/price.ts', '--ranker', 'heuristics', '--json');
        // SAFETY: --json makes the command's last log line its serialized result.
        const output = JSON.parse(lines[lines.length - 1]) as MatchOutput & { file: string };

        assert.equal(output.file, path.join('src', 'price.ts'));
    });

    it('ranks literal Node subtests by the declarations the runner actually executes', async () => {
        const cases = [
            ['mjs', "import test from 'node:test'; test('parent', async t => {",
                "  const run = ({t: value}) => t.test('ledger');", "  await run({t: 1});", "});"],
            ['mjs', "import test from 'node:test'; test('parent', async t => { await t", "  .test('ledger'); });"],
            ['mjs', "import test from 'node:test'; test(async t => { await t.test('ledger'); });"],
            ['mjs', "import test from 'node:test'; test({ concurrency: 1 }, async t => { await t.test('ledger'); });"],
            ['mjs', "import test from 'node:test'; test(`handles\nledger`, () => {});"],
            ['mjs', "import * as runner from 'node:test'; runner.test('ledger', () => {});"],
            ['mjs', "import * as runner from 'node:test'; runner.test('parent', async t => { await t.test('ledger'); });"],
            ['mjs', "import { test as check } from 'node:test'; check('parent', async t => { await t.test('ledger'); });"],
            ['mjs', "import { it as check } from 'node:test'; check('ledger', () => {});"],
            ['cjs', "const test = require('node:test').test; test('parent', async t => { await t.test('ledger'); });"],
            ['mjs', "import test from 'node:test'; test('parent', async t => { await t?.test('ledger'); });"],
            ['mts', "import test from 'node:test'; test('parent', async t => { await t!.test('ledger'); });"],
            ['mts', "import test, { type TestContext } from 'node:test';",
                "test('parent', async function(this: TestContext, t: TestContext) { await t.test('ledger'); });"],
        ];
        await fs.writeFile('src/module.ts', 'export const ledger = 1;');
        await fs.writeFile('tests/rule.test.mjs', "import test from 'node:test'; test('parent', () => /x/.test('ledger'));");
        const runnerEnv = { ...process.env };
        delete runnerEnv.NODE_TEST_CONTEXT; // Start an independent runner, not a worker of this test.
        for (const [ext, ...lines] of cases) {
            const file = `tests/subtest.test.${ext}`;
            await fs.writeFile(file, lines.join('\n'));
            const { stdout } = await execFileAsync(
                process.execPath, ['--experimental-strip-types', '--test', '--test-reporter=tap', file], { env: runnerEnv }
            );
            assert.match(stdout, /ok \d+ - .*ledger/);

            const { output } = await runMatchOn('src/module.ts', '--ranker', 'heuristics', '--top-k', '1');
            assert.equal(output.results[0]?.file, file, lines.join('\n'));
            assert.ok(output.results[0].anchorScore > 0);
            await fs.unlink(file);
        }
    });

    it('adds bounded scoring examples only on request, without changing the selection', async () => {
        await fs.writeFile('tests/price.test.ts',
            "import { applyDiscount as discount } from '../src/price'; test('applies the discount', () => discount(10));");
        const flags = ['--ranker', 'heuristics', '--selection-policy', 'conservative'];
        const plain = await runMatch(...flags);
        const explained = await runMatch(...flags, '--explain');
        const withoutExplanations = explained.output.results.map(({ explanation, ...match }) => match);
        assert.deepEqual(withoutExplanations, plain.output.results);
        const [price, socket] = explained.output.results.map(result => result.explanation);
        assert.equal(price?.source, 'src/price.ts');
        assert.equal(price.scoreBasis, 'structural');
        assert.ok(price.exportImportTokens.includes('applydiscount'));
        assert.ok(price.phraseTokens.includes('discount'));
        assert.deepEqual(socket?.exportImportTokens, []);
        assert.deepEqual(socket.phraseTokens, []);
        const paths = await runCli('src/price.ts', ...flags, '--explain', '--paths-only');
        assert.deepEqual(paths.lines, plain.output.results.map(match => match.file));
    });

    it('prints at most four examples per signal and omits oversized tokens rather than inventing shorter ones', async () => {
        const names = ['a'.repeat(100), 'oranges', 'lemons', 'apples', 'peaches', 'melons', 'mangos'];
        await fs.writeFile('src/price.ts', names.map(name => `export const ${name} = 1;`).join('\n'));
        await fs.writeFile('tests/price.test.ts', `import { ${names.join(', ')} } from '../src/price'; test('basket', () => {});`);
        const flags = ['--ranker', 'heuristics', '--explain', '--top-k', '1'];
        const { output } = await runMatch(...flags);
        const examples = output.results[0].explanation;
        assert.ok(examples);
        assert.equal(examples.exportImportTokens.length, 4);
        assert.ok(examples.phraseTokens.length <= 4);
        assert.ok([...examples.exportImportTokens, ...examples.phraseTokens].every(token => !/^a+$/.test(token) && token.length <= 80));
        const { lines } = await runCli('src/price.ts', ...flags);
        assert.ok(lines.includes(`  Export/import tokens: ${examples.exportImportTokens.join(', ')}`));
    });

    it('keeps the merged explanation with the source that supplied the winning score', async () => {
        await fs.writeFile('src/socket.ts', 'export function reconnect() {}');
        const { lines } = await runCli('src/socket.ts', 'src/price.ts', '--ranker', 'heuristics',
            '--selection-policy', 'conservative', '--explain', '--json');
        const output = JSON.parse(lines[0]) as MatchOutput & { changes: Array<MatchOutput & { file: string }> };
        const price = output.results.find(match => match.file === 'tests/price.test.ts');
        assert.equal(price?.explanation?.source, 'src/price.ts');
        for (const change of output.changes) {
            assert.ok(change.results.every(match => match.explanation?.source === change.file));
        }
    });

    it('uses Jev by default and falls back to heuristics, saying so, without an API key', async () => {
        const { output, warnings } = await runMatch();

        assert.equal(output.ranker, 'heuristics');
        assert.match(output.rankerFallback ?? '', /TYPESAFE_API_KEY/);
        assert.equal(output.results[0].file, 'tests/price.test.ts');
        assert.equal(warnings.length, 1);
        assert.match(warnings[0], /jev ranker unavailable/);
    });

    function decisionsResponse(init?: RequestInit, probability = 0.95): Response {
        const body: { model: string; questions: Array<{ name: string }> } = JSON.parse(String(init?.body));
        return Response.json({ model: body.model,
            answers: body.questions.map(question => ({ name: question.name, type: 'predicate', probability })),
            usage: { input_tokens: 20, output_tokens: 0 },
        });
    }

    it('uses Decisions explicitly, with neutral metadata and no Jev-labeled evidence', async () => {
        process.env.OPEN_AI = 'fixture-key';
        globalThis.fetch = async (url, init) => {
            assert.equal(String(url), 'https://api.openai.com/v1/decisions');
            return decisionsResponse(init);
        };
        const { output, warnings } = await runMatch('--ranker', 'openai');
        assert.equal(output.ranker, 'decisions');
        assert.equal(output.requestedRanker, 'decisions');
        assert.equal(output.effectiveRanker, 'decisions');
        assert.equal(output.modelScorer?.provider, 'decisions');
        assert.equal(output.jev, undefined);
        assert.equal(warnings.length, 0);
        assert.ok(output.results.every(result => result.jevScore === undefined && result.modelScore === 0.95));
        for (const result of output.results) {
            assert.ok(Math.abs(result.score - (0.95 * 0.6 + result.structuralScore * 0.4)) < 1e-12);
        }
        const repeated = await runMatch('--ranker', 'decisions');
        assert.equal(repeated.output.modelScorer?.requests, 0);
        assert.equal(repeated.output.modelScorer?.cacheHits, 2);
    });

    it('does not enable OpenAI implicitly or call a remote scorer for heuristics', async () => {
        process.env.OPENAI_API_KEY = 'fixture-key';
        globalThis.fetch = async () => { throw new Error('unexpected remote request'); };
        const defaultRun = await runMatch();
        assert.equal(defaultRun.output.ranker, 'heuristics');
        assert.deepEqual(defaultRun.output.rankerAttempts?.map(attempt => attempt.ranker), ['jev', 'heuristics']);
        const localRun = await runMatch('--ranker', 'heuristics');
        assert.deepEqual(localRun.output.rankerAttempts, [{ ranker: 'heuristics', status: 'succeeded' }]);
    });

    it('keeps explicit heuristics local when a remote fallback is inherited', async () => {
        process.env.OPENAI_API_KEY = 'fixture-key';
        process.env.RBT_FALLBACK_RANKER = 'decisions';
        globalThis.fetch = async () => { throw new Error('unexpected remote request'); };
        const { output, warnings } = await runMatch('--ranker', 'heuristics');
        assert.equal(output.ranker, 'heuristics');
        assert.deepEqual(output.rankerAttempts, [{ ranker: 'heuristics', status: 'succeeded' }]);
        assert.equal(warnings.length, 0);
    });

    it('reports missing Decisions credentials and uses local fallback', async () => {
        const { output, warnings } = await runMatch('--ranker', 'decisions');
        assert.equal(output.ranker, 'heuristics');
        assert.equal(output.requestedRanker, 'decisions');
        assert.match(output.rankerFallback ?? '', /OPENAI_API_KEY/);
        assert.equal(warnings.length, 1);
        assert.ok(output.results.every(result => result.modelScore === undefined && result.score === result.structuralScore));
    });

    for (const primary of ['decisions', 'jev']) {
        it(`reports persisted Decisions cache after ${primary} falls back to heuristics`, async () => {
            process.env.OPEN_AI = 'fixture-key';
            await fs.writeFile('src/socket.ts', 'export function reconnect() {}');
            await fs.mkdir('.cache');
            await fs.writeFile('.cache/jev.json', JSON.stringify({ unrelated: 0.5 }));
            let requests = 0;
            globalThis.fetch = async (_url, init) => ++requests === 1
                ? decisionsResponse(init)
                : new Response('unavailable', { status: 400 });
            const flags = primary === 'jev' ? ['--fallback-ranker', 'decisions'] : [];
            const { output } = await runMatch('src/socket.ts', '--ranker', primary, ...flags);
            assert.equal(requests, 2);
            assert.equal(output.effectiveRanker, 'heuristics');
            assert.equal(Object.keys(JSON.parse(await fs.readFile('.cache/decisions.json', 'utf8'))).length, 2);
            assert.equal(output.cacheEntries, 2);
        });
    }

    it('falls back from unavailable Jev to Decisions only when explicitly configured', async () => {
        process.env.OPENAI_API_KEY = 'fixture-key';
        globalThis.fetch = async (_url, init) => decisionsResponse(init);
        const { output } = await runMatch('--fallback-ranker', 'decisions');
        assert.equal(output.ranker, 'decisions');
        assert.equal(output.requestedRanker, 'jev');
        assert.match(output.rankerFallback ?? '', /TYPESAFE_API_KEY/);
        assert.deepEqual(output.rankerAttempts?.map(attempt => [attempt.ranker, attempt.status]), [
            ['jev', 'failed'], ['decisions', 'succeeded'],
        ]);
    });

    it('fails instead of falling back when --fallback-ranker none is set', async () => {
        await assert.rejects(runMatch('--ranker', 'decisions', '--fallback-ranker', 'none'),
            /decisions ranker unavailable \(OPENAI_API_KEY \(or OPEN_AI\) is required for the decisions ranker\); --fallback-ranker none forbids falling back/);
        await assert.rejects(runMatch('--fallback-ranker', 'none'), /jev ranker unavailable/);
    });

    it('reports both failed providers before the final local fallback', async () => {
        const { output, warnings } = await runMatch('--fallback-ranker', 'decisions');
        assert.equal(output.ranker, 'heuristics');
        assert.equal(warnings.length, 2);
        assert.deepEqual(output.rankerAttempts?.map(attempt => attempt.ranker), ['jev', 'decisions', 'heuristics']);
        assert.match(output.rankerFallback ?? '', /TYPESAFE_API_KEY.*OPENAI_API_KEY/);
    });

    it('does not fall back on valid low model probabilities', async () => {
        process.env.OPENAI_API_KEY = 'fixture-key';
        globalThis.fetch = async (_url, init) => decisionsResponse(init, 0);
        const { output } = await runMatch('--ranker', 'decisions', '--explain');
        assert.equal(output.ranker, 'decisions');
        assert.ok(output.results.every(match => match.explanation?.scoreBasis === 'model-and-structural'));
        assert.equal(output.rankerFallback, undefined);
        assert.ok(output.results.every(result => result.modelScore === 0));
    });

    it('propagates unrelated programming errors instead of disguising them as fallback', async () => {
        process.env.OPENAI_API_KEY = 'fixture-key';
        globalThis.fetch = async () => { throw new Error('fixture programming error'); };
        await assert.rejects(runMatch('--ranker', 'decisions'), /fixture programming error/);
    });

    it('rescores every source with Decisions when Jev fails after partial success', async () => {
        process.env.TYPESAFE_API_KEY = 'fixture-jev';
        process.env.OPENAI_API_KEY = 'fixture-openai';
        await fs.writeFile('src/socket.ts', 'export function reconnect() { return true; }');
        let jevRequests = 0;
        let decisionsRequests = 0;
        globalThis.fetch = async (url, init) => {
            if (String(url).includes('openai.com')) {
                decisionsRequests += 1;
                return decisionsResponse(init, 0.8);
            }
            jevRequests += 1;
            if (jevRequests === 2) return new Response('', { status: 400 });
            const body: { questions: Record<string, unknown> } = JSON.parse(String(init?.body));
            return Response.json({ model: 'jev-1.13.0', answers: Object.fromEntries(
                Object.keys(body.questions).map(name => [name, { type: 'noul', noul: 0.99 }])
            ) });
        };
        const { lines } = await runCli('src/price.ts', 'src/socket.ts', '--fallback-ranker', 'decisions', '--json');
        const output: { ranker: string; changes: MatchOutput[]; results: MatchOutput['results'] } = JSON.parse(lines[lines.length - 1]);
        assert.equal(jevRequests, 2);
        assert.equal(decisionsRequests, 2);
        assert.equal(output.ranker, 'decisions');
        assert.ok(output.changes.every(change => change.ranker === 'decisions'));
        assert.ok(output.results.every(result => result.jevScore === undefined && result.modelScore === 0.8));
    });

    it('discards partial Decisions evidence when a later source fails', async () => {
        process.env.OPENAI_API_KEY = 'fixture-openai';
        await fs.writeFile('src/socket.ts', 'export function reconnect() { return true; }');
        let requests = 0;
        globalThis.fetch = async (_url, init) => {
            requests += 1;
            return requests === 1 ? decisionsResponse(init, 0.99) : new Response('', { status: 401 });
        };
        const { lines, warnings } = await runCli('src/price.ts', 'src/socket.ts', '--ranker', 'decisions', '--json');
        const output: { ranker: string; changes: MatchOutput[]; results: MatchOutput['results'] } = JSON.parse(lines[lines.length - 1]);
        assert.equal(requests, 2);
        assert.equal(output.ranker, 'heuristics');
        assert.equal(warnings.length, 1);
        assert.ok(output.changes.every(change => change.ranker === 'heuristics' && change.modelScorer === undefined));
        assert.ok(output.results.every(result => result.modelScore === undefined && result.score === result.structuralScore));
    });

    it('blends Jev scores into the ranking when the API answers', async () => {
        process.env.TYPESAFE_API_KEY = 'test-key';
        let requests = 0;
        globalThis.fetch = async (_url, init) => {
            requests += 1;
            // SAFETY: the match command's JevScorer serializes the request with this questions map.
            const body = JSON.parse(String(init?.body)) as {
                questions: Record<string, { instructions: { test_file: { path: string } } }>;
            };
            return Response.json({
                model: 'jev-1.13.0',
                answers: Object.fromEntries(Object.entries(body.questions).map(([key, question]) => [
                    key,
                    { type: 'noul', noul: question.instructions.test_file.path.includes('price') ? 0.95 : 0.05 },
                ])),
                usage: { input_tokens: 42, output_tokens: 2 },
            });
        };

        const { output, warnings } = await runMatch('--ranker', 'jev');

        assert.deepEqual(warnings, []);
        assert.equal(output.ranker, 'jev');
        assert.equal(output.rankerFallback, undefined);
        assert.equal(output.model, 'jev-1.13.0');
        assert.equal(requests, 1);
        assert.equal(output.results[0].file, 'tests/price.test.ts');
        assert.equal(output.results[0].jevScore, 0.95);
        for (const result of output.results) {
            assert.ok(Math.abs(result.score - ((result.jevScore! * 0.6) + (result.structuralScore * 0.4))) < 1e-12);
        }

        // A repeat run is answered from the cache without calling the API.
        const repeat = await runMatch('--ranker', 'jev');
        assert.equal(requests, 1);
        assert.deepEqual(repeat.output.jev, { requests: 0, cacheHits: 2, inputTokens: 0, models: ['jev-1.13.0'] });
    });

    it('lists every answering version when cached and fresh answers differ', async () => {
        process.env.TYPESAFE_API_KEY = 'test-key';
        let model = 'jev-1.13.0';
        globalThis.fetch = async (_url, init) => {
            // SAFETY: the match command's JevScorer serializes the request with this questions map.
            const body = JSON.parse(String(init?.body)) as { questions: Record<string, unknown> };
            return Response.json({
                model,
                answers: Object.fromEntries(Object.keys(body.questions).map((key) => [key, { type: 'noul', noul: 0.5 }])),
            });
        };
        await runMatch('--ranker', 'jev');
        await fs.writeFile('tests/extra.test.ts', "test('extra', () => {});");
        model = 'jev-1.13.1';

        const { output } = await runMatch('--ranker', 'jev');

        assert.equal(output.model, 'jev-1.13.0');
        assert.deepEqual(output.jev?.models, ['jev-1.13.0', 'jev-1.13.1']);
    });

    it('ranks with heuristics only when asked, without calling the API', async () => {
        process.env.TYPESAFE_API_KEY = 'test-key';
        globalThis.fetch = async () => {
            throw new Error('heuristics ranking must not call the API');
        };
        const { output, warnings } = await runMatch('--ranker', 'heuristics');

        assert.deepEqual(warnings, []);

        assert.equal(output.ranker, 'heuristics');
        assert.equal(output.results[0].file, 'tests/price.test.ts');
        assert.equal(output.results[0].score, output.results[0].structuralScore);
    });

    it('offers adaptive selection by default and preserves explicit legacy policies', async () => {
        process.env.TYPESAFE_API_KEY = 'test-key';
        globalThis.fetch = async (_url: string | URL | Request, init?: RequestInit) => {
            // SAFETY: this test supplies the match command's own serialized Jev request body.
            const body = JSON.parse(String(init?.body)) as {
                questions: Record<string, { instructions: { test_file: { path: string } } }>;
            };
            return Response.json({
                model: 'jev-1.13.0',
                answers: Object.fromEntries(Object.entries(body.questions).map(([key, question]) => [
                    key,
                    { type: 'noul', noul: question.instructions.test_file.path.includes('price') ? 0.95 : 0.1 },
                ])),
            });
        };

        const adaptive = await runMatch('--ranker', 'jev');
        const conservative = await runMatch('--ranker', 'jev', '--selection-policy', 'conservative');
        const targeted = await runMatch('--ranker', 'jev', '--selection-policy', 'targeted');

        assert.equal(adaptive.output.selectionPolicy, 'adaptive');
        assert.equal(adaptive.output.selectionLimit, null);
        assert.equal(adaptive.output.selectionTruncated, false);
        assert.equal(adaptive.output.eligibleCount, 1);
        assert.deepEqual(adaptive.output.results.map(x => x.file), ['tests/price.test.ts']);
        assert.equal(conservative.output.selectionPolicy, 'conservative');
        assert.equal(conservative.output.selectionLimit, 5);
        assert.equal(conservative.output.results.length, 2);
        const capped = await runMatch('--ranker', 'jev', '--selection-policy', 'conservative', '--top-k', '1');
        assert.equal(capped.output.selectionLimit, 1);
        assert.equal(capped.output.selectionTruncated, true);
        assert.equal(capped.output.eligibleCount, 2);
        assert.equal(targeted.output.selectionPolicy, 'targeted');
        assert.deepEqual(targeted.output.results.map(x => x.file), ['tests/price.test.ts']);
        assert.equal(targeted.output.selectionFallback, undefined);
        const representative = await runMatch('--ranker', 'jev', '--selection-policy', 'representative', '--top-k', '10');
        assert.equal(representative.output.eligibleCount, 1);
        assert.deepEqual(representative.output.results.map(x => x.file), ['tests/price.test.ts']);
        assert.equal(representative.output.selectionTruncated, false);

    });

    it('matches a deleted file from its diff', async () => {
        await fs.writeFile('tests/ledger.test.ts', "test('reconciles the ledger balance', () => {});");
        await fs.writeFile('gone.diff', [
            'diff --git a/src/gone.ts b/src/gone.ts',
            'deleted file mode 100644',
            '--- a/src/gone.ts',
            '+++ /dev/null',
            '@@ -1,3 +0,0 @@',
            '-export function reconcileLedgerBalance(entries: number[]) {',
            '-    return entries.reduce((sum, entry) => sum + entry, 0);',
            '-}',
        ].join('\n'));

        const { output } = await runMatchOn('src/gone.ts', '--ranker', 'heuristics', '--diff-file', 'gone.diff');

        assert.equal(output.results[0].file, 'tests/ledger.test.ts');
        assert.ok(output.results[0].score > output.results[1].score);
    });

    it('matches the deletion of an empty file, which has no hunks', async () => {
        await fs.writeFile('empty.diff', [
            'diff --git a/src/removed.ts b/src/removed.ts',
            'deleted file mode 100644',
            'index e69de29..0000000',
            '',
        ].join('\n'));

        const { lines } = await runCli('--diff-file', 'empty.diff', '--diff-root', '.', '--ranker', 'heuristics', '--json');
        // SAFETY: --json makes the command's last log line its serialized result.
        assert.equal((JSON.parse(lines[lines.length - 1]) as { file: string }).file, path.join('src', 'removed.ts'));
    });

    it('matches a deleted file from a plain diff with a/ and /dev/null labels', async () => {
        await fs.writeFile('tests/ledger.test.ts', "test('reconciles the ledger balance', () => {});");
        await fs.writeFile('gone.diff', [
            '--- a/src/gone.ts',
            '+++ /dev/null',
            '@@ -1,3 +0,0 @@',
            '-export function reconcileLedgerBalance(entries: number[]) {',
            '-    return entries.reduce((sum, entry) => sum + entry, 0);',
            '-}',
        ].join('\n'));

        const { lines } = await runCli('--diff-file', 'gone.diff', '--diff-root', '.', '--ranker', 'heuristics', '--json');
        // SAFETY: --json makes the command's last log line its serialized result.
        const output = JSON.parse(lines[lines.length - 1]) as MatchOutput & { file: string };

        assert.equal(output.file, path.join('src', 'gone.ts'));
        assert.equal(output.results[0].file, 'tests/ledger.test.ts');
    });

    it('rejects a missing changed file without a diff and keeps other read errors', async () => {
        await assert.rejects(
            runMatchOn('src/gone.ts', '--ranker', 'heuristics'),
            { message: 'Changed file not found: src/gone.ts (pass a --diff-file that deletes it)' }
        );
        await fs.writeFile('empty.diff', '');
        await fs.writeFile('other.diff', [
            'diff --git a/src/price.ts b/src/price.ts',
            '--- a/src/price.ts',
            '+++ b/src/price.ts',
            '@@ -1 +1 @@',
            '-export const price = 1;',
            '+export const price = 2;',
            '',
        ].join('\n'));
        for (const diffFile of ['empty.diff', 'other.diff']) {
            await assert.rejects(
                runMatchOn('src/gone.ts', '--ranker', 'heuristics', '--diff-file', diffFile),
                { message: 'Changed file not found: src/gone.ts (pass a --diff-file that deletes it)' }
            );
        }
        await assert.rejects(runMatchOn('src', '--ranker', 'heuristics'), { code: 'EISDIR' });
    });

    it('ranks the patch, not its commit message or diffstat', async () => {
        const patch = [
            'diff --git a/src/price.ts b/src/price.ts',
            '--- a/src/price.ts',
            '+++ b/src/price.ts',
            '@@ -1 +1 @@',
            '-export default 1;',
            '+export default 2;',
        ].join('\n');
        const preamble = [
            'Subject: [PATCH] Tune the default', '',
            'Next time:', '- reconnects after a timeout', '---',
            ' src/price.ts | 2 +-', ' 1 file changed, 1 insertion(+), 1 deletion(-)', '',
        ].join('\n');
        await fs.writeFile('bare.diff', patch);
        await fs.writeFile('mail.diff', preamble + patch);
        const flags = ['--ranker', 'heuristics', '--selection-policy', 'conservative', '--json', '--diff-file'];
        const bare = await runCli(...flags, 'bare.diff');
        const mail = await runCli(...flags, 'mail.diff');
        assert.deepEqual(mail.lines, bare.lines);
        await assert.rejects(runCli('src/absent.ts', ...flags, 'mail.diff'), /Changed file not found/);
    });

    describe('several changed files', () => {
        const priceDiff = [
            'diff --git a/src/price.ts b/src/price.ts',
            '--- a/src/price.ts',
            '+++ b/src/price.ts',
            '@@ -1 +1 @@',
            '-export function applyDiscount(total: number) { return total; }',
            '+export function applyDiscount(total: number) { return total * 0.9; }',
            'diff --git a/src/socket.ts b/src/socket.ts',
            '--- a/src/socket.ts',
            '+++ b/src/socket.ts',
            '@@ -1 +1 @@',
            '-export function reconnect() {}',
            '+export function reconnect(timeout: number) {}',
            'diff --git a/README.md b/README.md',
            '--- a/README.md',
            '+++ b/README.md',
            '@@ -1 +1 @@',
            '-old',
            '+new',
            '',
        ].join('\n');

        beforeEach(async () => {
            await fs.writeFile('src/socket.ts', 'export function reconnect(timeout: number) {}');
            await fs.writeFile('README.md', 'new');
            await fs.writeFile('change.diff', priceDiff);
        });

        it('reads the changed source files from --diff-file and merges their tests', async () => {
            const { lines } = await runCli('--diff-file', 'change.diff', '--diff-root', '.', '--ranker', 'heuristics', '--json');
            // SAFETY: --json makes the command's last log line its serialized result.
            const output = JSON.parse(lines[lines.length - 1]) as {
                files: string[];
                results: Array<{ file: string }>;
                changes: MatchOutput[];
            };

            assert.deepEqual(output.files, ['src/price.ts', 'src/socket.ts']);
            assert.equal(output.changes.length, 2);
            assert.deepEqual(
                output.results.map((result) => result.file).sort(),
                ['tests/price.test.ts', 'tests/socket.test.ts']
            );
        });

        it('keeps the best score for a test selected by several files', async () => {
            const { lines } = await runCli('src/price.ts', 'src/socket.ts', '--ranker', 'heuristics', '--json');
            // SAFETY: --json makes the command's last log line its serialized result.
            const output = JSON.parse(lines[lines.length - 1]) as {
                results: Array<{ file: string; score: number }>;
                changes: MatchOutput[];
            };

            for (const result of output.results) {
                const best = Math.max(...output.changes.flatMap((change) =>
                    change.results.filter((match) => match.file === result.file).map((match) => match.score)
                ));
                assert.equal(result.score, best);
            }
        });

        it('ranks every file with heuristics when Jev fails on a later file', async () => {
            process.env.TYPESAFE_API_KEY = 'test-key';
            let requests = 0;
            globalThis.fetch = async (_url, init) => {
                requests += 1;
                if (requests > 1) {
                    return new Response('bad request', { status: 400 });
                }
                // SAFETY: the match command's JevScorer serializes the request with this questions map.
                const body = JSON.parse(String(init?.body)) as { questions: Record<string, unknown> };
                return Response.json({
                    model: 'jev-1.13.0',
                    answers: Object.fromEntries(Object.keys(body.questions).map((key) => [key, { type: 'noul', noul: 0.9 }])),
                });
            };
            const { lines, warnings } = await runCli('src/price.ts', 'src/socket.ts', '--json');
            // SAFETY: --json makes the command's last log line its serialized result.
            const output = JSON.parse(lines[lines.length - 1]) as { results: MatchOutput['results']; changes: MatchOutput[] };

            assert.equal(requests, 2);
            assert.equal(warnings.length, 1);
            assert.deepEqual(output.changes.map((change) => change.ranker), ['heuristics', 'heuristics']);
            assert.ok(output.changes.every((change) => /HTTP 400/.test(change.rankerFallback ?? '')));
            assert.ok(output.results.every((result) => result.jevScore === undefined && result.score === result.structuralScore));
        });

        it('accepts a repository-root --diff-file path whose name starts with two dots', async () => {
            await fs.writeFile('..price.ts', 'export function applyDiscount(total: number) { return total * 0.9; }');
            await fs.writeFile('dots.diff', [
                '--- ..price.ts',
                '+++ ..price.ts',
                '@@ -1 +1 @@',
                '-export function applyDiscount(total: number) { return total; }',
                '+export function applyDiscount(total: number) { return total * 0.9; }',
                '',
            ].join('\n'));
            const { lines } = await runCli('--diff-file', 'dots.diff', '--diff-root', '.', '--ranker', 'heuristics', '--json');
            // SAFETY: --json makes the command's last log line its serialized result.
            assert.equal((JSON.parse(lines[lines.length - 1]) as { file: string }).file, '..price.ts');
        });

        it('rejects --diff-file paths outside the diff root', async () => {
            const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'rbt-outside-'));
            await fs.writeFile(path.join(outside, 'secret.ts'), 'export const secret = 1;');
            const escaping = path.relative(process.cwd(), path.join(outside, 'secret.ts'));
            await fs.symlink(outside, 'linked');
            for (const target of [escaping, path.join(outside, 'secret.ts'), 'linked/secret.ts']) {
                await fs.writeFile('escape.diff', [
                    `--- ${target}`,
                    `+++ ${target}`,
                    '@@ -1 +1 @@',
                    '-export const secret = 0;',
                    '+export const secret = 1;',
                    '',
                ].join('\n'));
                await assert.rejects(
                    runCli('--diff-file', 'escape.diff', '--diff-root', '.', '--ranker', 'heuristics', '--json'),
                    /outside its diff root/,
                    target
                );
            }
            await fs.rm(outside, { recursive: true, force: true });
        });

        it('warns once when Jev is unavailable for several files', async () => {
            const { warnings } = await runCli('src/price.ts', 'src/socket.ts', '--json');

            assert.equal(warnings.length, 1);
        });

        it('prints only selected paths with --paths-only', async () => {
            const { lines } = await runCli('src/price.ts', 'src/socket.ts', '--ranker', 'heuristics', '--paths-only');

            assert.deepEqual([...lines].sort(), ['tests/price.test.ts', 'tests/socket.test.ts']);
        });

        it('suggests the detected test command and hides previews unless verbose', async () => {
            await fs.writeFile('package.json', JSON.stringify({ scripts: { test: 'vitest run' } }));
            const { lines } = await runCli('src/price.ts', 'src/socket.ts', '--ranker', 'heuristics');
            const run = lines.find((line) => line.startsWith('\nRun: '));

            assert.ok(run, lines.join('\n'));
            assert.match(run, /^\nRun: npx vitest run tests\/\S+\.test\.ts tests\/\S+\.test\.ts$/);
            assert.ok(!lines.some((line) => line.startsWith('  test file about')), lines.join('\n'));
        });

        it('suggests go test with package directories for Go tests next to a package.json', async () => {
            await fs.writeFile('package.json', JSON.stringify({ scripts: { test: 'vitest run' } }));
            await fs.writeFile('go.mod', 'module example.com/shop\n');
            await fs.mkdir('pkg', { recursive: true });
            await fs.writeFile('pkg/limit.go', 'package pkg\n\nfunc Limit() int { return 1 }\n');
            await fs.writeFile('pkg/limit_test.go', 'package pkg\n\nfunc TestLimit(t *testing.T) { Limit() }\n');
            const { lines } = await runCli('pkg/limit.go', '--candidates', 'pkg', '--ranker', 'heuristics');

            assert.ok(lines.includes('\nRun: go test ./pkg'), lines.join('\n'));
        });

        it('explains a fallback selection in text output', async () => {
            const { lines } = await runCli('src/price.ts', '--ranker', 'heuristics');

            assert.ok(lines.some((line) => /^ {2}Why: /.test(line)), lines.join('\n'));
        });

        it('never selects another changed source module, but keeps changed tests', async () => {
            await fs.appendFile('tests/price.test.ts', '\n// updated discount assertion');
            const explicit = await runCli('src/price.ts', 'src/socket.ts', 'tests/price.test.ts', '--candidates', '.', '--ranker', 'heuristics', '--paths-only');
            const fromDiff = await runCli('--diff-file', 'change.diff', '--diff-root', '.', '--candidates', '.', '--ranker', 'heuristics', '--paths-only');

            for (const { lines } of [explicit, fromDiff]) {
                assert.ok(lines.includes('tests/price.test.ts'), lines.join('\n'));
                assert.ok(!lines.includes('src/price.ts') && !lines.includes('src/socket.ts'), lines.join('\n'));
            }
        });

        it('lists pure renames and custom-prefix paths from --diff-file', async () => {
            await fs.writeFile('rename.diff', [
                'diff --git a/src/sockets.ts b/src/socket.ts',
                'similarity index 100%',
                'rename from src/sockets.ts',
                'rename to src/socket.ts',
                'diff --git old/src/price.ts new/src/price.ts',
                '--- old/src/price.ts',
                '+++ new/src/price.ts',
                '@@ -1 +1 @@',
                '-export function applyDiscount(total: number) { return total; }',
                '+export function applyDiscount(total: number) { return total * 0.9; }',
                '',
            ].join('\n'));
            const { lines } = await runCli('--diff-file', 'rename.diff', '--diff-root', '.', '--ranker', 'heuristics', '--json');
            // SAFETY: --json makes the command's last log line its serialized result.
            const output = JSON.parse(lines[lines.length - 1]) as { files: string[] };

            assert.deepEqual(output.files, ['src/socket.ts', 'src/price.ts']);
        });

        it('selects a global representative before any per-file relevance cap', async () => {
            await fs.rm('tests', { recursive: true });
            await fs.mkdir('tests');
            await fs.writeFile('src/price.ts', 'export function red() { return 1; }');
            await fs.writeFile('src/socket.ts', 'export function blue() { return 1; }');
            await fs.writeFile('tests/red.test.ts', "test('red', () => red());");
            await fs.writeFile('tests/blue.test.ts', "test('blue', () => blue());");
            await fs.writeFile('tests/middle.test.ts', "test('red blue', () => { red(); blue(); });");
            process.env.TYPESAFE_API_KEY = 'test-key';
            globalThis.fetch = async (_url, init) => {
                const body: { questions: Record<string, unknown> } = JSON.parse(String(init?.body));
                return Response.json({ model: 'jev-1.13.0', answers: Object.fromEntries(
                    Object.keys(body.questions).map((key) => [key, { type: 'noul', noul: 0.9 }])
                ) });
            };
            const { lines } = await runCli('src/price.ts', 'src/socket.ts', '--selection-policy', 'representative', '--top-k', '1', '--json');
            const output: MatchOutput & { changes: MatchOutput[]; matched: number } = JSON.parse(lines[lines.length - 1]);
            assert.deepEqual(output.results.map((match) => match.file), ['tests/middle.test.ts']);
            assert.equal(output.matched, 1);
            assert.equal(output.eligibleCount, 3);
            assert.equal(output.selectionLimit, 1);
            assert.equal(output.selectionTruncated, true);
            assert.equal(output.selectionMethod, 'greedy-medoid');
            assert.equal(output.eligibilityPolicy, 'adaptive');
            assert.equal(output.selectionObjective?.metric, 'jaccard');
            assert.match(output.selectionWarning ?? '', /can miss relevant or failing tests/);
            assert.ok(output.changes.every((change) => change.eligibleCount === 3 && change.results[0].file === 'tests/middle.test.ts'));
        });

        it('keeps adaptive eligibility and minimum-score filtering before representative compression', async () => {
            const { output } = await runMatch('--ranker', 'heuristics', '--selection-policy', 'representative', '--top-k', '1', '--min-score', '1');
            assert.deepEqual(output.results, []);
            assert.equal(output.eligibleCount, 0);
            assert.equal(output.selectionObjective?.value, 0);
            assert.equal(output.selectionTruncated, false);
            assert.equal(output.eligibilityReason, undefined);
            assert.equal(output.selectionFallback, undefined);
        });

        it('warns about representative omissions in text and preserves paths-only output', async () => {
            const args = ['src/price.ts', '--ranker', 'heuristics', '--selection-policy', 'representative', '--top-k', '1'];
            const text = await runCli(...args);
            assert.ok(text.lines.some((line) => /Representative selection:/.test(line)), text.lines.join('\n'));
            assert.ok(text.lines.some((line) => /Warning: .*can miss relevant or failing tests/.test(line)), text.lines.join('\n'));
            const paths = await runCli(...args, '--paths-only');
            assert.equal(paths.lines.length, 1);
            assert.match(paths.lines[0], /^tests\/.*\.test\.ts$/);
        });

        it('rejects representative selection without a budget before reading files', async () => {
            await assert.rejects(runCli('src/missing.ts', '--selection-policy', 'representative'), /explicit positive integer --top-k/);
        });

        it('caps the merged selection at --top-k', async () => {
            const { lines } = await runCli('src/price.ts', 'src/socket.ts', '--ranker', 'heuristics', '--top-k', '1', '--paths-only');

            assert.equal(lines.length, 1);
        });

        it('rejects runs without a changed source file', async () => {
            await assert.rejects(runCli('--ranker', 'heuristics'), /not a git repository/);
            await fs.writeFile('docs.diff', priceDiff.slice(priceDiff.indexOf('diff --git a/README.md')));
            await assert.rejects(
                runCli('--diff-file', 'docs.diff', '--diff-root', '.', '--ranker', 'heuristics'),
                { message: 'The --diff-file changes no source files' }
            );
        });
    });

    describe('automatic local changes', () => {
        beforeEach(async () => {
            await execFileAsync('git', ['init']);
            await execFileAsync('git', ['add', '.']);
            await execFileAsync('git', ['-c', 'user.name=RBT test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-m', 'initial']);
        });

        it('ignores example patches quoted in a git format-patch commit message', async () => {
            await fs.appendFile('src/price.ts', '\nexport const discountRate = 0.2;\n');
            await fs.writeFile('src/prices.ts', 'export const fees = 0.5;');
            await execFileAsync('git', ['add', 'src/prices.ts']);
            const message = [
                'Reduce the discount', '', 'Example we declined:',
                '@@ -1 +1 @@', '-previous behavior', '+reconnects after a timeout',
                '', '---', ' src/absent.ts | 2 +-', ' 1 file changed, 1 insertion(+), 1 deletion(-)', '',
                'diff --git a/src/absent.ts b/src/absent.ts',
                '--- a/src/absent.ts', '+++ b/src/absent.ts', '@@ -1 +1 @@', '-old', '+new',
            ].join('\n');
            await execFileAsync('git', ['-c', 'user.name=RBT test', '-c', 'user.email=test@example.com',
                '-c', 'commit.gpgsign=false', 'commit', '-am', message]);
            await execFileAsync('git', ['-c', 'user.name=RBT test', '-c', 'user.email=test@example.com',
                '-c', 'commit.gpgsign=false', 'notes', 'add', '-m', 'Review note outside the actual diff']);
            const bare = await execFileAsync('git', ['diff', 'HEAD^', 'HEAD']);
            const flags = ['--ranker', 'heuristics', '--json', '--diff-file'];
            await fs.writeFile('bare.diff', bare.stdout);
            const expected = (await runCli(...flags, 'bare.diff')).lines;
            for (const args of [
                ['format-patch', '-1', '--stdout'],
                ['format-patch', '-1', '--stdout', '--no-stat'],
                ['format-patch', '-1', '--stdout', '--notes'],
                ['show', '--format=email'],
            ]) {
                const mail = await execFileAsync('git', args);
                await fs.writeFile('mail.diff', mail.stdout);
                assert.deepEqual((await runCli(...flags, 'mail.diff')).lines, expected, args.join(' '));
            }
        });

        it('detects changes without file arguments and keeps JSON and paths-only non-interactive', async () => {
            await fs.appendFile('src/price.ts', '\nexport const discountRate = 0.2;');
            const { lines } = await runCli('--ranker', 'heuristics', '--json');
            // SAFETY: the command's --json output uses the MatchOutput result schema.
            const output = JSON.parse(lines[0]) as MatchOutput;
            assert.equal(output.results[0].file, 'tests/price.test.ts');
            const paths = await runCli('--ranker', 'heuristics', '--paths-only');
            assert.deepEqual(paths.lines, output.results.map(match => match.file));
        });

        it('never selects changed source modules, even from a broad candidate root', async () => {
            await fs.appendFile('src/price.ts', '\nexport const discountRate = 0.2;');
            const { lines } = await runCli('--candidates', '.', '--ranker', 'heuristics', '--paths-only');

            assert.ok(lines.includes('tests/price.test.ts'), lines.join('\n'));
            assert.ok(!lines.includes('src/price.ts'), lines.join('\n'));
        });

        it('selects an edited test itself', async () => {
            await fs.appendFile('tests/price.test.ts', '\n// updated discount assertion');
            const { lines } = await runCli('--ranker', 'heuristics', '--paths-only');
            assert.ok(lines.includes('tests/price.test.ts'));
        });

        it('skips an untracked symlink that resolves outside the repository', async () => {
            const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'rbt-outside-'));
            await fs.writeFile(path.join(outside, 'secret.ts'), 'export const secret = 1;');
            await fs.symlink(path.join(outside, 'secret.ts'), 'src/linked.ts');
            await fs.appendFile('src/price.ts', '\nexport const discountRate = 0.2;');
            const { lines, warnings } = await runCli('--ranker', 'heuristics', '--json');
            // SAFETY: --json makes the command's last log line its serialized result.
            const output = JSON.parse(lines[lines.length - 1]) as { file: string };

            assert.equal(output.file, path.join('src', 'price.ts'));
            assert.deepEqual(warnings, [`Warning: skipping ${path.join('src', 'linked.ts')}, which resolves outside the repository`]);
            await fs.rm(outside, { recursive: true, force: true });
        });

        it('only offers test-like files to run from a broad candidate root', async () => {
            await fs.writeFile('src/tax.ts', 'export function applyTax(total: number) { return total * 1.2; }');
            await fs.mkdir('e2e');
            await fs.writeFile('e2e/checkout.ts', "test('applies the discount at checkout', () => {});");
            await execFileAsync('git', ['add', '.']);
            await execFileAsync('git', ['-c', 'user.name=RBT test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-m', 'more files']);
            await fs.appendFile('src/price.ts', '\nexport const discountRate = 0.2;');
            const { lines } = await runCli(
                '--candidates', '.', '--ranker', 'heuristics', '--selection-policy', 'conservative', '--top-k', '50', '--paths-only'
            );

            assert.ok(lines.includes('e2e/checkout.ts'), lines.join('\n'));
            assert.ok(lines.includes('tests/price.test.ts'), lines.join('\n'));
            assert.ok(lines.every((line) => !line.startsWith('src/')), lines.join('\n'));
        });

        it('counts only runnable tests toward the candidate cap', async () => {
            await fs.mkdir('src/generated');
            await Promise.all(Array.from({ length: 1000 }, (_, index) =>
                fs.writeFile(`src/generated/module-${index}.ts`, `export const value${index} = ${index};`)
            ));
            await execFileAsync('git', ['add', '.']);
            await execFileAsync('git', ['-c', 'user.name=RBT test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-m', 'generated']);
            await fs.mkdir('e2e');
            await fs.writeFile('e2e/checkout.test.ts', "test('applies the discount at checkout', () => {});");
            await fs.appendFile('src/price.ts', '\nexport const discountRate = 0.2;');
            // Candidates are scanned in order: tests, then 1,000 sources in src, then e2e.
            const { lines } = await runCli(
                '--candidates', 'src', '--candidates', 'e2e', '--ranker', 'heuristics', '--selection-policy', 'conservative', '--top-k', '50', '--paths-only'
            );

            assert.ok(lines.includes('e2e/checkout.test.ts'), lines.join('\n'));
        });

        it('selects an edited __tests__ file itself from a broad candidate root', async () => {
            await fs.mkdir('__tests__');
            await fs.writeFile('__tests__/checkout.ts', "test('checks out a cart', () => {});");
            const { lines } = await runCli('--candidates', '.', '--ranker', 'heuristics', '--paths-only');
            assert.ok(lines.includes('__tests__/checkout.ts'), lines.join('\n'));
        });

        it('skips execution for a clean tree and an empty selection', async () => {
            const clean = await runCli('--ranker', 'heuristics');
            assert.deepEqual(clean.lines, ['No local source changes. Tests not run.']);
            const cleanJson = await runCli('--ranker', 'heuristics', '--json');
            assert.deepEqual(JSON.parse(cleanJson.lines[0]).results, []);
            assert.deepEqual((await runCli('--ranker', 'heuristics', '--paths-only')).lines, []);
            await fs.appendFile('src/price.ts', '\nexport const changed = true;');
            const empty = await runCli('--ranker', 'heuristics', '--min-score', '1');
            assert.ok(empty.lines.includes('No matches reached minimum score 1'));
        });

        it('gives non-interactive callers a selection-only alternative', async () => {
            await fs.appendFile('src/price.ts', '\nexport const changed = true;');
            if (!process.stdin.isTTY || !process.stdout.isTTY) {
                await assert.rejects(runCli('--ranker', 'heuristics'), /interactive terminal.*--json or --paths-only/);
            }
        });
    });
});
