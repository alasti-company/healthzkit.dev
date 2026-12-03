# healthzkit feature map

Start from `git diff --name-only origin/main...HEAD` and map each changed path here. Each feature file lists sub-feature IDs, user entry points, exact driving commands, and gotchas. `$H` is `.agents/skills/verify-healthzkit/control-healthzkit`.

| Feature                                             | File                                             | Changed paths that point here                                                                                                                |
| --------------------------------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Probe routes, HTTP status mapping, output filtering | [core-http-probes.md](core-http-probes.md)       | `packages/healthzkit/src/{http,healthkit,rollup,runner,executor,timeout,types}.ts`, `packages/healthzkit/src/formatter/**`                   |
| Scheduled readiness against a real dependency       | [scheduled-readiness.md](scheduled-readiness.md) | `packages/healthzkit/src/scheduler.ts`, `packages/postgres/**`, `apps/example-node/src/{app,index}.ts`, other `packages/<adapter>/**`        |
| Drain and graceful shutdown                         | [graceful-shutdown.md](graceful-shutdown.md)     | `apps/example-node/src/shutdown.ts`, `apps/example-node/src/index.ts`, `beginDrain`/`close`/`stop` in `packages/healthzkit/src/healthkit.ts` |
| Workers example (on-demand checks, HTML index)      | [workers-example.md](workers-example.md)         | `apps/example-hono/**`, `packages/http/**`                                                                                                   |
| Documentation site                                  | [docs-site.md](docs-site.md)                     | `apps/docs/**`                                                                                                                               |

Not mapped to a running surface (verify with tests or report as skipped): `tools/package-smoke.mjs` (`vp run -r build && vp run test:packages`), `tools/check-docs.mjs` (`vp run test:docs`), `tools/integration/**` (see `tools/integration/README.md`), `.changeset/**`, `.github/**`, `apps/example-node/{Dockerfile,k8s.yaml}`.

Adapters other than Postgres: drive them through a `lab` module (see core-http-probes.md) with a service you can start locally, or run their real-service suite from `tools/integration/README.md` (Redis, RabbitMQ, Kafka, MySQL, MongoDB). Cloud adapters (`sqs`, `s3`, `dynamo`, `azure-service-bus`, `paas`) need cloud services: skipped unless the change is provable with unit tests.
