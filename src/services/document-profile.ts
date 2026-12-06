import path from 'node:path';
import { interleaveUniqueTokens } from '../utils/arrays.ts';
import { languageOf } from '../utils/files.ts';
import { normalizePathSeparators } from '../utils/paths.ts';
import { canonicalizeToken, splitIntoParts, tokenizeText, uniqueTokens } from './text-utils.ts';
import { collectNodeSubtestTitles } from './node-subtest-titles.ts';
import { declarationSyntaxOf } from './language-syntax.ts';
import { collectChangedLines, type ChangedLines } from './unified-diff.ts';

export type DocumentKind = 'source' | 'test' | 'fixture' | 'unknown';

export interface DocumentProfile {
    absolutePath: string;
    relativePath: string;
    basename: string;
    basenameTokens: string[];
    stemTokens: string[];
    pathFamilyTokens: string[];
    phraseTokens: string[];
    rareAnchorTokens: string[];
    changeTokens: string[];
    changePhraseTokens: string[];
    kind: DocumentKind;
    exports: string[];
    imports: string[];
    testNames: string[];
    testTitles: string[];
    commandTokens: string[];
    optionTokens: string[];
    contentTokens: string[];
    lateCallTokens: string[];
    semanticTokens: string[];
    diffExcerpt: string;
    summary: string;
    preview: string;
}

const GENERIC_PATH_SEGMENTS = new Set([
    'src', 'test', 'tests', 'lib', 'dist', 'build', 'package', 'packages', 'packag', 'fixture', 'fixtures',
    'playwright', 'core', 'spec', 'ts', 'js', 'mjs', 'cjs', 'mts', 'cts', 'util', 'utils',
]);

const RARE_ANCHOR_PATTERNS = [
    /\bgetByTestIdSelector\b/gi,
    /\bgetByTestId\b/gi,
    /\btestIdAttributeName\b/gi,
    /\bresolveCLIConfigForMCP\b/gi,
    /\bdotenvFileLoader\b/gi,
    /\bmcpCommand\b/gi,
    /\bbrowserName\b/gi,
    /\btoolListChanged\b/gi,
    /\bbrowser_get_config\b/gi,
    /--test-id-attribute/gi,
    /data-testid/gi,
    /data-tid/gi,
    /my-test-id/gi,
    /\bcodegen\b/gi,
];

const GENERIC_ANCHOR_TOKENS = new Set(['id', 'name', 'selector', 'attribute', 'config', 'browser', 'command', 'option']);
const GENERIC_CHANGE_TOKENS = new Set([...GENERIC_ANCHOR_TOKENS, 'is']);
const INTERNAL_ANCHOR_FRAGMENT = /(selector|attribute)/i;
const SHORT_PHRASE_PARTS_KEPT = new Set(['cli', 'mcp', 'sse', 'cdp']);
const MIN_STANDALONE_PHRASE_PART_LENGTH = 6;
const MAX_PHRASE_WINDOW = 4;
const MAX_PATH_FAMILY_DEPTH = 3;

const MAX_SEMANTIC_TOKENS = 72;
const MAX_CHANGE_SEMANTIC_TOKENS = 24;
const MAX_CHANGE_TOKENS = 64;
const MAX_CHANGE_PHRASE_TOKENS = 96;
const MAX_PHRASE_TOKENS = 128;
const MAX_RARE_ANCHOR_TOKENS = 96;
const MAX_PATH_FAMILY_TOKENS = 96;
const MAX_CONTENT_TOKENS = 64;
const MAX_LATE_CALL_TOKENS = 128;
const MAX_PYTHON_LATE_TOKENS = 512;
const MAX_TITLE_LENGTH = 160;
const MAX_PREVIEW_LENGTH = 160;

const NOT_AFTER_IDENTIFIER_OR_DOT = '(?<![\\w$.])';
const TEST_FUNCTION = '(?:Deno\\.test|test|it|describe)';
const TEST_MODIFIERS = '(?:\\.(?:describe|only|skip|ignore|todo|fixme|fail|failing|slow|serial|parallel|concurrent|sequential))*';
const TAGGED_TEMPLATE_TABLE = '`[^`]{0,4000}`';
const BOUNDED_CALL_ARGUMENTS = '\\((?:[^()]|\\([^()]{0,400}\\)){0,4000}\\)';
const PARAMETRIZED_CALL = `(?:\\.(?:each|for|skipIf|runIf)(?:${TAGGED_TEMPLATE_TABLE}|${BOUNDED_CALL_ARGUMENTS}))?`;
const QUOTED_TITLE_ARGUMENT = /\s*\(\s*(?:(?<quote>['"])(?<title>(?:\\[\s\S]|(?!\k<quote>|\\)[^\r\n])+)\k<quote>|`(?<template>(?:\\[\s\S]|[^`\\])+)`)/.source;
const TEST_TITLE_PATTERN = new RegExp(
    NOT_AFTER_IDENTIFIER_OR_DOT + TEST_FUNCTION + TEST_MODIFIERS + PARAMETRIZED_CALL + QUOTED_TITLE_ARGUMENT,
    'g'
);

const TEST_FILE_NAME = /(?:\.(?:test|spec)|_test)\.[cm]?[jt]sx?$/i;
const FIXTURE_PATH = /(^|\/)(fixture|fixtures|__fixtures__)\//i;
const FIXTURE_FILE_NAME = /\.(fixture)\.[cm]?[jt]sx?$|(?:^|\/)conftest\.py$/i;
const TEST_DIRECTORY_PATH = /(^|\/)(test|tests|__tests__)\//i;

const KEYWORDS_FOLLOWED_BY_EXPRESSION = new Set([
    'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await',
]);
const KEYWORDS_FOLLOWED_BY_STATEMENT = new Set(['if', 'while', 'for', 'with']);
const IDENTIFIER_CHARACTER = /[\w$]/;

function splitPhraseParts(value: string): string[] {
    return value
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .split(/[^A-Za-z0-9]+/)
        .filter(Boolean);
}

function normalizePhrasePart(part: string): string | undefined {
    const normalized = part.toLowerCase().replace(/[^a-z0-9]+/g, '');
    const isMeaningful = normalized.length >= 2 && !/^\d+$/.test(normalized);
    return isMeaningful ? normalized : undefined;
}

function singularizePythonPhrasePart(part: string): string {
    if (part.endsWith('ies') && part.length > 4 && part !== 'cookies') {
        return `${part.slice(0, -3)}y`;
    }
    if (/(?:ss|x|z|ch|sh)es$/.test(part) && part.length > 4) {
        return part.slice(0, -2);
    }
    if (part.endsWith('s') && part.length > 3 && !part.endsWith('ss') && !part.endsWith('us') && !part.endsWith('is')) {
        return part.slice(0, -1);
    }
    return part;
}

function phraseTokensOf(value: string, singularize = false): string[] {
    const parts = splitPhraseParts(value)
        .map(normalizePhrasePart)
        .filter((part): part is string => part !== undefined)
        .map((part) => singularize ? singularizePythonPhrasePart(part) : part);

    const standaloneParts = parts.filter((part) =>
        part.length >= MIN_STANDALONE_PHRASE_PART_LENGTH || SHORT_PHRASE_PARTS_KEPT.has(part)
    );
    const joinedWindows: string[] = [];
    for (let size = 2; size <= Math.min(MAX_PHRASE_WINDOW, parts.length); size += 1) {
        for (let start = 0; start + size <= parts.length; start += 1) {
            joinedWindows.push(parts.slice(start, start + size).join(''));
        }
    }
    return uniqueTokens([...standaloneParts, ...joinedWindows]);
}

function identifierTokens(value: string, singularize = false): string[] {
    return uniqueTokens([...tokenizeText(value), ...phraseTokensOf(value, singularize)]);
}

function collectCaptures(text: string, pattern: RegExp, toTokens: (captured: string) => string[] = tokenizeText): string[] {
    const tokens: string[] = [];
    for (const match of text.matchAll(pattern)) {
        if (match[1]) {
            tokens.push(...toTokens(match[1]));
        }
    }
    return uniqueTokens(tokens);
}

function originalNamesInBraceList(list: string, singularize = false): string[] {
    return list
        .split(',')
        .map((entry) => entry.split(/\s+as\s+/i)[0].trim())
        .filter(Boolean)
        .flatMap((entry) => identifierTokens(entry, singularize));
}

function collectExportedSymbols(text: string): string[] {
    return uniqueTokens([
        ...collectCaptures(text, /export\s+(?:declare\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)/g, identifierTokens),
        ...collectCaptures(text, /export\s+(?:class|interface|type|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/g, identifierTokens),
        ...collectCaptures(text, /export\s+(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)/g, identifierTokens),
        ...collectCaptures(text, /export\s*{\s*([^}]+)\s*}/g, originalNamesInBraceList),
    ]);
}

function collectImportedSymbols(text: string): string[] {
    return uniqueTokens([
        ...collectCaptures(text, /import\s+{([^}]+)}\s+from\s+['"][^'"]+['"]/g, originalNamesInBraceList),
        ...collectCaptures(text, /import\s+([A-Za-z_][A-Za-z0-9_]*)\s+from\s+['"][^'"]+['"]/g, identifierTokens),
    ]);
}

function collectImportedPaths(text: string): string[] {
    return uniqueTokens(
        Array.from(text.matchAll(/(?:from|require\s*\()\s*['"]([^'"]+)['"]/g))
            .map((match) => match[1]?.trim())
            .filter((value): value is string => Boolean(value))
    );
}

function maskNonCode(text: string): string {
    let masked = '';
    let previousCodeCharacter = '';
    let lastWord = '';
    let lastClosedParenEndedStatementHead = false;
    const openParensAreStatementHeads: boolean[] = [];

    const slashStartsRegex = () => {
        if (previousCodeCharacter === ')') {
            return lastClosedParenEndedStatementHead;
        }
        if (IDENTIFIER_CHARACTER.test(previousCodeCharacter)) {
            return KEYWORDS_FOLLOWED_BY_EXPRESSION.has(lastWord);
        }
        return previousCodeCharacter !== ']';
    };

    let index = 0;
    while (index < text.length) {
        const character = text[index];
        const next = text[index + 1];

        const startsComment = character === '/' && (next === '/' || next === '*');
        if (startsComment) {
            const close = next === '/' ? text.indexOf('\n', index) : text.indexOf('*/', index + 2);
            const end = close === -1 ? text.length : next === '/' ? close : close + 2;
            masked += text.slice(index, end).replace(/[^\n]/g, ' ');
            index = end;
            continue;
        }

        const startsLiteral = character === '"' || character === "'" || character === '`' || (character === '/' && slashStartsRegex());
        if (startsLiteral) {
            const spansLines = character === '`';
            let end = index + 1;
            while (end < text.length && text[end] !== character && (spansLines || text[end] !== '\n')) {
                end += text[end] === '\\' ? 2 : 1;
            }
            end = Math.min(end, text.length);
            const closed = text[end] === character;
            masked += character + text.slice(index + 1, end).replace(/[^\n]/g, 'x') + (closed ? character : '');
            index = closed ? end + 1 : end;
            previousCodeCharacter = 'x';
            lastWord = '';
            continue;
        }

        masked += character;
        if (IDENTIFIER_CHARACTER.test(character)) {
            const continuesWord = IDENTIFIER_CHARACTER.test(text[index - 1] ?? '');
            lastWord = continuesWord ? lastWord + character : character;
        } else if (character === '(') {
            const opensStatementHead = IDENTIFIER_CHARACTER.test(previousCodeCharacter) && KEYWORDS_FOLLOWED_BY_STATEMENT.has(lastWord);
            openParensAreStatementHeads.push(opensStatementHead);
        } else if (character === ')') {
            lastClosedParenEndedStatementHead = openParensAreStatementHeads.pop() ?? false;
        }
        if (!/\s/.test(character)) {
            previousCodeCharacter = character;
        }
        index += 1;
    }
    return masked;
}

function collectScriptTestTitles(text: string, filePath: string): string[] {
    if (!/\b(?:test|describe|it)\b/.test(text) || !/['"`]/.test(text)) return [];
    const code = maskNonCode(text);
    const titles: Array<{ index: number; title: string }> = [];
    for (const match of text.matchAll(TEST_TITLE_PATTERN)) {
        const title = (match.groups?.title ?? match.groups?.template)?.trim();
        if (!title || code[match.index] !== text[match.index]) continue;
        // A member split across lines is not a bare global test call.
        let previous = match.index - 1;
        while (previous >= 0 && /\s/.test(code[previous])) previous--;
        if (code[previous] !== '.') titles.push({ index: match.index, title });
    }
    const nodeModule = /(['"])node:test\1/.test(text) && /\b(?:import|require)\b/.test(code);
    const memberTest = /\.\s*test\s*\(/.test(code);
    const bareParent = /(?<![\w$.])(?:test|it)\s*(?:\.\s*(?:only|skip|todo)\s*)?\(/.test(code);
    if (nodeModule || memberTest && bareParent) {
        titles.push(...collectNodeSubtestTitles(text, filePath));
        titles.sort((a, b) => a.index - b.index);
    }
    return titles.map(({ title }) => title);
}

function collectStemTokens(basename: string): string[] {
    const stem = basename
        .replace(/\.[^.]+$/u, '')
        .replace(declarationSyntaxOf(basename)?.testAffix ?? /\.(test|spec)$/iu, '');

    return uniqueTokens(
        splitIntoParts(stem)
            .map((token) => canonicalizeToken(token, { keepStopWords: true }))
            .filter((token): token is string => Boolean(token))
    );
}

function collectCommandTokens(text: string): string[] {
    return collectCaptures(text, /\.\s*command\s*\(\s*['"`]([^'"`]{1,160})['"`]/g);
}

function collectOptionTokens(text: string): string[] {
    return uniqueTokens(
        Array.from(text.matchAll(/--[a-z0-9][a-z0-9-]*/gi))
            .map((match) => match[0].replace(/^--/, ''))
            .flatMap(tokenizeText)
    );
}

function withoutTemplateExpressions(value: string): string {
    return value.replace(/\$\{[^}]+\}/g, ' ').trim();
}

function isPhraseWorthyIdentifier(identifier: string, isPython = false): boolean {
    if (isPython) {
        return /[A-Z]/.test(identifier) || /[a-z0-9]_[a-z0-9]/i.test(identifier) || identifier.length >= 12;
    }
    return /[A-Z]/.test(identifier) || identifier.length >= 12;
}

function isPhraseWorthyString(value: string, isPython = false): boolean {
    if (!value || /^internal:/i.test(value)) {
        return false;
    }
    if (isPython && /^[A-Za-z0-9_./:-]{3,60}$/.test(value)) {
        return true;
    }
    return /[A-Z:-]/.test(value) || /(testid|selector|codegen|locator|mcp|config|timeout|browser)/i.test(value);
}

function collectPhraseTokens(text: string, relativePath: string, isPython = false, code = text): string[] {
    const identifierSource = isPython ? code : text;
    const identifiers = Array.from(identifierSource.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g), (match) => match[0])
        .filter((identifier) => isPhraseWorthyIdentifier(identifier, isPython));
    const strings = Array.from(text.matchAll(/['"`]([^'"`\n]{2,240})['"`]/g), (match) => withoutTemplateExpressions(match[1]))
        .filter((value) => isPhraseWorthyString(value, isPython));
    const values = [path.basename(relativePath), ...identifiers, ...strings];
    return uniqueTokens(values.flatMap((value) => phraseTokensOf(value, isPython))).slice(0, MAX_PHRASE_TOKENS);
}

function anchorTokensIn(values: string[]): string[] {
    const anchors = values.flatMap((value) =>
        RARE_ANCHOR_PATTERNS.flatMap((pattern) => Array.from(value.matchAll(pattern), (match) => match[0]))
    );
    return uniqueTokens(anchors.flatMap((anchor) => identifierTokens(anchor))).filter((token) => !GENERIC_ANCHOR_TOKENS.has(token));
}

function collectRareAnchorTokens(text: string, relativePath: string): string[] {
    return anchorTokensIn([relativePath, path.basename(relativePath), text])
        .filter((token) => !INTERNAL_ANCHOR_FRAGMENT.test(token))
        .slice(0, MAX_RARE_ANCHOR_TOKENS);
}

function pathSegments(value: string): string[] {
    const segments = normalizePathSeparators(value)
        .split('/')
        .flatMap((segment) => segment.split(/[._-]+/))
        .map((segment) => canonicalizeToken(segment, { keepStopWords: true }))
        .filter((segment): segment is string => Boolean(segment));

    return uniqueTokens(segments.filter((segment) => !GENERIC_PATH_SEGMENTS.has(segment)));
}

function pathFamilies(segments: string[]): string[] {
    const families: string[] = [];
    for (let size = 1; size <= Math.min(MAX_PATH_FAMILY_DEPTH, segments.length); size += 1) {
        for (let start = 0; start + size <= segments.length; start += 1) {
            families.push(segments.slice(start, start + size).join('/'));
        }
    }
    return uniqueTokens(families);
}

function collectPathFamilyTokens(identityPath: string, importedPaths: string[]): string[] {
    const paths = [identityPath, ...importedPaths];
    return uniqueTokens(paths.flatMap((value) => pathFamilies(pathSegments(value)))).slice(0, MAX_PATH_FAMILY_TOKENS);
}

const CHANGE_SIGNAL_PATTERNS = {
    identifier: /\b[A-Za-z_][A-Za-z0-9_]*\b/g,
    quotedString: /['"`]([^'"`\n]{1,240})['"`]/g,
    cliOption: /--[a-z0-9][a-z0-9-]*/gi,
    slashPath: /\b(?:\.{0,2}\/)?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\b/g,
    namespacedName: /\b[a-z-]+:[a-z-]+\b/gi,
};

function collectChangeSignalValues(changedLines: string[]): string[] {
    const values: string[] = [];
    const addMatches = (line: string, pattern: RegExp) => {
        for (const match of line.matchAll(pattern)) {
            const value = match[0].trim();
            if (value) {
                values.push(value);
            }
        }
    };

    for (const line of changedLines) {
        addMatches(line, CHANGE_SIGNAL_PATTERNS.identifier);
        for (const match of line.matchAll(CHANGE_SIGNAL_PATTERNS.quotedString)) {
            const value = withoutTemplateExpressions(match[1]);
            if (value) {
                values.push(value);
            }
        }
        addMatches(line, CHANGE_SIGNAL_PATTERNS.cliOption);
        addMatches(line, CHANGE_SIGNAL_PATTERNS.slashPath);
        addMatches(line, CHANGE_SIGNAL_PATTERNS.namespacedName);
    }
    return values;
}

function countOccurrences(tokens: string[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const token of tokens) {
        counts.set(token, (counts.get(token) ?? 0) + 1);
    }
    return counts;
}

function tokensWhoseCountChanged(changedLines: ChangedLines, tokensOf: (lines: string[]) => string[]): string[] {
    const added = tokensOf(changedLines.added);
    const removed = tokensOf(changedLines.removed);
    const addedCounts = countOccurrences(added);
    const removedCounts = countOccurrences(removed);

    const changedTokens = uniqueTokens([...added, ...removed].filter(
        (token) => addedCounts.get(token) !== removedCounts.get(token)
    ));
    const onlyMovedTokens = uniqueTokens(added.filter((token) => removedCounts.has(token)));
    return changedTokens.length ? changedTokens : onlyMovedTokens;
}

function isUsefulChangeToken(token: string): boolean {
    const canonicalToken = canonicalizeToken(token);
    return Boolean(canonicalToken && !GENERIC_CHANGE_TOKENS.has(canonicalToken));
}

const HUNK_NEW_START = /^@@ -\d+(?:,\d+)? \+(\d+)/;

type DiffSide = '+' | '-';

function scanPythonLine(line: string, openQuote: string): { code: string; openQuote: string } {
    let quote = openQuote;
    for (let index = 0; index < line.length; index += 1) {
        const character = line[index];
        if (quote) {
            if (character === '\\') {
                index += 1;
            } else if (line.startsWith(quote, index)) {
                index += quote.length - 1;
                quote = '';
            }
        } else if (character === '\'' || character === '"') {
            quote = line.startsWith(character.repeat(3), index) ? character.repeat(3) : character;
            index += quote.length - 1;
        } else if (character === '#') {
            return { code: line.slice(0, index), openQuote: '' };
        }
    }
    return { code: line, openQuote: quote.length === 3 ? quote : '' };
}

function stripPythonDiffComments(changedLines: ChangedLines, text: string): ChangedLines {
    const openQuoteAtLine: string[] = [];
    let openQuote = '';
    for (const line of text.split(/\r?\n/)) {
        openQuoteAtLine.push(openQuote);
        openQuote = scanPythonLine(line, openQuote).openQuote;
    }
    const stripped: Record<DiffSide, Map<string, string[]>> = { '+': new Map(), '-': new Map() };
    const state: Record<DiffSide, string> = { '+': '', '-': '' };
    for (const line of changedLines.hunks) {
        const newStart = HUNK_NEW_START.exec(line);
        if (newStart) {
            state['+'] = state['-'] = openQuoteAtLine[Number(newStart[1]) - 1] ?? '';
            continue;
        }
        const marker = line[0];
        const sides: DiffSide[] = marker === ' ' ? ['+', '-'] : marker === '+' || marker === '-' ? [marker] : [];
        for (const side of sides) {
            const scanned = scanPythonLine(line.slice(1), state[side]);
            state[side] = scanned.openQuote;
            if (marker === side) {
                stripped[side].set(line.slice(1), [...(stripped[side].get(line.slice(1)) ?? []), scanned.code]);
            }
        }
    }
    const strip = (lines: string[], side: DiffSide) => lines.map((line) => stripped[side].get(line)?.shift() ?? line);
    return { added: strip(changedLines.added, '+'), removed: strip(changedLines.removed, '-'), hunks: changedLines.hunks };
}

function collectPythonChangeTokens(changedLines: ChangedLines, tokensOf: (lines: string[]) => string[], limit: number): string[] {
    return uniqueTokens([
        ...tokensWhoseCountChanged(changedLines, tokensOf),
        ...tokensOf([...changedLines.added, ...changedLines.removed]),
    ]).slice(0, limit);
}

function collectChangeTokens(changedLines: ChangedLines, isPython = false): string[] {
    const tokensOf = (lines: string[]) => collectChangeSignalValues(lines)
        .flatMap(tokenizeText)
        .filter(isUsefulChangeToken);
    if (isPython) {
        return collectPythonChangeTokens(changedLines, tokensOf, MAX_CHANGE_TOKENS);
    }
    return tokensWhoseCountChanged(changedLines, tokensOf).slice(0, MAX_CHANGE_TOKENS);
}

function collectChangePhraseTokens(changedLines: ChangedLines, relativePath: string, isPython = false): string[] {
    const tokensOf = (lines: string[]) => {
        const values = collectChangeSignalValues(lines);
        return [
            ...values.flatMap((value) => phraseTokensOf(value, isPython)),
            ...anchorTokensIn([relativePath, path.basename(relativePath), ...values]).slice(0, MAX_RARE_ANCHOR_TOKENS),
        ].filter(isUsefulChangeToken);
    };
    if (isPython) {
        return collectPythonChangeTokens(changedLines, tokensOf, MAX_CHANGE_PHRASE_TOKENS);
    }
    return tokensWhoseCountChanged(changedLines, tokensOf).slice(0, MAX_CHANGE_PHRASE_TOKENS);
}

function blankClosedLiteral(literal: string, closingQuote?: string): string {
    return closingQuote ? ' ' : literal;
}

function stripCommentsAndStrings(text: string): string {
    return text
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/\/\/.*$/gm, ' ')
        .replace(/'(?:[^'\\]|\\.)*(')?/g, blankClosedLiteral)
        .replace(/"(?:[^"\\]|\\.)*(")?/g, blankClosedLiteral)
        .replace(/`(?:[^`\\]|\\.)*(`)?/g, blankClosedLiteral);
}

function collectLateCallTokens(code: string, keptContentTokens: string[]): string[] {
    const calledNames = /\b((?:[A-Za-z_$][A-Za-z0-9_$]*\s*(?:\?\.|\.)\s*)*[A-Za-z_$][A-Za-z0-9_$]*)\s*(?:\?\.)?\(/g;
    const tokens = Array.from(code.matchAll(calledNames)).flatMap((match) => tokenizeText(match[1]));
    const alreadyKept = new Set(keptContentTokens);
    return uniqueTokens(tokens)
        .filter((token) => !alreadyKept.has(token))
        .slice(0, MAX_LATE_CALL_TOKENS);
}

function collectPythonLateTokens(code: string, text: string, allContentTokens: string[], keptContentTokens: string[]): string[] {
    const alreadyKept = new Set(keptContentTokens);
    const lateIdentifiers = Array.from(code.matchAll(/\b[A-Za-z_][A-Za-z0-9_]*\b/g), (match) => match[0])
        .filter((identifier) => isPhraseWorthyIdentifier(identifier, true));
    const literalValues = Array.from(text.matchAll(/['"]([^'"\n]{3,60})['"]/g), (match) => match[1])
        .filter((value) => /^[A-Za-z0-9_./:-]{3,60}$/.test(value));
    const tokens = [
        ...allContentTokens.slice(keptContentTokens.length),
        ...literalValues.flatMap(tokenizeText),
        ...lateIdentifiers.flatMap((value) => phraseTokensOf(value, true)),
        ...literalValues.flatMap((value) => phraseTokensOf(value, true)),
    ];
    return uniqueTokens(tokens)
        .filter((token) => !alreadyKept.has(token))
        .slice(0, MAX_PYTHON_LATE_TOKENS);
}

function collectDeclarations(relativePath: string, text: string, isPython: boolean) {
    const syntax = declarationSyntaxOf(relativePath);
    if (!syntax) {
        return {
            code: stripCommentsAndStrings(text),
            exports: collectExportedSymbols(text),
            imports: collectImportedSymbols(text),
            importedPaths: collectImportedPaths(text),
            rawTestTitles: collectScriptTestTitles(text, relativePath),
        };
    }
    const code = syntax.maskNonCode(text);
    return {
        code,
        exports: uniqueTokens(syntax.exportedNames(code).flatMap((name) => identifierTokens(name, isPython))),
        imports: uniqueTokens(syntax.importedNameLists(code).flatMap((list) => originalNamesInBraceList(list, isPython))),
        importedPaths: syntax.importedPaths(code, text),
        rawTestTitles: hasTestFileName(relativePath) ? syntax.testTitles(code, text) : [],
    };
}

function determineKind(relativePath: string): DocumentKind {
    const normalized = normalizePathSeparators(relativePath);
    if (hasTestFileName(normalized)) {
        return 'test';
    }
    if (FIXTURE_PATH.test(normalized) || FIXTURE_FILE_NAME.test(normalized)) {
        return 'fixture';
    }
    if (TEST_DIRECTORY_PATH.test(normalized)) {
        return 'test';
    }
    return 'source';
}

type TokenListField = { [K in keyof DocumentProfile]: DocumentProfile[K] extends string[] ? K : never }[keyof DocumentProfile];

const SUMMARY_SECTIONS: Array<{ label: string; field: TokenListField; limit: number; separator?: string }> = [
    { label: 'changes', field: 'changePhraseTokens', limit: 8 },
    { label: 'exports', field: 'exports', limit: 8 },
    { label: 'imports', field: 'imports', limit: 8 },
    { label: 'tests', field: 'testNames', limit: 4, separator: ' | ' },
    { label: 'commands', field: 'commandTokens', limit: 6 },
    { label: 'options', field: 'optionTokens', limit: 8 },
    { label: 'paths', field: 'pathFamilyTokens', limit: 6 },
    { label: 'anchors', field: 'rareAnchorTokens', limit: 8 },
];

const SUBJECT_BY_KIND: Record<DocumentKind, string> = {
    test: 'test file',
    fixture: 'fixture file',
    source: 'source module',
    unknown: 'source module',
};

function createSummary(profile: Omit<DocumentProfile, 'summary' | 'preview'>): string {
    const focus = profile.semanticTokens.slice(0, 12).join(', ') || profile.basenameTokens.join(', ');
    const lines = [`${SUBJECT_BY_KIND[profile.kind]} about ${focus}`];
    for (const { label, field, limit, separator = ', ' } of SUMMARY_SECTIONS) {
        const values = profile[field];
        if (values.length) {
            lines.push(`${label}: ${values.slice(0, limit).join(separator)}`);
        }
    }
    return lines.join('\n');
}

function hasTestFileName(relativePath: string): boolean {
    const normalized = normalizePathSeparators(relativePath);
    return (declarationSyntaxOf(normalized)?.testFileName ?? TEST_FILE_NAME).test(normalized);
}

export function isTestLikeSource(relativePath: string, text: string): boolean {
    return hasTestFileName(relativePath)
        || (!declarationSyntaxOf(relativePath) && determineKind(relativePath) !== 'fixture' && collectScriptTestTitles(text, relativePath).length > 0);
}

export function isTestLike(profile: DocumentProfile): boolean {
    return hasTestFileName(profile.relativePath) || (profile.kind !== 'fixture' && profile.testTitles.length > 0);
}

export function buildDocumentProfile(
    filePath: string,
    text: string,
    cwd = process.cwd(),
    diffText?: string,
    diffRoot?: string
): DocumentProfile {
    const absolutePath = path.resolve(cwd, filePath);
    const relativePath = normalizePathSeparators(path.relative(cwd, absolutePath));
    const basename = path.basename(absolutePath);
    const isPython = languageOf(relativePath) === 'python';
    const identityPath = declarationSyntaxOf(relativePath) ? relativePath.replace(/\.\w+$/, '') : relativePath;
    const basenameTokens = tokenizeText(path.basename(identityPath));
    const stemTokens = collectStemTokens(basename);
    const { code, exports, imports, importedPaths, rawTestTitles } = collectDeclarations(relativePath, text, isPython);
    const pathFamilyTokens = collectPathFamilyTokens(identityPath, importedPaths);
    const changedLines = collectChangedLines(diffText, relativePath, cwd, diffRoot);
    const hasChangedLines = changedLines.added.length > 0 || changedLines.removed.length > 0;
    const changeLines = isPython && hasChangedLines ? stripPythonDiffComments(changedLines, text) : changedLines;
    const changeTokens = hasChangedLines ? collectChangeTokens(changeLines, isPython) : [];
    const changePhraseTokens = hasChangedLines ? collectChangePhraseTokens(changeLines, relativePath, isPython) : [];
    const testTitles = uniqueTokens(rawTestTitles.map((title) => title.slice(0, MAX_TITLE_LENGTH)));
    const testNames = uniqueTokens(testTitles.flatMap((title) => identifierTokens(title, isPython)));
    const commandTokens = collectCommandTokens(text);
    const optionTokens = collectOptionTokens(text);
    const rareAnchorTokens = collectRareAnchorTokens(text, relativePath);
    const allContentTokens = uniqueTokens(tokenizeText(code));
    const contentTokens = allContentTokens.slice(0, MAX_CONTENT_TOKENS);
    const basePhraseTokens = collectPhraseTokens(text, relativePath, isPython, code);
    const phraseTokens = isPython && hasChangedLines
        ? uniqueTokens([...changePhraseTokens, ...basePhraseTokens]).slice(0, MAX_PHRASE_TOKENS)
        : basePhraseTokens;
    const lateCallTokens = isPython
        ? collectPythonLateTokens(code, text, allContentTokens, contentTokens)
        : collectLateCallTokens(code, contentTokens);

    const changeSemanticTokens = uniqueTokens([...changeTokens, ...changePhraseTokens]).slice(0, MAX_CHANGE_SEMANTIC_TOKENS);
    const semanticTokens = [
        ...changeSemanticTokens,
        ...interleaveUniqueTokens(
            [
                basenameTokens,
                stemTokens,
                pathFamilyTokens,
                exports,
                imports,
                testNames,
                commandTokens,
                optionTokens,
                rareAnchorTokens,
                allContentTokens,
            ],
            MAX_SEMANTIC_TOKENS - changeSemanticTokens.length
        ),
    ];

    const profile = {
        absolutePath,
        relativePath,
        basename,
        basenameTokens,
        stemTokens,
        pathFamilyTokens,
        phraseTokens,
        rareAnchorTokens,
        changeTokens,
        changePhraseTokens,
        kind: determineKind(relativePath),
        exports,
        imports,
        testNames,
        testTitles,
        commandTokens,
        optionTokens,
        contentTokens,
        lateCallTokens,
        semanticTokens,
        diffExcerpt: changedLines.hunks.join('\n'),
    };
    const summary = createSummary(profile);

    return {
        ...profile,
        summary,
        preview: (summary.split('\n')[0] || relativePath).slice(0, MAX_PREVIEW_LENGTH),
    };
}
