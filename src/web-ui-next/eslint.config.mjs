import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import tseslint from 'typescript-eslint';

const SCENE_NAMES = [
  'chat',
  'settings',
  'search',
  'editor',
  'git',
  'terminal',
  'super-agent',
  'sparks',
];

const FORBIDDEN_TAURI = {
  group: ['@tauri-apps/*'],
  message: 'web-ui-next 仅服务 Electron + flint-daemon，禁止任何 @tauri-apps/* 依赖。',
};

const FORBIDDEN_LEGACY_WEB_UI = {
  group: [
    '**/web-ui/**',
    '../web-ui/*',
    '../../web-ui/*',
    '@openbitfun/ui',
    '@openbitfun/ui/*',
    '@openbitfun/theme-openbitfun',
    '@openbitfun/theme-openbitfun/*',
    '@openbitfun/design-tokens',
    '@openbitfun/design-tokens/*',
    '@openbitfun/flow-chat-presentation',
    '@openbitfun/flow-chat-presentation/*',
  ],
  message: '禁止反向引用旧 src/web-ui 或仓库内旧 React 18 内部组件包。',
};

const FORBIDDEN_HEAVY_STATIC = {
  group: [
    'monaco-editor',
    'monaco-editor/*',
    '@monaco-editor/*',
    '@xterm/*',
    'mermaid',
    'mermaid/*',
    'echarts',
    'echarts/*',
    'pdfjs-dist',
    'pdfjs-dist/*',
    'pdf-lib',
    'katex',
    'katex/*',
    'shiki',
    'shiki/engine/oniguruma',
    '@shikijs/engine-oniguruma',
  ],
  message:
    '重型依赖（含 Monaco/xterm/Mermaid/ECharts/PDF/KaTeX/全量 shiki/Oniguruma WASM）必须放在对应 lazy adapter 内通过动态 import() 加载，且严禁引入 Shiki WASM。',
};

const FORBIDDEN_SCSS_IMPORT = {
  group: ['*.scss', '**/*.scss'],
  message: 'web-ui-next 严禁使用 SCSS，请改用 Tailwind v4 或 CSS tokens。',
};

const BASE_PATTERNS = [
  FORBIDDEN_TAURI,
  FORBIDDEN_LEGACY_WEB_UI,
  FORBIDDEN_HEAVY_STATIC,
  FORBIDDEN_SCSS_IMPORT,
];

const BASE_SYNTAX_SELECTORS = [
  {
    selector: 'ImportExpression[source.value=/^@tauri-apps\\//]',
    message: '禁止动态导入 @tauri-apps/*。',
  },
  {
    selector: 'ImportExpression[source.value=/^(?:shiki|@shikijs\\/engine-oniguruma|shiki\\/engine\\/oniguruma)$/]',
    message: '禁止导入全量 shiki 或 Oniguruma WASM，请使用 shiki/core + createJavaScriptRegexEngine。',
  },
  {
    selector: 'ImportDeclaration[source.value=/\\.scss$/i]',
    message: 'web-ui-next 严禁使用 SCSS，请改用 Tailwind v4 或 CSS tokens。',
  },
  {
    selector: 'ImportExpression[source.value=/\\.scss$/i]',
    message: 'web-ui-next 严禁动态导入 SCSS。',
  },
  {
    selector: "CallExpression[callee.property.name='subscribe'][arguments.length=1]",
    message: '禁止裸 store.subscribe(listener) 订阅全量状态，请使用带 selector 的 subscribeWithSelector。',
  },
];

const HOST_BRIDGE_SELECTOR = {
  selector: "MemberExpression[property.name='__FLINT_DESKTOP_HOST__']",
  message: '仅 src/daemon-sdk/hostBridge.ts 允许访问 window.__FLINT_DESKTOP_HOST__。',
};

const sceneIsolationRules = SCENE_NAMES.map(scene => {
  const otherScenes = SCENE_NAMES.filter(name => name !== scene).flatMap(name => [
    `@/scenes/${name}`,
    `@/scenes/${name}/*`,
    `../${name}`,
    `../${name}/*`,
  ]);
  return {
    files: [`src/scenes/${scene}/**/*.{ts,tsx}`],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...BASE_PATTERNS,
            {
              group: ['@/shell', '@/shell/*', '@/app', '@/app/*'],
              message: 'scenes/ 禁止反向依赖 shell/ 或 app/。',
            },
            {
              group: [
                '@/daemon-sdk/domains/*',
                '@/daemon-sdk/rpcClient',
                '@/daemon-sdk/hostBridge',
                '@/daemon-sdk/eventStream',
              ],
              message:
                'scenes/ 应通过 domains/ actions 发起业务调用，禁止绕过状态层直调 RPC（允许 import type from @/daemon-sdk/types/*）。',
            },
            {
              group: otherScenes,
              message: `scenes/${scene} 严禁横向依赖其他场景模块，请通过 domains/contracts 或 domainEventBus 解耦。`,
            },
          ],
        },
      ],
    },
  };
});

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'coverage/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2023,
      globals: globals.browser,
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-hooks/exhaustive-deps': 'error',
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      'no-restricted-imports': ['error', { patterns: BASE_PATTERNS }],
      'no-restricted-syntax': ['error', ...BASE_SYNTAX_SELECTORS, HOST_BRIDGE_SELECTOR],
    },
  },
  // L0: tokens/
  {
    files: ['src/tokens/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...BASE_PATTERNS,
            {
              group: [
                '@/daemon-sdk',
                '@/daemon-sdk/*',
                '@/ui',
                '@/ui/*',
                '@/domains',
                '@/domains/*',
                '@/scenes',
                '@/scenes/*',
                '@/shell',
                '@/shell/*',
                '@/app',
                '@/app/*',
              ],
              message: 'tokens/ 为 L0 样式层，禁止反向依赖上层模块。',
            },
          ],
        },
      ],
    },
  },
  // L0: daemon-sdk/
  {
    files: ['src/daemon-sdk/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...BASE_PATTERNS,
            {
              group: [
                '@/ui',
                '@/ui/*',
                '@/domains',
                '@/domains/*',
                '@/scenes',
                '@/scenes/*',
                '@/shell',
                '@/shell/*',
                '@/app',
                '@/app/*',
                'react',
                'react-dom',
              ],
              message: 'daemon-sdk/ 必须保持框架无关的纯 TS 传输层。',
            },
          ],
        },
      ],
    },
  },
  // L1: ui/
  {
    files: ['src/ui/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...BASE_PATTERNS,
            {
              group: [
                '@/daemon-sdk',
                '@/daemon-sdk/*',
                '@/domains',
                '@/domains/*',
                '@/scenes',
                '@/scenes/*',
                '@/shell',
                '@/shell/*',
                '@/app',
                '@/app/*',
              ],
              message: 'ui/ 为纯展示原语层，禁止依赖业务 Store 或 daemon-sdk。',
            },
          ],
        },
      ],
    },
  },
  // L2: domains/
  {
    files: ['src/domains/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...BASE_PATTERNS,
            {
              group: [
                '@/ui',
                '@/ui/*',
                '@/scenes',
                '@/scenes/*',
                '@/shell',
                '@/shell/*',
                '@/app',
                '@/app/*',
                'react-dom',
              ],
              message: 'domains/ 为领域状态层，禁止反向依赖 ui/scenes/shell/app。',
            },
          ],
        },
      ],
    },
  },
  // L2 stores: forbid cross-store static imports
  {
    files: ['src/domains/stores/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...BASE_PATTERNS,
            {
              group: [
                '@/ui',
                '@/ui/*',
                '@/scenes',
                '@/scenes/*',
                '@/shell',
                '@/shell/*',
                '@/app',
                '@/app/*',
                'react-dom',
              ],
              message: 'domains/stores 禁止反向依赖 ui/scenes/shell/app。',
            },
            {
              group: ['@/domains/stores/*', './*Store', './*Store.ts'],
              message: '禁止 Store 之间互相静态导入，请走 domains/events/domainEventBus。',
            },
          ],
        },
      ],
    },
  },
  // L3: scenes/* (general + per-scene horizontal isolation)
  {
    files: ['src/scenes/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...BASE_PATTERNS,
            {
              group: ['@/shell', '@/shell/*', '@/app', '@/app/*'],
              message: 'scenes/ 禁止反向依赖 shell/ 或 app/。',
            },
            {
              group: [
                '@/daemon-sdk/domains/*',
                '@/daemon-sdk/rpcClient',
                '@/daemon-sdk/hostBridge',
                '@/daemon-sdk/eventStream',
              ],
              message:
                'scenes/ 应通过 domains/ actions 发起业务调用，禁止绕过状态层直调 RPC（允许 import type from @/daemon-sdk/types/*）。',
            },
          ],
        },
      ],
    },
  },
  ...sceneIsolationRules,
  // L4: shell/
  {
    files: ['src/shell/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            ...BASE_PATTERNS,
            {
              group: ['@/app', '@/app/*'],
              message: 'shell/ 禁止反向依赖 app/。',
            },
          ],
        },
      ],
    },
  },
  // Whitelist 1: hostBridge.ts is the sole owner of window.__FLINT_DESKTOP_HOST__
  {
    files: ['src/daemon-sdk/hostBridge.ts', 'src/daemon-sdk/**/*.test.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...BASE_SYNTAX_SELECTORS],
    },
  },
  // Whitelist 2: lazy adapters may dynamically import their heavy library (still forbidding static & WASM)
  {
    files: ['src/scenes/*/adapters/*Lazy*.ts', 'src/ui/markdown/adapters/*Lazy*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [FORBIDDEN_TAURI, FORBIDDEN_LEGACY_WEB_UI, FORBIDDEN_SCSS_IMPORT],
        },
      ],
    },
  },
  // Test files may use test helpers and mock globals cleanly
  {
    files: ['src/**/*.test.{ts,tsx}', 'tests/**/*.test.{ts,tsx}'],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    rules: {
      'react-refresh/only-export-components': 'off',
    },
  },
);
