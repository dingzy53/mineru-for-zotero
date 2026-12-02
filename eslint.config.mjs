// @ts-check Let TS check this config file

import zotero from "@zotero-plugin/eslint-config";
import globals from "globals";

export default [
  { ignores: ["scripts/vendor/**"] },
  ...zotero({
    overrides: [
      {
        files: ["**/*.ts"],
        rules: {
          // Some files intentionally keep unused helpers and debug hooks.
          "@typescript-eslint/no-unused-vars": "off",
        },
      },
      {
        // Zotero's plugin sandbox (chrome/content/zotero/xpcom/plugins.js)
        // lacks these window globals. Tests run in a window, so they pass
        // there and fail in a real install. Take them from a window instead.
        files: ["src/**/*.ts"],
        rules: {
          "no-restricted-syntax": [
            "error",
            ...[
              "AbortController",
              "AbortSignal",
              "CustomEvent",
              "DOMException",
              "Event",
              "EventTarget",
              "MessageChannel",
            ].map((name) => ({
              selector: `NewExpression[callee.type='Identifier'][callee.name='${name}']`,
              message: `The plugin sandbox has no ${name}. Use createAbortController() (mineruClient/abort.ts) or a window's constructor (win.${name}).`,
            })),
            ...[
              "structuredClone",
              "queueMicrotask",
              "requestAnimationFrame",
            ].map((name) => ({
              selector: `CallExpression[callee.type='Identifier'][callee.name='${name}']`,
              message: `The plugin sandbox has no ${name}(). Call it on a window (win.${name}).`,
            })),
          ],
        },
      },
      {
        files: [
          "scripts/**/*.mjs",
          "test/**/*.mjs",
          "addon/content/bridge/**/*.mjs",
        ],
        languageOptions: {
          globals: {
            ...globals.node,
          },
        },
      },
    ],
  }),
];
