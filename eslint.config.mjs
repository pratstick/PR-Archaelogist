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
    "coverage/**",
    "src/generated/**",
  ]),
  {
    // The forensic engine is pure: no framework, database, network or clock access.
    files: ["src/lib/analyzer/**/*.ts", "src/lib/report/templates.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["react", "react-*", "next", "next/*"],
              message: "lib/analyzer must stay pure.",
            },
            {
              group: ["@prisma/*", "@/generated/*", "@/lib/db/*"],
              message: "lib/analyzer must stay pure.",
            },
            {
              group: ["@octokit/*", "@/lib/github/client", "@/lib/github/snapshot"],
              message: "lib/analyzer must stay pure.",
            },
          ],
        },
      ],
      "no-restricted-properties": [
        "error",
        { object: "Date", property: "now", message: "Use the snapshot's reference time." },
        { object: "Math", property: "random", message: "The engine must be deterministic." },
      ],
    },
  },
]);

export default eslintConfig;
