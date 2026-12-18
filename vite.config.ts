import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const currentFilePath = fileURLToPath(import.meta.url);
const rootDirectoryPath = path.dirname(currentFilePath);

// Сборка MCP App интерфейса в один автономный HTML-файл без внешних ресурсов (требование строгого CSP хостов)
export default defineConfig({
  root: path.resolve(rootDirectoryPath, "src/ui"),
  plugins: [viteSingleFile()],
  build: {
    outDir: path.resolve(rootDirectoryPath, "dist/ui"),
    emptyOutDir: true,
    target: "es2022",
    assetsInlineLimit: 100_000_000,
    cssCodeSplit: false,
  },
});
