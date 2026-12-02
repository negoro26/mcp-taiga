import { defineRule } from "@oxlint/plugins";
import type { ESTree, SourceCode } from "@oxlint/plugins";

type Node = ESTree.Node;

const controlFlow = new Set([
  "ReturnStatement",
  "IfStatement",
  "SwitchStatement",
  "TryStatement",
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
]);

function isSingleLine(node: Node): boolean {
  return node.loc.start.line === node.loc.end.line;
}

function unlabel(node: Node): Node {
  return node.type === "LabeledStatement" ? unlabel(node.body) : node;
}

function startsWith(node: Node, sourceCode: SourceCode, keyword: string): boolean {
  return sourceCode.getFirstToken(node)?.value === keyword;
}

function isNamedDeclaration(node: Node, sourceCode: SourceCode): boolean {
  return (
    node.type === "FunctionDeclaration" ||
    (node.type === "ClassDeclaration" && startsWith(node, sourceCode, "class")) ||
    (node.type === "TSInterfaceDeclaration" && startsWith(node, sourceCode, "interface")) ||
    (node.type === "TSTypeAliasDeclaration" && startsWith(node, sourceCode, "type"))
  );
}

function isMultilineBinding(node: Node): boolean {
  return node.type === "VariableDeclaration" && !node.declare && !isSingleLine(node);
}

function isSinglelineBinding(node: Node): boolean {
  const declaration = node.type === "ExportNamedDeclaration" ? node.declaration : node;
  return declaration?.type === "VariableDeclaration" && isSingleLine(node);
}

function isOverloadSignature(node: Node): boolean {
  return (
    node.type === "TSDeclareFunction" ||
    (node.type === "ExportNamedDeclaration" && node.declaration?.type === "TSDeclareFunction")
  );
}

function isOverloadImplementation(node: Node): boolean {
  return (
    node.type === "FunctionDeclaration" ||
    (node.type === "ExportNamedDeclaration" && node.declaration?.type === "FunctionDeclaration")
  );
}

function isIife(node: Node): boolean {
  if (node.type !== "ExpressionStatement") return false;
  let call: Node = node.expression;
  if (call.type === "ChainExpression") call = call.expression;
  if (call.type === "UnaryExpression") call = call.argument;
  if (call.type === "ChainExpression") call = call.expression;
  if (call.type !== "CallExpression") return false;
  let callee: Node = call.callee;
  while (callee.type === "SequenceExpression") callee = callee.expressions.at(-1) ?? callee;
  return (
    callee.type === "FunctionDeclaration" ||
    callee.type === "FunctionExpression" ||
    callee.type === "ArrowFunctionExpression"
  );
}

function isBlockLike(node: Node, sourceCode: SourceCode): boolean {
  if (node.type === "DoWhileStatement" && node.body.type === "BlockStatement") return true;
  if (isIife(node)) return true;
  const last = sourceCode.getLastToken(
    node,
    (token) => token.type !== "Punctuator" || token.value !== ";",
  );
  if (last?.type !== "Punctuator" || last.value !== "}") return false;
  const owner = sourceCode.getNodeByRangeIndex(last.range[0]);
  return owner?.type === "BlockStatement" || owner?.type === "SwitchStatement";
}

function hasLeadingComment(node: Node, sourceCode: SourceCode): boolean {
  const previousLine = sourceCode.getTokenBefore(node)?.loc.end.line;
  return sourceCode
    .getCommentsBefore(node)
    .some((comment) => comment.loc.start.line !== previousLine);
}

function requiresBlankLine(previous: Node, next: Node, sourceCode: SourceCode): boolean {
  const before = unlabel(previous);
  const after = unlabel(next);
  if (before.type === "ImportDeclaration" && after.type === "ImportDeclaration") return false;
  if (
    isSinglelineBinding(before) &&
    isSinglelineBinding(after) &&
    !hasLeadingComment(after, sourceCode)
  ) {
    return false;
  }
  if (isOverloadSignature(before) && (isOverloadSignature(after) || isOverloadImplementation(after))) {
    return false;
  }
  return (
    before.type === "ImportDeclaration" ||
    (after.parent?.type === "Program" && after.type !== "ImportDeclaration") ||
    before.parent?.type === "Program" ||
    isNamedDeclaration(before, sourceCode) ||
    isNamedDeclaration(after, sourceCode) ||
    isMultilineBinding(before) ||
    isMultilineBinding(after) ||
    controlFlow.has(after.type) ||
    isBlockLike(before, sourceCode)
  );
}

function reportLocation(node: Node, sourceCode: SourceCode) {
  if (isSingleLine(node)) return node.loc;
  const { line } = node.loc.start;

  return {
    start: node.loc.start,
    end: { line, column: sourceCode.lines[line - 1]?.length ?? node.loc.start.column },
  };
}

export const requireReadableSpacingRule = defineRule({
  meta: {
    type: "layout",
    fixable: "whitespace",
    docs: {
      description: "Require readable spacing between declarations and logical statement groups.",
    },
    messages: {
      expectedBlankLine: "Expected blank line before this statement.",
    },
  },
  createOnce(context) {
    const checkSiblings = (siblings: readonly Node[]) => {
      const { sourceCode } = context;
      for (const [index, next] of siblings.entries()) {
        const previous = siblings[index - 1];
        if (previous === undefined || !requiresBlankLine(previous, next, sourceCode)) continue;
        const gap = [...sourceCode.getCommentsBefore(next), next];
        let line = previous.loc.end.line;
        if (
          gap.some((item) => {
            const hasBlankLine = item.loc.start.line - line >= 2;
            line = item.loc.end.line;

            return hasBlankLine;
          })
        ) {
          continue;
        }

        context.report({
          node: next,
          messageId: "expectedBlankLine",
          loc: reportLocation(next, sourceCode),
          fix(fixer) {
            let anchor = previous.range[1];
            let anchorLine = previous.loc.end.line;
            let first = 0;
            for (; first < gap.length - 1; first += 1) {
              const trailing = gap[first];
              if (trailing === undefined || trailing.loc.start.line !== anchorLine) break;
              anchor = trailing.range[1];
              anchorLine = trailing.loc.end.line;
            }
            const following = gap[first] ?? next;

            return fixer.insertTextAfterRange(
              [anchor, anchor],
              following.loc.start.line === anchorLine ? "\n\n" : "\n",
            );
          },
        });
      }
    };

    return {
      Program: (node) => checkSiblings(node.body),
      BlockStatement: (node) => checkSiblings(node.body),
      StaticBlock: (node) => checkSiblings(node.body),
      TSModuleBlock: (node) => checkSiblings(node.body),
      SwitchStatement: (node) => checkSiblings(node.cases),
      SwitchCase: (node) => checkSiblings(node.consequent),
    };
  },
});
