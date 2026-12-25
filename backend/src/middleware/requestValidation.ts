import { NextFunction, Request, Response } from "express";
import { validationResult } from "express-validator";
import { StrKey } from "@stellar/stellar-sdk";
import { ValidationError, ValidationIssue } from "../errors/appError";

type ValidationResultIssue = {
  location?: string;
  msg: unknown;
  path?: string;
  type?: string;
  value?: unknown;
};

export function assertValidRequest(req: Request) {
  const result = validationResult(req);
  if (result.isEmpty()) {
    return;
  }

  const issues: ValidationIssue[] = (result.array() as ValidationResultIssue[]).map((issue) => ({
    location: issue.location,
    message: String(issue.msg),
    path: issue.path,
    type: issue.type,
    value: issue.value,
  }));

  throw new ValidationError(issues);
}

const SECRET_FIELD_PATTERN = /secret|seed|mnemonic|private/i;

/**
 * Deny-by-default body check for the non-custodial build/submit endpoints:
 * a field outside `allowed` is rejected rather than ignored, so a client
 * that sends a secret-looking field is told so instead of quietly handing a
 * secret to a server that never needed it. Offending values are never echoed
 * back in the response.
 */
export function rejectUnknownBodyFields(allowed: readonly string[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const unknown = Object.keys(req.body ?? {}).filter((key) => !allowed.includes(key));
    if (unknown.length === 0) {
      next();
      return;
    }
    next(
      new ValidationError(
        unknown.map((key) => ({
          location: "body",
          path: key,
          message: SECRET_FIELD_PATTERN.test(key)
            ? "Secret keys are never accepted by this endpoint; sign the returned XDR client-side"
            : "Unknown field",
        }))
      )
    );
  };
}

/**
 * Registry of routes that must enforce deny-by-default body validation.
 * Kept next to the middleware so tests can assert every build/submit route
 * attaches `rejectUnknownBodyFields` and rejects unknown fields with 400.
 */
export const VALIDATED_ROUTES: ReadonlyArray<{
  method: string;
  path: string;
  allowedFields: readonly string[];
}> = [
  { method: "post", path: "/api/build", allowedFields: ["sourcePublicKey", "operations", "network"] },
  { method: "post", path: "/api/submit", allowedFields: ["signedXdr", "network"] },
];

const SECRET_SCAN_MAX_DEPTH = 6;

function findSecretPaths(value: unknown, path: string, depth: number, out: string[]): void {
  if (out.length > 0 || depth > SECRET_SCAN_MAX_DEPTH) return;
  if (typeof value === "string") {
    if (StrKey.isValidEd25519SecretSeed(value.trim())) out.push(path || "body");
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((entry, i) => findSecretPaths(entry, `${path}[${i}]`, depth + 1, out));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      const child = path ? `${path}.${key}` : key;
      if (/secret.?key|seed|mnemonic/i.test(key) && entry !== undefined && entry !== null && entry !== "") {
        out.push(child);
        return;
      }
      findSecretPaths(entry, child, depth + 1, out);
    }
  }
}

/**
 * App-wide guard: the API is non-custodial and never accepts a Stellar
 * secret seed. Any JSON body carrying an `S...` seed (anywhere in the tree)
 * or a secret-key/seed/mnemonic field is refused with 400 before it reaches
 * a route, and the value is never echoed back or logged.
 */
export function rejectSecretKeys(req: Request, _res: Response, next: NextFunction): void {
  const found: string[] = [];
  findSecretPaths(req.body, "", 0, found);
  if (found.length === 0) {
    next();
    return;
  }
  next(
    new ValidationError(
      found.map((path) => ({
        location: "body",
        path,
        message: "Secret keys are never accepted by this API; sign transactions client-side",
      })),
      "Secret keys are never accepted by this API"
    )
  );
}
