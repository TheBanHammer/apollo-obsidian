// The checks Obsidian's own review runs.
import obsidianmd from 'eslint-plugin-obsidianmd'
import tseslint from 'typescript-eslint'

export default [
  { ignores: ['**/*.mjs', 'package.json'] },
  ...obsidianmd.configs.recommended,
  { files: ['src/**/*.{ts,js}'], languageOptions: { parser: tseslint.parser, parserOptions: { project: './tsconfig.json' } } },
]
