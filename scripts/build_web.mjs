import esbuild from "esbuild";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";

const outDir = resolve("docs/assets");
mkdirSync(outDir, { recursive: true });

// @anchor-lang/core's browser build still references `require("fs")` and `require("process")`
// inside Wallet.local(), which is never invoked in browser runtime.
const browserNodeShimPlugin = {
  name: "browser-node-shim",
  setup(build) {
    build.onResolve({ filter: /^(fs|node:fs|path|node:path|process|node:process|os|crypto)$/ }, (args) => ({
      path: args.path,
      namespace: "node-shim",
    }));
    build.onLoad({ filter: /.*/, namespace: "node-shim" }, (args) => {
      if (args.path === "process" || args.path === "node:process") {
        return {
          contents: "export default { env: { NODE_ENV: 'production' }, browser: true }; export const env = { NODE_ENV: 'production' };",
          loader: "js",
        };
      }
      return {
        contents: "export function readFileSync() { throw new Error('fs unavailable in browser'); } export default { readFileSync };",
        loader: "js",
      };
    });
  },
};

await esbuild.build({
  entryPoints: ["src/web/app.ts"],
  outfile: "docs/assets/app.js",
  bundle: true,
  minify: true,
  sourcemap: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  define: {
    "process.env.NODE_ENV": '"production"',
    global: "globalThis",
  },
  plugins: [browserNodeShimPlugin],
});

console.log("Built docs/assets/app.js successfully.");
