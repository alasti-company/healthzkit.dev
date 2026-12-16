# @healthzkit/azure-service-bus

## 0.2.1

### Patch Changes

- ec52a70: Report the check signal's reason (or the `operationTimeoutMs` deadline error) when a check is cancelled, instead of the Azure SDK's `AbortError`. An adapter-owned administration client now uses its own keep-alive HTTP agents, and the adapter gains a `dispose` that destroys them on `kit.close()`. Supplied clients still get no disposal hook and are left untouched.
- Updated dependencies [38f567b]
  - @healthzkit/shared@0.2.0

## 0.2.0

### Minor Changes

- ccaaeef: Add an Azure Service Bus administration adapter for configured queue runtime properties, with supplied or lazily constructed clients, cooperative operation deadlines, and optional backlog thresholds. Document management permissions and the limits of management-only health checks.
