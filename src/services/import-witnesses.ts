import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'acorn';
import { languageOf } from '../utils/files.ts';
import { isPathInside, normalizePathSeparators } from '../utils/paths.ts';
import { declarationSyntaxOf, pythonImportStatements } from './language-syntax.ts';

const maxFiles = 1_000;
const maxFileBytes = 128 * 1024;
const maxTotalBytes = 8 * 1024 * 1024;
const maxEdgesPerFile = 64;
const maxEdgesVisited = 64_000;

function isNativeModule(file: string): boolean {
    return /\.m?js$/.test(file);
}

function readsImports(file: string): boolean {
    return isNativeModule(file) || file.endsWith('.py');
}

export function supportsImportWitnesses(file: string): boolean {
    return readsImports(file) || file.endsWith('.go');
}

// Reuse candidate contents already read for ranking. Cache admission affects only I/O:
// uncached modules go through the same bounded search, in candidate order.
export function candidateModuleCache(changes: readonly string[]) {
    const languages = new Set(changes.filter(readsImports).map(languageOf));
    const texts = new Map<string, string>();
    let bytesLeft = maxTotalBytes;
    function remember(file: string, text: string) {
        if (!readsImports(file) || !languages.has(languageOf(file))) return;
        const bytes = Buffer.byteLength(text);
        if (bytes <= Math.min(bytesLeft, maxFileBytes)) {
            texts.set(file, text);
            bytesLeft -= bytes;
        }
    }
    return { texts, remember };
}

function relativeImports(file: string, text: string): string[] {
    if (!text.includes('import') && !text.includes('export')) return [];
    const tree = parse(text, { ecmaVersion: 'latest', sourceType: 'module' });
    const edges = new Set<string>();
    for (const node of tree.body) {
        if (node.type !== 'ImportDeclaration' && node.type !== 'ExportNamedDeclaration' && node.type !== 'ExportAllDeclaration') continue;
        const specifier = node.source?.value;
        if (typeof specifier !== 'string' || !/^\.\.?\//.test(specifier) || !isNativeModule(specifier)) continue;
        // Do not guess URL escapes, query/fragment module identities or platform-specific paths.
        if (/[?#%\\\x00-\x1f]/.test(specifier)) continue;
        edges.add(path.resolve(path.dirname(file), specifier));
        if (edges.size >= maxEdgesPerFile) break;
    }
    return [...edges];
}

function firstWords(list: string): string[] {
    return list.replace(/[()]/g, '').split(',').map(part => part.trim().split(/[\s;]+/)[0]);
}

function pythonModules(text: string): string[] {
    const modules = new Set<string>();
    for (const [, from, names, imported] of pythonImportStatements(text)) {
        const found = from === undefined
            ? firstWords(imported)
            : [from, ...firstWords(names).map(name => `${from}${from.endsWith('.') ? '' : '.'}${name}`)];
        for (const module of found) {
            if (/^(?:\.+|\.*[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)$/.test(module)) modules.add(module);
            if (modules.size >= maxEdgesPerFile) return [...modules];
        }
    }
    return [...modules];
}

function pythonModulePaths(cwd: string, file: string, module: string): string[] {
    const dotted = module.replace(/^\.+/, '');
    const dots = module.length - dotted.length;
    let bases: string[];
    if (dots) {
        const dir = path.relative(cwd, path.dirname(file));
        if (dots - 1 > (dir ? dir.split(path.sep).length : 0)) return [];
        bases = [path.resolve(path.dirname(file), ...Array<string>(dots - 1).fill('..'))];
    } else {
        bases = [cwd, path.join(cwd, 'src')];
    }
    const parts = dotted ? dotted.split('.') : [];
    return bases.flatMap(base => parts.length
        ? [path.join(base, ...parts, '__init__.py'), `${path.join(base, ...parts)}.py`]
        : [path.join(base, '__init__.py')]);
}

// Index only positive one- and two-edge witnesses. A missing path (including a budget miss)
// is not evidence of independence; existing lexical/model eligibility stays intact.
export async function findImportWitnesses(
    cwd: string, candidates: readonly string[], changes: readonly string[], candidateTexts?: ReadonlyMap<string, string>
) {
    const witnesses = new Map<string, Map<string, string[]>>();
    const targets = new Set(changes.filter(file => supportsImportWitnesses(file) && isPathInside(cwd, file)));
    if (!targets.size || !candidates.some(supportsImportWitnesses)) return witnesses;
    const targetLanguages = new Set([...targets].map(languageOf));

    const realRoot = await fs.realpath(cwd);
    const imports = new Map<string, string[]>();
    const verified = new Map<string, boolean>();
    let bytesLeft = maxTotalBytes;
    let edgesLeft = maxEdgesVisited;
    function inWorkspace(file: string) {
        return isPathInside(cwd, file) && !path.relative(cwd, file).split(path.sep).includes('node_modules');
    }
    async function regularPath(file: string) {
        if (!inWorkspace(file)) return;
        const real = await fs.realpath(file);
        if (real !== path.join(realRoot, path.relative(cwd, file))) return;
        const stat = await fs.stat(real);
        if (stat.isFile()) return real;
    }
    async function isRegular(file: string) {
        if (!verified.has(file)) verified.set(file, Boolean(await regularPath(file).catch(() => undefined)));
        return verified.get(file);
    }
    async function pythonImports(file: string, text: string) {
        const links = new Set<string>();
        for (const module of pythonModules(text)) {
            for (const option of pythonModulePaths(cwd, file, module)) {
                if (await isRegular(option)) {
                    links.add(option);
                    break;
                }
            }
        }
        return [...links];
    }
    async function moduleText(file: string) {
        const limit = Math.min(bytesLeft, maxFileBytes);
        const known = candidateTexts?.get(file);
        if (known !== undefined) {
            const bytes = Buffer.byteLength(known);
            if (bytes > limit) return;
            bytesLeft -= bytes;
            return known;
        }
        const real = await regularPath(file);
        if (!real) return;
        const handle = await fs.open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.size > limit) return;
            bytesLeft -= stat.size;
            const buffer = Buffer.alloc(stat.size);
            const { bytesRead } = await handle.read(buffer);
            if (bytesRead !== stat.size || (await handle.stat()).size !== stat.size) return;
            verified.set(file, true);
            return buffer.toString('utf8', 0, bytesRead);
        } finally {
            await handle.close();
        }
    }
    async function edges(file: string): Promise<string[]> {
        const cached = imports.get(file);
        if (cached) return cached;
        if (imports.size >= maxFiles || bytesLeft <= 0 || !inWorkspace(file)) return [];
        let links: string[] = [];
        try {
            const text = await moduleText(file);
            if (text !== undefined) links = file.endsWith('.py') ? await pythonImports(file, text) : relativeImports(file, text);
        } catch {
            // Missing, unreadable or unsupported syntax: no static witness.
        }
        imports.set(file, links);
        return links;
    }
    async function record(candidate: string, target: string, via?: string) {
        const files = via ? [path.resolve(cwd, candidate), via, target] : [path.resolve(cwd, candidate), target];
        for (const file of files) {
            if (!await isRegular(file)) return;
        }
        let matches = witnesses.get(target);
        if (!matches) {
            matches = new Map();
            witnesses.set(target, matches);
        }
        if (matches.has(candidate) && via) return;
        matches.set(candidate, files.map(file => normalizePathSeparators(path.relative(cwd, file))));
    }

    for (const candidate of candidates) {
        const language = languageOf(candidate);
        if (!targetLanguages.has(language)) continue;
        const file = path.resolve(cwd, candidate);
        if (language === 'go') {
            if (!declarationSyntaxOf(candidate)?.testFileName.test(normalizePathSeparators(path.relative(cwd, file)))) continue;
            for (const target of targets) {
                if (--edgesLeft < 0) return witnesses;
                if (target !== file && target.endsWith('.go') && path.dirname(target) === path.dirname(file)) await record(candidate, target);
            }
            continue;
        }
        if (!readsImports(candidate)) continue;
        const direct = await edges(file);
        for (const imported of direct) {
            if (--edgesLeft < 0) return witnesses;
            if (imported === file) continue;
            if (targets.has(imported)) await record(candidate, imported);
            for (const target of await edges(imported)) {
                if (--edgesLeft < 0) return witnesses;
                if (target !== file && target !== imported && targets.has(target)) await record(candidate, target, imported);
            }
        }
    }
    return witnesses;
}
