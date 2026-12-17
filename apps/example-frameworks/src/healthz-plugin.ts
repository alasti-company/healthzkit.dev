import type { FastifyPluginAsync } from "fastify";
import type { HealthKit } from "healthzkit";

export interface HealthzOptions {
  kit: HealthKit;
  /** Must equal the kit's basePath. A Fastify `prefix` only moves the public URL. */
  basePath?: string;
}

export const healthz: FastifyPluginAsync<HealthzOptions> = async (app, options) => {
  const { kit, basePath = "/healthz" } = options;
  for (const route of ["live", "ready", "startup"]) {
    const path = `${basePath}/${route}`;
    if (!kit.matchHealthPath(path)) throw new Error(`${path} is not a route of this kit`);
    app.all(path, async (request, reply) => {
      const out = await kit.handleRequest({ method: request.method, path });
      if (!out) return reply.callNotFound();
      return reply.status(out.status).headers(out.headers).send(out.body);
    });
  }
};
