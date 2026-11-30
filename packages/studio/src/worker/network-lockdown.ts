const BLOCKED_NETWORK_APIS = ["fetch", "XMLHttpRequest", "WebSocket", "EventSource"] as const;

const blockedImplementations = new Map<string, (...args: unknown[]) => never>();

function createBlockedCallable(apiName: string): (...args: unknown[]) => never {
  return function blockedNetworkCall(): never {
    throw new Error(
      `PARADOX Worker Security Violation: Network API "${apiName}" is disabled inside simulation workers.`
    );
  };
}

/**
 * Defense-in-depth runtime lockdown inside simulation Web Workers.
 * CSP `connect-src 'none'` is the primary browser control; this prevents accidental
 * invocation or probing of network globals from worker code.
 */
export function applyWorkerNetworkLockdown(): boolean {
  let allLocked = true;

  for (const apiName of BLOCKED_NETWORK_APIS) {
    let fn = blockedImplementations.get(apiName);
    if (!fn) {
      fn = createBlockedCallable(apiName);
      blockedImplementations.set(apiName, fn);
    }

    if (Reflect.get(globalThis, apiName) === fn) {
      continue;
    }

    const ok = Reflect.defineProperty(globalThis, apiName, {
      value: fn,
      writable: false,
      configurable: true,
      enumerable: false
    });
    if (!ok) {
      allLocked = false;
    }
  }

  if ("navigator" in globalThis && globalThis.navigator && typeof globalThis.navigator === "object") {
    let beaconFn = blockedImplementations.get("navigator.sendBeacon");
    if (!beaconFn) {
      beaconFn = createBlockedCallable("navigator.sendBeacon");
      blockedImplementations.set("navigator.sendBeacon", beaconFn);
    }
    try {
      if (Reflect.get(globalThis.navigator, "sendBeacon") !== beaconFn) {
        Reflect.defineProperty(globalThis.navigator, "sendBeacon", {
          value: beaconFn,
          writable: false,
          configurable: true,
          enumerable: false
        });
      }
    } catch {
      // WorkerNavigator implementations in some engines disallow overriding prototype methods.
    }
  }

  return allLocked && isWorkerNetworkLockedDown();
}

export function isWorkerNetworkLockedDown(): boolean {
  for (const apiName of BLOCKED_NETWORK_APIS) {
    const blockedFn = blockedImplementations.get(apiName);
    if (!blockedFn || Reflect.get(globalThis, apiName) !== blockedFn) {
      return false;
    }
  }
  return true;
}
