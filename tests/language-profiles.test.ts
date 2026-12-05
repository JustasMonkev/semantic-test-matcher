import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildDocumentProfile, isTestLike, isTestLikeSource } from '../src/services/document-profile.ts';

const profile = (file: string, text: string) => buildDocumentProfile(`/repo/${file}`, text, '/repo');

describe('Go profiles', () => {
    it('collects Go test, benchmark, example and subtest titles but not commented or raw-string ones', () => {
        const test = profile('internal/parser/parser_test.go', [
            'package parser',
            '',
            'import "testing"',
            '',
            '/*',
            'func TestCommentedOut(t *testing.T) {}',
            '*/',
            'func TestParseConfig(t *testing.T) {',
            '\tt.Run("rejects empty input", func(t *testing.T) {})',
            '\tconst doc = `t.Run("not a subtest", nil)`',
            '}',
            '',
            'func BenchmarkParse(b *testing.B) {}',
            'func ExampleParse() {}',
            'func Testify() {}',
            'func (s *AuthSuite) TestLogin() {',
            '\ts.T().Run("rejects expired token", func(t *testing.T) {})',
            '}',
        ].join('\n'));

        assert.equal(test.kind, 'test');
        assert.equal(isTestLike(test), true);
        assert.deepEqual(test.testTitles, [
            'TestParseConfig', 'rejects empty input', 'BenchmarkParse', 'ExampleParse', 'TestLogin', 'rejects expired token',
        ]);
        assert.deepEqual(test.stemTokens, ['parser']);
        assert.deepEqual(test.basenameTokens, ['parser']);
    });

    it('collects capitalised top-level declarations and import paths from a Go source file', () => {
        const source = profile('internal/parser/parser.go', [
            'package parser',
            '',
            'import (',
            '\t// see "commented/line/path"',
            '\t/* "commented/block/path" */',
            '\t"strings"',
            '\tyaml "gopkg.in/yaml/v3"',
            ')',
            '',
            'const (',
            '\tDefaultIndent = 2',
            '\tmaxDepth = 10',
            ')',
            '',
            'type (',
            '\tsettings struct {',
            '\t\tTimeout int',
            '\t}',
            ')',
            '',
            'type Config struct {',
            '\tName string',
            '}',
            '',
            'func (c *Config) Validate() error { return nil }',
            'func ParseConfig(raw string) (*Config, error) { return nil, nil }',
            'func normalize(raw string) string { return strings.TrimSpace(raw) }',
            'func TestServer(t *testing.T) *Config { return nil }',
        ].join('\n'));

        assert.deepEqual(source.exports, ['default', 'indent', 'defaultindent', 'config', 'validate', 'parse', 'parseconfig', 'server', 'testserver']);
        assert.ok(source.pathFamilyTokens.includes('gopkg/in/yaml'));
        assert.ok(!source.pathFamilyTokens.some((token) => token.endsWith('/go') || token.includes('commented')));
        assert.deepEqual(source.basenameTokens, ['parser']);
        assert.equal(isTestLikeSource(source.relativePath, 'func TestServer(t *testing.T) {}'), false);
    });

    it('handles single-line Go declaration parens without swallowing later types and excludes .go from basenameTokens', () => {
        const source = profile('main.go', [
            'package main',
            'var ()',
            'const (DefaultPort = 8080)',
            'type Server struct {',
            '\tAddr string',
            '}',
            'func StartServer() {}',
        ].join('\n'));

        assert.deepEqual(source.exports, ['default', 'port', 'defaultport', 'server', 'start', 'startserver']);
        assert.deepEqual(source.basenameTokens, []);
        assert.deepEqual(profile('invoice_test.go', '').basenameTokens, ['invoice']);
    });
});

describe('Python profiles', () => {
    it('collects pytest functions and classes, ignoring comments and docstrings', () => {
        const test = profile('tests/test_app.py', [
            '"""Tests for the app.',
            '',
            'def test_in_docstring(): not a test',
            '"""',
            'import pytest',
            '',
            '# def test_fake(): it\'s commented out',
            'def test_creates_app(app):',
            '    assert app.name == "flask"',
            '',
            'async def test_async_view(client):',
            '    pass',
            '',
            'class TestBlueprints:',
            '    def test_register(self):',
            '        pass',
        ].join('\n'));

        assert.equal(test.kind, 'test');
        assert.equal(isTestLike(test), true);
        assert.deepEqual(test.testTitles, ['test_creates_app', 'test_async_view', 'TestBlueprints', 'test_register']);
        assert.deepEqual(test.stemTokens, ['app']);
        assert.equal(isTestLikeSource('tests/app_test.py', ''), true);
    });

    it('collects public top-level names, imported names and module paths from a Python source file', () => {
        const source = profile('src/flask/app.py', [
            '# Flask\'s application object',
            'from .globals import request_ctx, g as app_g',
            'from werkzeug.routing import (',
            '    Map,',
            '    Rule,',
            ')',
            'import os.path',
            '',
            'class Flask:',
            '    """The app\'s central object."""',
            '    def test_client(self):',
            '        return make_client(self)',
            '',
            'def _private_helper():',
            '    pass',
            '',
            'async def dispatch_request():',
            '    pass',
        ].join('\n'));

        assert.deepEqual(source.exports, ['flask', 'dispatch', 'request', 'dispatchrequest']);
        assert.deepEqual(source.imports, ['request', 'ctx', 'requestctx', 'map', 'rule']);
        assert.ok(source.pathFamilyTokens.includes('flask/app'));
        assert.ok(source.pathFamilyTokens.includes('werkzeug/routing'));
        assert.ok(source.pathFamilyTokens.includes('os/path'));
        assert.ok(!source.pathFamilyTokens.includes('app/py'));
        assert.deepEqual(source.basenameTokens, ['app']);
        assert.ok(source.contentTokens.includes('werkzeug'));
        assert.deepEqual(source.testTitles, []);
        assert.equal(isTestLike(source), false);
    });

    it('handles escaped quotes inside Python triple-quoted strings', () => {
        const source = profile('src/docs.py', [
            '"""Use \\""" for docs."""',
            "'''And \\''' here.'''",
            'def after_escape():',
            '    pass',
        ].join('\n'));

        assert.deepEqual(source.exports, ['after', 'escape', 'afterescape']);
    });
});

describe('Go and Python fixtures', () => {
    it('never runs Go testdata files and treats pytest conftest files as fixtures', () => {
        assert.equal(isTestLikeSource('internal/parser/testdata/sample_test.go', 'func TestSample(t *testing.T) {}'), false);
        const conftest = profile('tests/conftest.py', 'import pytest\n\n@pytest.fixture\ndef app():\n    return create_app()\n');
        assert.equal(conftest.kind, 'fixture');
        assert.equal(isTestLike(conftest), false);
    });
});

describe('Go and Python profiling cost', () => {
    for (const [file, text] of [
        ['a_test.go', 'const (\n'.repeat(40_000)],
        ['a_test.go', 'import (\n'.repeat(40_000)],
        ['a_test.go', 'func (\n'.repeat(40_000)],
        ['test_a.py', 'from x import (\n'.repeat(40_000)],
        ['test_a.py', `from ${'.'.repeat(100_000)}`],
        ['test_a.py', `from${' '.repeat(100_000)}x`],
    ] as const) {
        it(`profiles ${JSON.stringify(text.slice(0, 16))}... in ${file} quickly`, () => {
            const started = performance.now();
            profile(file, text);

            assert.ok(performance.now() - started < 1000);
        });
    }
});

describe('JS/TS profiles', () => {
    it('keeps path and content tokens that are also Go or Python words', () => {
        const test = profile('tests/go-back.spec.ts', "test('navigates back', () => { self.history.back(); const func = 1; });");

        assert.ok(test.pathFamilyTokens.includes('go/back'));
        assert.ok(test.contentTokens.includes('self') && test.contentTokens.includes('func'));
    });
});
