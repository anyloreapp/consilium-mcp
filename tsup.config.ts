import { defineConfig } from "tsup";

// Бандлим runtime-зависимости внутрь dist/index.js, чтобы сервер мгновенно стартовал
// и из Linux/macOS, и из Windows node.exe поверх \\wsl.localhost без чтения Linux-симлинков .pnpm
export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  target: "node20",
  outDir: "dist",
  clean: false,
  splitting: false,
  dts: false,
  noExternal: [/@modelcontextprotocol\/.*/, /zod/, /toml-eslint-parser/, /proper-lockfile/],
  banner: {
    js: '#!/usr/bin/env node\nimport { createRequire } from "node:module"; const require = createRequire(import.meta.url);',
  },
});
