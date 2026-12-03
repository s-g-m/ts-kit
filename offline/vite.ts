// Build side of `offline`: a Vite plugin, for vite.config only (Node), that emits the app-shell worker with the
// manifest of the build. It does not import Vite, so the app keeps a single copy of it.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { ShellManifest } from "./web-worker.ts";

/** Part of the resolved Vite config the plugin reads. */
export interface ShellBuildConfig {
  /** Absolute folder copied as is to the root of the build; empty when disabled. */
  publicDir: string;
  build: { assetsDir: string };
}

/** File of the Rollup output bundle. */
export interface ShellBuildOutput {
  fileName: string;
  type: "asset" | "chunk";
  source?: string | Uint8Array;
}

export interface OfflineShellOptions<C extends ShellBuildConfig> {
  /** Worker script emitted at the root of the build, such as "app-worker.js". */
  fileName: string;
  /** Path prefixes of server endpoints of the same origin (`ShellManifest.bypass`). */
  bypass: string[];
  /** Other emitted files that must not be precached, such as another service worker. */
  exclude?: string[];
  /**
   * Builds the worker: one classic script that calls `startShellWorker(manifest)`. The app bundles it with
   * its own Vite, which receives the resolved config.
   */
  bundle(manifest: ShellManifest, config: C): Promise<string>;
}

interface EmitContext {
  emitFile(file: { type: "asset"; fileName: string; source: string }): string;
}

export interface OfflineShellPlugin<C extends ShellBuildConfig> {
  name: string;
  apply: "build";
  configResolved(config: C): void;
  generateBundle: {
    order: "post";
    handler(
      this: EmitContext,
      options: unknown,
      bundle: Record<string, ShellBuildOutput>,
    ): Promise<void>;
  };
}

function filesIn(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? filesIn(path) : [path];
  });
}

/**
 * Manifest of one build: the page, every emitted file except source maps and `exclude`, and the public
 * folder. The version changes with the page, the public files and the file names, which carry the hash
 * of the rest.
 */
export function shellManifest(
  outputs: readonly ShellBuildOutput[],
  config: ShellBuildConfig,
  bypass: string[],
  exclude: readonly string[] = [],
): ShellManifest {
  const hash = createHash("sha256");
  const files = ["/"];
  const sortedOutputs = [...outputs].sort((a, b) => a.fileName.localeCompare(b.fileName));
  for (const output of sortedOutputs) {
    if (output.fileName === "index.html" && output.type === "asset") {
      hash.update(output.source ?? "");
    } else if (!exclude.includes(output.fileName) && !output.fileName.endsWith(".map")) {
      files.push(`/${output.fileName}`);
    }
  }
  if (config.publicDir && existsSync(config.publicDir)) {
    const publicPaths = filesIn(config.publicDir)
      .map((path) => ({ path, url: `/${relative(config.publicDir, path).split(sep).join("/")}` }))
      .sort((a, b) => a.url.localeCompare(b.url));
    for (const { path, url } of publicPaths) {
      files.push(url);
      hash.update(readFileSync(path));
    }
  }
  files.sort();
  return {
    version: hash.update(files.join("\n")).digest("hex").slice(0, 12),
    files,
    immutable: `/${config.build.assetsDir}/`,
    bypass,
  };
}

/**
 * Emits the app-shell worker (`offline/web-worker`) with the files of the build, so the web app opens
 * without network. Only in the build: the development server is always online.
 */
export function offlineShell<C extends ShellBuildConfig>(
  options: OfflineShellOptions<C>,
): OfflineShellPlugin<C> {
  let config: C;
  return {
    name: "ts-kit-offline-shell",
    apply: "build",
    configResolved(resolved) {
      config = resolved;
    },
    generateBundle: {
      // After Vite emits index.html and the other plugins their files.
      order: "post",
      async handler(_options, bundle) {
        const manifest = shellManifest(
          Object.values(bundle),
          config,
          options.bypass,
          options.exclude,
        );
        this.emitFile({
          type: "asset",
          fileName: options.fileName,
          source: await options.bundle(manifest, config),
        });
      },
    },
  };
}
