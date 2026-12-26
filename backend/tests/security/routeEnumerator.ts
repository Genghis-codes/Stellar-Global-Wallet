import type { Express } from "express";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Router = require("router") as { prototype: { use: (...args: unknown[]) => unknown; stack: unknown[] } };

/**
 * Express 5 (router@2) layers no longer keep their mount path or a
 * readable regexp, so record it when `use()` adds the layer. Must run
 * before the app is built; idempotent.
 */
const MOUNT_PATHS = new WeakMap<object, string>();
let recorderInstalled = false;
export function installMountPathRecorder(): void {
  if (recorderInstalled) return;
  recorderInstalled = true;
  const original = Router.prototype.use;
  Router.prototype.use = function patchedUse(this: { stack: object[] }, ...args: unknown[]) {
    const before = this.stack.length;
    const result = original.apply(this, args);
    const path = typeof args[0] === "string" ? args[0] : "";
    for (const layer of this.stack.slice(before)) MOUNT_PATHS.set(layer, path);
    return result;
  };
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface EnumeratedRoute {
  method: HttpMethod;
  path: string;
  /** Canonical unique key: `${method} ${path}`. */
  key: string;
}

const SUPPORTED_METHODS: ReadonlySet<string> = new Set([
  "get",
  "post",
  "put",
  "patch",
  "delete",
]);

interface ExpressLayer {
  name?: string;
  route?: {
    path: string | string[];
    methods: Record<string, boolean>;
  };
  regexp?: RegExp & { fast_slash?: boolean };
  handle?: {
    stack?: ExpressLayer[];
  };
}

/**
 * Extracts the static mount prefix from an Express 4 router layer's compiled
 * regexp (e.g. `/^\/api\/v1\/wallet\/?(?=\/|$)/i` -> `"/api/v1/wallet"`).
 */
function extractMountPath(layer: ExpressLayer): string {
  const recorded = MOUNT_PATHS.get(layer);
  if (recorded !== undefined) return recorded === "/" ? "" : recorded;
  if (!layer.regexp || layer.regexp.fast_slash) return "";
  let src = layer.regexp.source;
  // Strip standard Express mount prefix / suffix anchors.
  src = src
    .replace(/^\^/, "")
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, "")
    .replace(/\(\?=\\\/\|\$\)$/, "")
    .replace(/\\\/\?$/, "")
    .replace(/\$$/, "");
  // Unescape escaped forward slashes and dots.
  src = src.replace(/\\\//g, "/").replace(/\\\./g, ".");
  if (!src || src === "/") return "";
  return src.startsWith("/") ? src : `/${src}`;
}

function joinPaths(prefix: string, suffix: string): string {
  const combined = `${prefix}/${suffix}`.replace(/\/+/g, "/");
  if (combined.length > 1 && combined.endsWith("/")) {
    return combined.slice(0, -1);
  }
  return combined || "/";
}

function walkStack(stack: ExpressLayer[], prefix: string, out: EnumeratedRoute[]): void {
  for (const layer of stack) {
    if (layer.route) {
      const routePaths = Array.isArray(layer.route.path)
        ? layer.route.path
        : [layer.route.path];
      const methods = Object.keys(layer.route.methods)
        .filter((m) => layer.route?.methods[m] && SUPPORTED_METHODS.has(m.toLowerCase()))
        .map((m) => m.toUpperCase() as HttpMethod);

      for (const routePath of routePaths) {
        const fullPath = joinPaths(prefix, routePath);
        for (const method of methods) {
          out.push({ method, path: fullPath, key: `${method} ${fullPath}` });
        }
      }
      continue;
    }

    if (layer.name === "router" && Array.isArray(layer.handle?.stack)) {
      const mountPath = extractMountPath(layer);
      const nextPrefix = mountPath ? joinPaths(prefix, mountPath) : prefix;
      walkStack(layer.handle.stack, nextPrefix, out);
    }
  }
}

/**
 * Introspects a mounted Express application and returns every unique
 * `(method, path)` route sorted deterministically by path then method (#233).
 */
export function enumerateAppRoutes(app: Express): EnumeratedRoute[] {
  const holder = app as unknown as { router?: { stack?: ExpressLayer[] }; _router?: { stack?: ExpressLayer[] } };
  const router = holder.router ?? holder._router;
  if (!router || !Array.isArray(router.stack)) {
    return [];
  }

  const raw: EnumeratedRoute[] = [];
  walkStack(router.stack, "", raw);

  const unique = new Map<string, EnumeratedRoute>();
  for (const route of raw) {
    unique.set(route.key, route);
  }

  return [...unique.values()].sort((a, b) =>
    a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path)
  );
}
