// The checks Obsidian's own review runs. It uses more of TypeScript's than its plugin turns on.
import obsidianmd from 'eslint-plugin-obsidianmd'
import tseslint from 'typescript-eslint'

export default [
  { ignores: ['**/*.mjs', 'package.json'] },
  ...obsidianmd.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked.map(config => ({ ...config, files: ['src/**/*.{ts,js}'] })),
  { files: ['src/**/*.{ts,js}'], languageOptions: { parser: tseslint.parser, parserOptions: { project: './tsconfig.json' } },
    rules: { '@typescript-eslint/no-base-to-string': 'off' } }, // It takes a Y.Text for an object that can't be read as text.
]
