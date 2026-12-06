import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildDocumentProfile } from '../src/services/document-profile.ts';
import { rankMatches, selectMatches, type MatchCandidate, type RankedMatchCandidate } from '../src/services/match.ts';

function makeCandidate(file: string, text: string, cwd: string): RankedMatchCandidate {
    const profile = buildDocumentProfile(`${cwd}/${file}`, text, cwd);
    return {
        file,
        preview: profile.preview,
        profile,
    };
}

function scoredCandidate(file: string, structuralScore: number): MatchCandidate {
    return {
        file,
        score: structuralScore,
        preview: file,
        structuralScore,
        stemScore: 0,
        basenameScore: 0,
        semanticScore: 0,
        anchorScore: 0,
        interfaceScore: 0,
        phraseScore: 0,
        pathFamilyScore: 0,
        changeScore: 0,
    };
}

describe('Python adaptive selection', () => {
    it('retains behavioral neighbors below 0.2 when a single name twin clears the floor, even beside other languages', () => {
        const matches = [
            scoredCandidate('tests/test_dependencies_utils.py', 0.26),
            scoredCandidate('tests/test_union_form_normalization.py', 0.13),
            scoredCandidate('tests/test_form_nullable.py', 0.12),
            scoredCandidate('tests/test_file_nullable.py', 0.11),
            scoredCandidate('tests/test_unrelated_alpha.py', 0.03),
            scoredCandidate('tests/test_unrelated_beta.py', 0.01),
            scoredCandidate('web/app.test.ts', 0),
        ];
        const selection = selectMatches(matches, undefined, 'adaptive', 'heuristics', undefined, 'fastapi/dependencies/utils.py');
        assert.deepEqual(selection.results.map((entry) => entry.file), [
            'tests/test_dependencies_utils.py',
            'tests/test_union_form_normalization.py',
            'tests/test_form_nullable.py',
            'tests/test_file_nullable.py',
        ]);
    });

    it('keeps a sharp single winner narrow and retains all candidates when structural evidence is absent', () => {
        const sharp = [
            scoredCandidate('tests/test_prepare_release.py', 0.55),
            scoredCandidate('tests/test_forms.py', 0.06),
            scoredCandidate('tests/test_headers.py', 0.03),
            scoredCandidate('tests/test_cookies.py', 0.02),
            scoredCandidate('tests/test_routing.py', 0.01),
        ];
        assert.deepEqual(selectMatches(sharp, undefined, 'adaptive', 'heuristics', undefined, 'scripts/release.py').results.map((entry) => entry.file), [
            'tests/test_prepare_release.py',
        ]);

        const weak = [
            scoredCandidate('tests/test_alpha.py', 0.04),
            scoredCandidate('tests/test_beta.py', 0.02),
            scoredCandidate('tests/test_gamma.py', 0.01),
        ];
        const fallback = selectMatches(weak, undefined, 'adaptive', 'heuristics', undefined, 'app/core.py');
        assert.equal(fallback.results.length, weak.length);
        assert.match(fallback.reason ?? '', /all candidates retained/);
    });
});

describe('Python ranking and profiling', () => {
    const cwd = '/repo';

    it('ranks a behavioral test matching a small diff above an untouched name twin', () => {
        const sourceText = [
            'def get_typed_annotation(annotation, globalns):',
            '    return annotation',
            '',
            ...Array.from({ length: 30 }, (_, index) => `def helper_${index}(field, model, response):\n    return field\n`),
            'def extract_form_items(field, validation_alias):',
            '    config = field.config or {}',
            '    if config.get("validate_by_alias") is False:',
            '        return [field.name]',
            '    if config.get("populate_by_name", False):',
            '        return [field.name, validation_alias]',
            '    return [validation_alias]',
        ].join('\n');
        const diff = [
            '--- app/dependencies/utils.py',
            '+++ app/dependencies/utils.py',
            '@@ -60,8 +60,8 @@ def extract_form_items(field, validation_alias):',
            '-    if config.get("populate_by_name", False):',
            '-        if config.get("validate_by_alias") is False:',
            '-            return [field.name]',
            '+    if config.get("validate_by_alias") is False:',
            '+        return [field.name]',
            '+    if config.get("populate_by_name", False):',
            '         return [field.name, validation_alias]',
        ].join('\n');
        const source = {
            profile: buildDocumentProfile(`${cwd}/app/dependencies/utils.py`, sourceText, cwd, diff),
        };
        const setup = Array.from({ length: 70 }, (_, index) => `setup_token_${index} = ${index}`).join('\n');
        const nameTwin = makeCandidate(
            'tests/test_dependencies_utils.py',
            [
                'from app.dependencies.utils import get_typed_annotation',
                'def test_get_typed_annotation():',
                '    assert get_typed_annotation("None", globals()) is None',
            ].join('\n'),
            cwd
        );
        const behavioral = makeCandidate(
            'tests/test_query_alias_choices.py',
            [
                'from pydantic import BaseModel, ConfigDict',
                setup,
                'def test_validate_by_alias_and_populate_by_name():',
                '    cfg = ConfigDict(validate_by_alias=False, populate_by_name=True)',
                '    assert cfg["validate_by_alias"] is False',
            ].join('\n'),
            cwd
        );
        const distractors = Array.from({ length: 8 }, (_, index) => makeCandidate(
            `tests/test_generic_${index}.py`,
            `def test_generic_${index}():\n    field = model = response = config = None\n    assert field is None\n`,
            cwd
        ));

        const matches = rankMatches(source, [nameTwin, behavioral, ...distractors]);
        const twinMatch = matches.find((entry) => entry.file === 'tests/test_dependencies_utils.py');
        assert.ok(twinMatch);
        assert.equal(matches[0].file, 'tests/test_query_alias_choices.py');
        assert.ok(matches[0].changeScore > twinMatch.changeScore);
        assert.ok(matches[0].score > twinMatch.score);
    });

    it('matches plural and singular snake_case identifiers while ignoring diff comments', () => {
        const sourceText = [
            'def has_computed_fields(model):',
            '    return bool(model.model_computed_fields)',
        ].join('\n');
        const diff = [
            '--- app/compat/v2.py',
            '+++ app/compat/v2.py',
            '@@ -1,2 +1,4 @@',
            ' def has_computed_fields(model):',
            '+    # Guard against phantom_comment_token noise',
            '+    return bool(model.model_computed_fields)',
        ].join('\n');
        const sourceProfile = buildDocumentProfile(`${cwd}/app/compat/v2.py`, sourceText, cwd, diff);
        assert.ok(sourceProfile.changePhraseTokens.includes('computedfield'));
        assert.ok(!sourceProfile.changeTokens.includes('phantom'));

        const matches = rankMatches({ profile: sourceProfile }, [
            makeCandidate('tests/test_comment_noise.py', 'def test_phantom_comment_token():\n    pass\n', cwd),
            makeCandidate('tests/test_computed_field.py', 'def test_nested_computed_field():\n    return computed_field\n', cwd),
        ]);
        assert.equal(matches[0].file, 'tests/test_computed_field.py');
    });

    it('keeps hash lines inside a triple-quoted string opened above the hunk', () => {
        const sourceText = [
            'TEMPLATE = """',
            'intro',
            'body',
            'more',
            'text',
            '# Invoice heading',
            '"""',
        ].join('\n');
        const diff = [
            '--- app/report.py',
            '+++ app/report.py',
            '@@ -5,3 +5,3 @@',
            ' text',
            '-# Billing heading',
            '+# Invoice heading',
            ' """',
        ].join('\n');
        const profile = buildDocumentProfile(`${cwd}/app/report.py`, sourceText, cwd, diff);
        assert.ok(profile.changeTokens.includes('invoice'));
        assert.ok(profile.changeTokens.includes('billing'));
    });

    it('does not compress Python structural scores by unused CLI interface weight', () => {
        const plainSource = buildDocumentProfile(
            `${cwd}/app/sse.py`,
            'def format_sse_event(payload, retry=None):\n    return payload\n',
            cwd
        );
        const cliSource = { ...plainSource, optionTokens: ['unused'] };
        const testCandidate = makeCandidate(
            'tests/test_sse.py',
            'from app.sse import format_sse_event\ndef test_format_sse_event():\n    return format_sse_event("hi")\n',
            cwd
        );
        const [plainMatch] = rankMatches({ profile: plainSource }, [testCandidate]);
        const [cliMatch] = rankMatches({ profile: cliSource }, [testCandidate]);
        assert.equal(plainMatch.interfaceScore, 0);
        assert.equal(cliMatch.interfaceScore, 0);
        assert.ok(plainMatch.structuralScore > cliMatch.structuralScore);
    });
});
