import { eslintCompatPlugin } from "@oxlint/plugins";

import { noCommentsRule } from "./rules/no-comments.ts";
import { noRuntimeTypeofRule } from "./rules/no-runtime-typeof.ts";
import { noShapeInSymbolNamesRule } from "./rules/no-shape-in-symbol-names.ts";
import { noUnknownParametersRule } from "./rules/no-unknown-parameters.ts";
import { requireReadableSpacingRule } from "./rules/require-readable-spacing.ts";

export default eslintCompatPlugin({
  meta: { name: "anti-slop" },
  rules: {
    "no-comments": noCommentsRule,
    "no-runtime-typeof": noRuntimeTypeofRule,
    "no-shape-in-symbol-names": noShapeInSymbolNamesRule,
    "no-unknown-parameters": noUnknownParametersRule,
    "require-readable-spacing": requireReadableSpacingRule,
  },
});
