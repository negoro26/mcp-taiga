import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

type ParameterOwner =
  | ESTree.ArrowFunctionExpression
  | ESTree.Function
  | ESTree.TSCallSignatureDeclaration
  | ESTree.TSConstructSignatureDeclaration
  | ESTree.TSConstructorType
  | ESTree.TSFunctionType
  | ESTree.TSMethodSignature;

function containsUnknown(type: ESTree.TSType): boolean {
  if (type.type === "TSParenthesizedType") return containsUnknown(type.typeAnnotation);
  if (type.type === "TSUnionType") return type.types.some(containsUnknown);
  return type.type === "TSUnknownKeyword";
}

type Binding = Exclude<
  ESTree.ParamPattern,
  ESTree.AssignmentPattern | ESTree.TSParameterProperty | { type: "RestElement" }
>;

function bindingOf(parameter: ESTree.ParamPattern): Binding {
  if (parameter.type === "TSParameterProperty") return bindingOf(parameter.parameter);
  if (parameter.type === "AssignmentPattern") return bindingOf(parameter.left);
  if (parameter.type === "RestElement") return bindingOf(parameter.argument);
  return parameter;
}

function annotationOf(parameter: ESTree.ParamPattern): ESTree.TSTypeAnnotation | null | undefined {
  if (parameter.type === "TSParameterProperty") return annotationOf(parameter.parameter);
  if (parameter.type === "AssignmentPattern") return parameter.typeAnnotation ?? annotationOf(parameter.left);
  if (parameter.type === "RestElement") return parameter.typeAnnotation ?? annotationOf(parameter.argument);
  return parameter.typeAnnotation;
}

export const noUnknownParametersRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow explicitly unknown function parameters except `cause` and type-predicate subjects; decode unknown input at its I/O boundary instead.",
    },
    messages: {
      unknownParameter:
        "Parameter `{{parameter}}` leaves input unparsed. Accept a named domain type; run the expected schema or parser at the I/O boundary before calling this function.",
    },
  },
  createOnce(context) {
    const checkParameters = (owner: ParameterOwner) => {
      const predicate = owner.returnType?.typeAnnotation;
      for (const parameter of owner.params) {
        const annotation = annotationOf(parameter);
        if (annotation == null || !containsUnknown(annotation.typeAnnotation)) continue;
        const binding = bindingOf(parameter);
        const name = binding.type === "Identifier"
          ? binding.name
          : context.sourceCode.text.slice(binding.start, binding.typeAnnotation?.start ?? binding.end).trimEnd();
        const isPredicateSubject =
          predicate?.type === "TSTypePredicate" &&
          predicate.parameterName.type === "Identifier" &&
          predicate.parameterName.name === name;
        if (name === "cause" || isPredicateSubject) continue;
        context.report({
          node: annotation.typeAnnotation,
          messageId: "unknownParameter",
          data: { parameter: name },
        });
      }
    };

    return {
      ArrowFunctionExpression: checkParameters,
      FunctionDeclaration: checkParameters,
      FunctionExpression: checkParameters,
      TSCallSignatureDeclaration: checkParameters,
      TSConstructSignatureDeclaration: checkParameters,
      TSConstructorType: checkParameters,
      TSDeclareFunction: checkParameters,
      TSEmptyBodyFunctionExpression: checkParameters,
      TSFunctionType: checkParameters,
      TSMethodSignature: checkParameters,
    };
  },
});
