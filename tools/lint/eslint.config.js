/**
 * SonarQube's rules plus typescript-eslint, run from the repository root:
 *   npm run lint
 * Findings that predate the linter are in suppressions.json. New ones fail.
 */
import sonarjs from "eslint-plugin-sonarjs";
import tseslint from "typescript-eslint";

export default tseslint.config({
  files: ["src/**/*.ts"],
  extends: [tseslint.configs.recommendedTypeChecked, sonarjs.configs.recommended],
  languageOptions: { parserOptions: { project: "./tsconfig.json", tsconfigRootDir: process.cwd() } },
  rules: {
    // Code-unit order is wanted: approval targets must not depend on the locale.
    "sonarjs/no-alphabetical-sort": "off",
    // The blocked metadata addresses.
    "sonarjs/no-hardcoded-ip": "off",
    // Handlers and fallbacks share an async signature.
    "@typescript-eslint/require-await": "off",
    // Returning undefined or a sentinel next to a value is deliberate and typed.
    "sonarjs/function-return-type": "off",
  },
});
