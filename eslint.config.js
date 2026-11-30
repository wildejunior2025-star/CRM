import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import { defineConfig, globalIgnores } from 'eslint/config'

export default defineConfig([
  globalIgnores(['dist', 'android']),
  {
    files: ['**/*.{js,jsx}'],
    extends: [
      js.configs.recommended,
      reactHooks.configs.flat.recommended,
      reactRefresh.configs.vite,
    ],
    languageOptions: {
      // __FWC_VERSAO__ e trocado pelo carimbo do build no vite.config.
      globals: { ...globals.browser, __FWC_VERSAO__: 'readonly' },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    rules: {
      // Data-fetching-on-mount effects (load() defined inside useEffect)
      // are a standard, valid pattern; this rule flags them too eagerly.
      'react-hooks/set-state-in-effect': 'off',
    },
  },
])
