import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { candidateModuleCache, findImportWitnesses } from '../src/services/import-witnesses.ts';

it('uses static declarations and exact local regular files, not spellings or unbounded graph traversal', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'rbt-edges-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const root = path.join(directory, 'workspace');
    await fs.mkdir(root);
    const target = path.join(root, 'target.js');
    const files: Record<string, string> = {
        'target.js': 'export const limit = 1;',
        'barrel.js': "export * from './target.js';",
        'layer.js': "import './barrel.js';",
        'two.mjs': "import './barrel.js';",
        'direct.mjs': "export * from './barrel.js'; import './target.js';",
        'three.mjs': "import './layer.js';",
        'fake.mjs': "/* import './target.js' */ const text = \"import './target.js'\"; import('./target.js');",
        'unsupported.mjs': "import './target'; import './target.js?other'; import './target%2Ejs';",
        'cycle.mjs': "import './cycle.mjs';",
        'past-cap.mjs': Array.from({ length: 64 }, (_, n) => `import './absent-${n}.js';`).join('\n') + "\nimport './target.js';",
        'invalid.mjs': "import './target.js'; const = ;",
        'large.mjs': "import './target.js';" + ' '.repeat(128 * 1024),
        'escape.mjs': "import './link.js'; import '../outside.js';",
    };
    await Promise.all(Object.entries(files).map(([name, value]) => fs.writeFile(path.join(root, name), value)));
    // Never borrow edges from a symlink, even if its contents look like a local module.
    await fs.writeFile(path.join(directory, 'outside.js'), "export * from './target.js';");
    await fs.symlink(path.join(directory, 'outside.js'), path.join(root, 'link.js'));
    const candidates = Object.keys(files).filter(name => name.endsWith('.mjs'));
    const witnesses = await findImportWitnesses(root, candidates, [target, path.join(root, 'link.js')]);
    assert.deepEqual([...witnesses.keys()], [target]);
    assert.deepEqual(witnesses.get(target), new Map([
        ['direct.mjs', ['direct.mjs', 'target.js']],
        ['two.mjs', ['two.mjs', 'barrel.js', 'target.js']],
    ]));
});

async function workspace(t: { after: (fn: () => Promise<void>) => void }, files: Record<string, string>) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'rbt-edges-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    for (const [name, text] of Object.entries(files)) {
        await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
        await fs.writeFile(path.join(root, name), text);
    }
    return root;
}

it('treats a Go test in the changed file\'s directory as the same package, excluding testdata and bounding checks', async t => {
    const root = await workspace(t, {
        'pkg/server.go': 'package pkg',
        'pkg/server_test.go': 'package pkg',
        'pkg/testdata/server.go': 'package pkg',
        'pkg/testdata/server_test.go': 'package pkg',
        'other/server_test.go': 'package other',
    });
    const target = path.join(root, 'pkg/server.go');
    const fixtureTarget = path.join(root, 'pkg/testdata/server.go');
    const witnesses = await findImportWitnesses(
        root,
        ['pkg/server_test.go', 'pkg/testdata/server_test.go', 'other/server_test.go'],
        [target, fixtureTarget]
    );
    assert.deepEqual(witnesses.get(target), new Map([['pkg/server_test.go', ['pkg/server_test.go', 'pkg/server.go']]]));
    assert.equal(witnesses.get(fixtureTarget), undefined);

    const extraTargets = Array.from({ length: 200 }, (_, n) => path.join(root, `extra/t${n}.go`));
    const bounded = await findImportWitnesses(
        root,
        [...Array<string>(320).fill('other/server_test.go'), 'pkg/server_test.go'],
        [...extraTargets, target]
    );
    assert.equal(bounded.get(target), undefined);
});

it('follows Python relative imports from the importing package, ignoring docstrings and comments', async t => {
    const root = await workspace(t, {
        'app/__init__.py': '',
        'app/target.py': 'limit = 1',
        'app/tests/test_parent.py': 'from ..target import limit',
        'app/test_sibling.py': 'from . import (\n    target,  # the limit\n)',
        'app/test_text.py': '"""\nfrom .target import limit\n"""\n# from .target import limit\nx = "import target"',
    });
    const target = path.join(root, 'app/target.py');
    const witnesses = await findImportWitnesses(root, ['app/tests/test_parent.py', 'app/test_sibling.py', 'app/test_text.py'], [target]);
    assert.deepEqual(witnesses.get(target), new Map([
        ['app/tests/test_parent.py', ['app/tests/test_parent.py', 'app/target.py']],
        ['app/test_sibling.py', ['app/test_sibling.py', 'app/target.py']],
    ]));
});

it('resolves absolute Python imports under a src layout, directly and through one module', async t => {
    const root = await workspace(t, {
        'src/app/__init__.py': '',
        'src/app/models.py': 'class User: pass',
        'src/app/api.py': 'from app.models import User',
        'tests/test_models.py': 'import app.models as models',
        'tests/test_api.py': 'from app.api import handler',
        'tests/test_other.py': 'import models',
    });
    const target = path.join(root, 'src/app/models.py');
    const witnesses = await findImportWitnesses(root, ['tests/test_models.py', 'tests/test_api.py', 'tests/test_other.py'], [target]);
    assert.deepEqual(witnesses.get(target), new Map([
        ['tests/test_models.py', ['tests/test_models.py', 'src/app/models.py']],
        ['tests/test_api.py', ['tests/test_api.py', 'src/app/api.py', 'src/app/models.py']],
    ]));
});

it('does not spend the witness budget on candidates in another language', async t => {
    const files: Record<string, string> = {
        'target.js': 'export const limit = 1;',
        'a.test.js': "import './target.js';",
    };
    for (let n = 0; n < 500; n++) {
        files[`py/test_${n}.py`] = `import m${n}`;
        files[`m${n}.py`] = '';
    }
    const root = await workspace(t, files);
    const target = path.join(root, 'target.js');
    const candidates = [...Object.keys(files).filter(name => name.startsWith('py/')), 'a.test.js'];
    const witnesses = await findImportWitnesses(root, candidates, [target]);
    assert.deepEqual([...(witnesses.get(target)?.keys() ?? [])], ['a.test.js']);
});

it('bounds Python relative import dots to cwd depth without dropping later valid imports', async t => {
    const outer = await workspace(t, {
        'myproj/secret.py': 'value = 1',
        'myproj/pkg/test_escape.py': 'from ...myproj import secret',
        'myproj/pkg/test_long.py': `from ${'.'.repeat(130_000)} import x\nfrom .. import secret`,
    });
    const cwd = path.join(outer, 'myproj');
    const target = path.join(cwd, 'secret.py');
    const witnesses = await findImportWitnesses(cwd, ['pkg/test_escape.py', 'pkg/test_long.py'], [target]);
    assert.deepEqual(witnesses.get(target), new Map([
        ['pkg/test_long.py', ['pkg/test_long.py', 'secret.py']],
    ]));
});

it('deduplicates resolved Python imports so repeated spellings do not spend the edge budget twice', async t => {
    const files: Record<string, string> = {
        'target.py': 'value = 1',
        'hub.py': Array.from({ length: 64 }, (_, n) => `import m${n}`).join('\n'),
        'test_dup.py': 'import hub\nfrom . import hub',
        'test_last.py': 'import target',
    };
    for (let n = 0; n < 64; n++) files[`m${n}.py`] = '';
    const root = await workspace(t, files);
    const target = path.join(root, 'target.py');
    const witnesses = await findImportWitnesses(root, [...Array<string>(500).fill('test_dup.py'), 'test_last.py'], [target]);
    assert.deepEqual(witnesses.get(target), new Map([['test_last.py', ['test_last.py', 'target.py']]]));
});

it('only caches candidate module texts for languages that read imports among the changed files', () => {
    const rememberAll = (changes: string[]) => {
        const modules = candidateModuleCache(changes);
        modules.remember('a.js', 'export const a = 1;');
        modules.remember('a.ts', 'export const a = 1;');
        modules.remember('a.py', 'a = 1');
        modules.remember('a_test.go', 'package a');
        return [...modules.texts.keys()];
    };
    assert.deepEqual(rememberAll(['pkg/limit.go']), []);
    assert.deepEqual(rememberAll(['app/limit.py']), ['a.py']);
    assert.deepEqual(rememberAll(['src/limit.mjs']), ['a.js']);
    assert.deepEqual(rememberAll(['src/limit.ts', 'pkg/limit.go']), []);
});
