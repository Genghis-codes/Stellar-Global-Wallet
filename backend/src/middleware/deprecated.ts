import { NextFunction, Request, Response } from "express";
import { AppError } from "../errors/appError";

/**
 * Legacy custodial routes (the ones that take a secret key in the request
 * body) were announced as deprecated with this sunset date (#11).
 */
export const LEGACY_ROUTE_SUNSET = new Date("2027-01-01T00:00:00.000Z");
const DEPRECATION_HEADER = `@${Math.floor(LEGACY_ROUTE_SUNSET.getTime() / 1000)}`;

/**
 * Marks a legacy route as deprecated: sets the RFC 9745 `Deprecation`, RFC
 * 8594 `Sunset` and `Link` headers and logs the call (never the body, which
 * may carry a secret key).
 *
 * Once the sunset date has passed the route is retired: the request is
 * refused with 410 Gone before any handler, so the server stops receiving
 * secret keys on schedule without a separate release.
 */
export function deprecated(route: string, link = "/docs/client-signing") {
  return (req: Request, res: Response, next: NextFunction): void => {
    res.setHeader("Deprecation", DEPRECATION_HEADER);
    res.setHeader("Sunset", LEGACY_ROUTE_SUNSET.toUTCString());
    res.setHeader("Link", `<${link}>; rel="deprecation"`);

    const retired = Date.now() >= LEGACY_ROUTE_SUNSET.getTime();
    const requestId = res.getHeader("X-Request-Id") ?? req.header("X-Request-Id");
    console.warn(
      JSON.stringify({
        level: "warn",
        event: retired ? "retired_route_called" : "deprecated_route_called",
        route,
        requestId: typeof requestId === "string" ? requestId : null,
      })
    );

    if (retired) {
      next(
        new AppError(`${route} was retired on ${LEGACY_ROUTE_SUNSET.toISOString().slice(0, 10)}; build and sign client-side instead`, {
          code: "ENDPOINT_RETIRED",
          status: 410,
        })
      );
      return;
    }
    next();
  };
}
