import { describe, expect, it } from "vitest";
import SmokeWorker from "../src/worker/smoke.worker.js?worker";

describe("@paradox/studio web-worker smoke", () => {
  it("executes Vite ?worker module inside @vitest/web-worker", async () => {
    const worker = new SmokeWorker();
    const response = await new Promise<{ pong: string; coreVersion: string }>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<{ pong: string; coreVersion: string }>) => {
        resolve(event.data);
      };
      worker.onerror = (err) => {
        reject(new Error(err.message));
      };
      worker.postMessage({ ping: "paradox-smoke" });
    });
    worker.terminate();

    expect(response).toEqual({
      pong: "paradox-smoke",
      coreVersion: "0.5.0"
    });
  });
});
