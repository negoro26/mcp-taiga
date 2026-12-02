import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

function isBorrowedMemberName(node: ESTree.Node): boolean {
  const parent = node.parent;
  return parent?.type === "MemberExpression" && parent.property === node && !parent.computed;
}

export const noShapeInSymbolNamesRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        'Disallow the case-insensitive substring "shape" in JavaScript, TypeScript, private, and JSX symbol names.',
    },
    messages: {
      forbiddenSymbolName:
        'Rename symbol "{{name}}" for its domain role; "shape" describes structure rather than ownership.',
    },
  },
  createOnce(context) {
    const reportShapeName = (node: ESTree.Node & { name: string }) => {
      if (!node.name.toLowerCase().includes("shape") || isBorrowedMemberName(node)) return;
      context.report({ node, messageId: "forbiddenSymbolName", data: { name: node.name } });
    };

    return {
      Identifier: reportShapeName,
      PrivateIdentifier: reportShapeName,
      JSXIdentifier: reportShapeName,
    };
  },
});
