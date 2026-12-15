import { servicePort, serviceUrl } from "./integration.ts";

// One attempt with one-second connect and request bounds by default; credentials come from
// the URL so the AWS SDK never falls back to the environment, a profile, or instance metadata.
export function localstackConfig({
  port = servicePort("LOCALSTACK"),
  requestTimeout = 1_000,
}: { port?: number; requestTimeout?: number } = {}) {
  const url = new URL(serviceUrl("LOCALSTACK"));
  if (!url.username || !url.password) {
    throw new Error("HEALTHZKIT_LOCALSTACK_URL must include an access key ID and secret key");
  }
  return {
    endpoint: `${url.protocol}//${url.hostname}:${port}`,
    region: "us-east-1",
    credentials: {
      accessKeyId: decodeURIComponent(url.username),
      secretAccessKey: decodeURIComponent(url.password),
    },
    maxAttempts: 1,
    requestHandler: { connectionTimeout: 1_000, requestTimeout, throwOnRequestTimeout: true },
  };
}
