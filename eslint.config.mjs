import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Cloudflare Workers build output (opennextjs-cloudflare) and wrangler state:
    ".open-next/**",
    ".wrangler/**",
    // Local only, not in the repository: Claude worktrees and a saved copy of the NetSuite docs.
    ".claude/**",
    "netsuite_api_docs/**",
  ]),
]);

export default eslintConfig;
