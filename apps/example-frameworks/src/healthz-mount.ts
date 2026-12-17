import type { NextFunction, Request, Response } from "express";
import type { HealthKit } from "healthzkit";

export function healthz(kit: HealthKit) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const out = await kit.handleRequest({ method: req.method, path: req.baseUrl + req.path });
    if (!out) return next();
    // end(), not send(): send() adds an ETag and can answer a conditional probe with 304.
    res.status(out.status).set(out.headers).end(out.body);
  };
}
