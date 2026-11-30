import { PARADOX_CORE_VERSION } from "@paradox/core";

self.addEventListener("message", (event: MessageEvent<{ ping?: string }>) => {
  self.postMessage({
    pong: event.data.ping ?? "empty",
    coreVersion: PARADOX_CORE_VERSION
  });
});
