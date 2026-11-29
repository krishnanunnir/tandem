#!/usr/bin/env node
/**
 * Builds the desktop shell into dist/:
 *   main.js      Electron main (CJS)
 *   preload.js   sandboxed preload (CJS, only requires "electron")
 *   sidecar.mjs  the pi sidecar (packages/sidecar/src/main.ts) bundled as one
 *                minified ESM file for Electron's Node (ELECTRON_RUN_AS_NODE)
 *
 * Packages that load files relative to their own location at runtime (wasm,
 * worker scripts, native addons, their package.json/assets) cannot be inlined
 * and stay external, resolved from node_modules at runtime. The pi packages
 * (@earendil-works/*) are such packages (photon + quickjs wasm, image-resize
 * and codemode workers, jiti/babel for extensions, theme assets), so they are
 * always external; any other dependency is checked for native/binary parts.
 *
 * Usage: node scripts/build.mjs [--watch] [--no-check]
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const repo = path.resolve(root, "..", "..");
const dist = path.join(root, "dist");
const sidecarDir = path.join(repo, "packages", "sidecar");
const sidecarPkg = JSON.parse(fs.readFileSync(path.join(sidecarDir, "package.json"), "utf8"));
const watch = process.argv.includes("--watch");

/**
 * Packages known to load sibling files at runtime, plus typebox, which pi also
 * imports: tool schemas must come from the one instance pi resolves.
 */
const ALWAYS_EXTERNAL = [/^@earendil-works\//, /^typebox$/];
const BINARY = /\.(node|wasm)$/i;

const binaryCache = new Map();
/** Does the package directory ship native addons / wasm / a binding.gyp? */
function hasBinaryParts(dir, depth = 0) {
  if (depth > 4) return false;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const e of entries) {
    if (e.isFile() && (BINARY.test(e.name) || e.name === "binding.gyp")) return true;
    if (e.isDirectory() && e.name !== "node_modules" && !e.name.startsWith(".") && hasBinaryParts(path.join(dir, e.name), depth + 1)) return true;
  }
  return false;
}

function packageName(spec) {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/** esbuild plugin: externalize pi packages and anything with native/binary parts. */
const externalizeBinary = {
  name: "externalize-binary",
  setup(build) {
    build.onResolve({ filter: /^[^./]/ }, async (args) => {
      if (args.path.startsWith("node:") || args.pluginData?.skip) return undefined;
      const name = packageName(args.path);
      if (ALWAYS_EXTERNAL.some((re) => re.test(name))) return { path: args.path, external: true };
      if (!binaryCache.has(name)) {
        let dir = null;
        try {
          const r = await build.resolve(args.path, { kind: args.kind, resolveDir: args.resolveDir, pluginData: { skip: true } });
          if (!r.errors.length && r.path) {
            for (let d = path.dirname(r.path); d !== path.dirname(d); d = path.dirname(d)) {
              if (fs.existsSync(path.join(d, "package.json")) && path.basename(path.dirname(d)).match(/node_modules|^@/)) {
                dir = d;
                break;
              }
            }
          }
        } catch {
          /* unresolvable: let esbuild report it */
        }
        binaryCache.set(name, dir ? hasBinaryParts(dir) : false);
      }
      return binaryCache.get(name) ? { path: args.path, external: true } : undefined;
    });
  },
};

const externalReport = {
  name: "external-report",
  setup(build) {
    build.onEnd((result) => {
      const ext = new Set();
      for (const out of Object.values(result.metafile?.outputs ?? {})) {
        for (const imp of out.imports ?? []) if (imp.external && !imp.path.startsWith("node:")) ext.add(packageName(imp.path));
      }
      if (ext.size) console.log(`  sidecar externals: ${[...ext].sort().join(", ")}`);
    });
  },
};

const common = { bundle: true, platform: "node", logLevel: "warning", legalComments: "none", metafile: true };

const configs = [
  {
    ...common,
    entryPoints: [path.join(root, "src", "main.ts")],
    // electron-updater stays a runtime dependency (packaged in node_modules).
    outfile: path.join(dist, "main.js"),
    format: "cjs",
    target: "node22",
    external: ["electron", "electron-updater"],
    minify: !watch,
    sourcemap: watch ? "inline" : false,
  },
  {
    ...common,
    entryPoints: [path.join(root, "src", "preload.ts")],
    outfile: path.join(dist, "preload.js"),
    format: "cjs",
    target: "chrome130",
    external: ["electron"],
    minify: !watch,
  },
  {
    ...common,
    entryPoints: [path.join(sidecarDir, "src", "main.ts")],
    outfile: path.join(dist, "sidecar.mjs"),
    format: "esm",
    target: "node22",
    minify: true,
    // Some CJS deps call require(); give the ESM bundle a real one. The desktop app turns on
    // Node's compile cache for the sidecar; don't let the agent's subprocesses inherit it.
    banner: {
      js: "import{createRequire as __harnessRequire}from'node:module';const require=__harnessRequire(import.meta.url);if(process.env.HARNESS_DESKTOP)delete process.env.NODE_COMPILE_CACHE;",
    },
    define: {
      __HARNESS_SIDECAR_VERSION__: JSON.stringify(sidecarPkg.version),
      // features/plugins.ts: bundled plugins live in dist/plugins (copied below).
      __HARNESS_PLUGINS_REL__: JSON.stringify("plugins"),
    },
    plugins: [externalizeBinary, externalReport],
  },
];

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });
// Runtime data the sidecar reads relative to itself.
const pluginsSrc = path.join(sidecarDir, "plugins");
if (fs.existsSync(pluginsSrc)) fs.cpSync(pluginsSrc, path.join(dist, "plugins"), { recursive: true });
const t0 = performance.now();

if (watch) {
  const ctxs = await Promise.all(configs.map((c) => esbuild.context(c)));
  await Promise.all(ctxs.map((c) => c.watch()));
  console.log("watching…");
} else {
  await Promise.all(configs.map((c) => esbuild.build(c)));
  const kb = (f) => `${(fs.statSync(path.join(dist, f)).size / 1024).toFixed(1)} kB`;
  console.log(`built in ${Math.round(performance.now() - t0)}ms: main.js ${kb("main.js")}, preload.js ${kb("preload.js")}, sidecar.mjs ${kb("sidecar.mjs")}`);

  if (!process.argv.includes("--no-check")) {
    // Smoke check: the bundle loads all its modules (ESM imports are eager) and answers --version.
    const r = spawnSync(process.execPath, [path.join(dist, "sidecar.mjs"), "--version"], { encoding: "utf8", timeout: 30_000 });
    if (r.status !== 0 || r.stdout.trim() !== sidecarPkg.version) {
      console.error(`sidecar bundle smoke check failed (exit ${r.status}):\n${r.stdout}${r.stderr}`);
      process.exit(1);
    }
  }
}
