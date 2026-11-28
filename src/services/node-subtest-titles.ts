import { NodeWeakMap, type SyntaxNode, type Tree } from '@lezer/common';
import { parser } from '@lezer/javascript';

const script = parser.configure({ dialect: 'ts' });
const jsx = parser.configure({ dialect: 'ts jsx' });
const NODE_RUNNERS = new Set(['test', 'it']);
const NODE_MODIFIERS = new Set(['only', 'skip', 'todo']);
const FUNCTION_SCOPES = new Set(['Script', 'FunctionDeclaration', 'FunctionExpression', 'ArrowFunction', 'MethodDeclaration', 'Property']);
const BLOCK_SCOPES = new Set(['Block', 'ForStatement', 'SwitchBody', 'CatchClause', 'ClassExpression']);

function spelling(node: SyntaxNode | null, text: string): string {
    return node ? text.slice(node.from, node.to) : '';
}

function literal(node: SyntaxNode | null, text: string): string {
    if (node?.name !== 'String' && node?.name !== 'TemplateString') return '';
    const raw = spelling(node, text);
    return raw.length >= 2 && raw[raw.length - 1] === raw[0] ? raw.slice(1, -1) : '';
}

function adjacentToken(node: SyntaxNode | null, direction: 'nextSibling' | 'prevSibling' = 'nextSibling'): SyntaxNode | null {
    let token = node?.[direction] ?? null;
    while (token?.name === 'BlockComment' || token?.name === 'LineComment') token = token[direction];
    return token;
}

// Keep the declaration itself: two identically spelled parameters are different receivers.
function bindingScopes(tree: Tree, text: string) {
    const scopes = new NodeWeakMap<Map<string, SyntaxNode>>();
    tree.iterate({ enter(ref) {
        if (ref.name !== 'VariableDefinition') return;
        const definition = ref.node;
        let owner = definition.parent;
        if (owner?.name === 'FunctionDeclaration') owner = owner.parent;
        let functionScoped = false;
        while (owner) {
            if (owner.name === 'VariableDeclaration') functionScoped = owner.firstChild?.name === 'var';
            if (FUNCTION_SCOPES.has(owner.name) || (!functionScoped && BLOCK_SCOPES.has(owner.name))) {
                const locals = scopes.get(owner) ?? new Map<string, SyntaxNode>();
                locals.set(spelling(definition, text), definition);
                scopes.set(owner, locals);
                return;
            }
            owner = owner.parent;
        }
    } });
    return scopes;
}

function resolveBinding(scopes: NodeWeakMap<Map<string, SyntaxNode>>, reference: SyntaxNode, text: string) {
    const name = spelling(reference, text);
    for (let scope = reference.parent; scope; scope = scope.parent) {
        const definition = scopes.get(scope)?.get(name);
        if (definition) return definition;
    }
}

function runnerBinding(definition: SyntaxNode, text: string, scopes: NodeWeakMap<Map<string, SyntaxNode>>) {
    const parent = definition.parent;
    const declaration = parent?.name === 'ImportGroup' ? parent.parent : parent;
    if (declaration?.name === 'ImportDeclaration') {
        if (declaration.getChild('type') || literal(declaration.getChild('String'), text) !== 'node:test') return;
        if (parent?.name !== 'ImportGroup') {
            return declaration.getChild('Star') ? 'namespace' : 'module';
        }
        const imported = adjacentToken(definition, 'prevSibling');
        const name = imported?.name === 'as' ? adjacentToken(imported, 'prevSibling') : definition;
        if (adjacentToken(name, 'prevSibling')?.name === 'type') return;
        return NODE_RUNNERS.has(spelling(name, text)) ? 'runner' : undefined;
    }

    const pattern = parent?.name === 'PatternProperty' ? parent.parent : definition;
    if (pattern?.parent?.name !== 'VariableDeclaration') return;
    const equals = adjacentToken(pattern);
    if (equals?.name !== 'Equals') return;
    const initializer = adjacentToken(equals);
    const member = initializer?.name === 'MemberExpression';
    const call = member ? initializer.getChild('Expression') : initializer;
    const loader = call?.firstChild;
    if (call?.name !== 'CallExpression' || loader?.name !== 'VariableName'
        || spelling(loader, text) !== 'require' || resolveBinding(scopes, loader, text)
        || literal(call.getChild('ArgList')?.getChild('Expression') ?? null, text) !== 'node:test') return;

    if (parent?.name === 'PatternProperty') {
        return !member && NODE_RUNNERS.has(spelling(parent.getChild('PropertyName') ?? definition, text)) ? 'runner' : undefined;
    }
    if (!member) return 'module';
    return NODE_RUNNERS.has(spelling(initializer.getChild('PropertyName'), text)) ? 'runner' : undefined;
}

function memberReceiver(member: SyntaxNode, text: string): SyntaxNode | null {
    const receiver = member.getChild('Expression');
    if (receiver?.name !== 'PostfixExpression' || spelling(receiver.lastChild, text) !== '!') return receiver;
    const operand = receiver.getChild('Expression');
    return operand?.name === 'AwaitExpression' ? operand.getChild('Expression') : operand;
}

function nodeRunnerCall(callee: SyntaxNode, text: string, scopes: NodeWeakMap<Map<string, SyntaxNode>>) {
    const target = callee.name === 'MemberExpression' && NODE_MODIFIERS.has(spelling(callee.getChild('PropertyName'), text))
        ? memberReceiver(callee, text) : callee;
    if (target?.name === 'VariableName') {
        const binding = resolveBinding(scopes, target, text);
        if (!binding) return NODE_RUNNERS.has(spelling(target, text)) ? 'implicit' : undefined;
        const kind = runnerBinding(binding, text, scopes);
        return kind === 'runner' || kind === 'module' ? 'explicit' : undefined;
    }
    if (target?.name !== 'MemberExpression' || !NODE_RUNNERS.has(spelling(target.getChild('PropertyName'), text))) return;
    const receiver = memberReceiver(target, text);
    if (receiver?.name !== 'VariableName') return;
    const binding = resolveBinding(scopes, receiver, text);
    const kind = binding && runnerBinding(binding, text, scopes);
    return kind === 'namespace' || kind === 'module' ? 'explicit' : undefined;
}

export function collectNodeSubtestTitles(text: string, filePath: string): Array<{ index: number; title: string }> {
    const tree = (/\.[jt]sx$/i.test(filePath) ? jsx : script).parse(text);
    const scopes = bindingScopes(tree, text);
    const contexts = new Set<number>();
    const titles: Array<{ index: number; title: string }> = [];
    tree.iterate({ enter(ref) {
        if (ref.name !== 'CallExpression') return;
        const call = ref.node;
        const callee = call.getChild('Expression');
        if (!callee) return;
        const receiver = callee.name === 'MemberExpression' ? memberReceiver(callee, text) : null;
        const binding = receiver?.name === 'VariableName' ? resolveBinding(scopes, receiver, text) : undefined;
        const subtest = binding && contexts.has(binding.from) && spelling(callee.getChild('PropertyName'), text) === 'test';
        const runner = subtest ? undefined : nodeRunnerCall(callee, text, scopes);
        if (!subtest && !runner) return;

        const args = call.getChild('ArgList')?.getChildren('Expression') ?? [];
        if (!args.length || args.length > 3) return;
        if (subtest || runner === 'explicit') {
            const title = literal(args[0], text).trim();
            if (title) titles.push({ index: call.from, title });
        }

        const callback = args[args.length - 1];
        if (callback.name !== 'ArrowFunction' && callback.name !== 'FunctionExpression') return;
        const params = callback.getChild('ParamList');
        let first = params?.getChild('(') ? adjacentToken(params.getChild('(')) : params?.firstChild;
        if (first?.name === 'this') first = adjacentToken(params?.getChild(',') ?? null);
        if (first?.name === 'VariableDefinition') contexts.add(first.from);
    } });
    return titles;
}
