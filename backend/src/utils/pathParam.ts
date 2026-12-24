import type { Request } from "express";

/**
 * Reads a named route parameter as a string.
 *
 * Express 5 types `req.params` values as `string | string[]` because wildcard
 * segments (`/*rest`) resolve to arrays. Named `:param` segments are always
 * strings at runtime, so this narrows them and joins wildcard arrays back into
 * a path for the rare case a caller reads one.
 */
export function pathParam(req: Pick<Request, "params">, name: string): string {
  const value = (req.params as Record<string, string | string[] | undefined>)[name];
  if (Array.isArray(value)) return value.join("/");
  return value ?? "";
}
