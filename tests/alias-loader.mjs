// Test-only: lets `node --test` resolve the app's "@/..." imports (tsconfig paths) to .ts files.
import { register } from "node:module";
import { pathToFileURL } from "node:url";

register(
  "data:text/javascript," +
    encodeURIComponent(`
      import { existsSync } from "node:fs";
      import { fileURLToPath, pathToFileURL } from "node:url";
      const root = ${JSON.stringify(pathToFileURL(process.cwd() + "/").href)};
      export async function resolve(specifier, context, next) {
        if (specifier.startsWith("@/")) {
          const base = new URL(specifier.slice(2), root);
          for (const ext of [".ts", ".tsx", "/index.ts"]) {
            const candidate = new URL(base.href + ext);
            if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
          }
        }
        return next(specifier, context);
      }
    `),
  import.meta.url
);
