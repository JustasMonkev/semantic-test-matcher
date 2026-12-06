import { languageOf } from '../utils/files.ts';

interface DeclarationSyntax {
    testFileName: RegExp;
    testAffix: RegExp;
    maskNonCode(text: string): string;
    testTitles(code: string, text: string): string[];
    exportedNames(code: string): string[];
    importedNameLists(code: string): string[];
    importedPaths(code: string, text: string): string[];
}

function blanker(literals: RegExp): (text: string) => string {
    return (text) => text.replace(literals, (literal) => literal.replace(/[^\n]/g, ' '));
}

function captured(match: RegExpMatchArray): string[] {
    return match.slice(1).filter((value): value is string => value !== undefined);
}

const GO_LITERALS = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|`[^`]*`?|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?/g;
const GO_TEST_TITLE = /^func[ \t]+(?:\([^)\n]*\)[ \t]*)?((?:Test|Benchmark|Fuzz|Example)(?![a-z])\w*)[ \t]*\(|(?:\b\w+|\))\.Run\(\s*(?:"((?:\\.|[^"\\\n])+)"|`([^`]+)`)/gm;
const GO_EXPORTED = /^(?:func[ \t]+(?:\([^)\n]*\)[ \t]*)?([A-Z]\w*)|(?:type|var|const)(?:(?:[ \t]+|[ \t]*\([ \t]*)([A-Z]\w*)|[ \t]*\([ \t]*\r?\n([\s\S]*?)(?:^\)|(?![\s\S]))))/gm;
const GO_GROUPED_EXPORTED = /^\t([A-Z]\w*)/gm;
const GO_IMPORT = /^import[ \t]*(?:\([^)]*\)?|[^\n]*)/gm;

const PYTHON_LITERALS = /#[^\n]*|'''(?:\\[\s\S]|[^\\])*?(?:'''|$)|"""(?:\\[\s\S]|[^\\])*?(?:"""|$)|'(?:\\.|[^'\\\n])*'?|"(?:\\.|[^"\\\n])*"?/g;
const PYTHON_TEST_TITLE = /^[ \t]*(?:(?:async[ \t]+)?def[ \t]+(test\w*)|class[ \t]+(Test\w*))/gm;
const PYTHON_PUBLIC = /^(?:(?:async[ \t]+)?def|class)[ \t]+([A-Za-z]\w*)/gm;
const PYTHON_IMPORT = /^[ \t]*(?:from[ \t]+([\w.]+)[ \t]+import[ \t]+(\([^)]*\)?|[^\n]*)|import[ \t]+([^\n]+))/gm;

const GO: DeclarationSyntax = {
    testFileName: /^(?!(?:.*\/)?testdata\/).*_test\.go$/,
    testAffix: /_test$/,
    maskNonCode: blanker(GO_LITERALS),
    testTitles: (code, text) => Array.from(text.matchAll(GO_TEST_TITLE))
        .filter((match) => code[match.index] === text[match.index])
        .flatMap(captured),
    exportedNames: (code) => Array.from(code.matchAll(GO_EXPORTED)).flatMap((match) => match[3] === undefined
        ? captured(match)
        : Array.from(match[3].matchAll(GO_GROUPED_EXPORTED)).flatMap(captured)),
    importedNameLists: () => [],
    importedPaths: (code, text) => Array.from(code.matchAll(GO_IMPORT)).flatMap((match) =>
        Array.from(text.slice(match.index, match.index + match[0].length).matchAll(/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"([^"\n]+)"/g)).flatMap(captured)),
};

const PYTHON: DeclarationSyntax = {
    testFileName: /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/,
    testAffix: /^test_|_test$/,
    maskNonCode: blanker(PYTHON_LITERALS),
    testTitles: (code) => Array.from(code.matchAll(PYTHON_TEST_TITLE)).flatMap(captured),
    exportedNames: (code) => Array.from(code.matchAll(PYTHON_PUBLIC)).flatMap(captured),
    importedNameLists: (code) => Array.from(code.matchAll(PYTHON_IMPORT), (match) => match[2]).filter((list) => list !== undefined),
    importedPaths: (code) => Array.from(code.matchAll(PYTHON_IMPORT)).flatMap((match) => match[1] !== undefined
        ? [match[1]]
        : match[3].split(',').map((entry) => entry.trim().split(/\s+/)[0])),
};

export function pythonImportStatements(text: string) {
    return PYTHON.maskNonCode(text).matchAll(PYTHON_IMPORT);
}

export function declarationSyntaxOf(filePath: string): DeclarationSyntax | undefined {
    const language = languageOf(filePath);
    return language === 'go' ? GO : language === 'python' ? PYTHON : undefined;
}
