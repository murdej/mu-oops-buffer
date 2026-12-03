interface LockManagerLike {
  request<T>(name: string, callback: () => Promise<T>): Promise<T>;
}

/**
 * Runs `fn` exclusively – across all windows, tabs, workers and service workers
 * of the same origin via the Web Locks API. Falls back to an in-process mutex
 * when Web Locks are not available.
 */
export function createLock(name: string, locks?: LockManagerLike | null) {
  const manager: LockManagerLike | undefined =
    locks ?? (globalThis.navigator as { locks?: LockManagerLike } | undefined)?.locks;

  let tail: Promise<unknown> = Promise.resolve();

  return function withLock<T>(fn: () => Promise<T>): Promise<T> {
    if (manager && typeof manager.request === 'function') {
      return manager.request(name, fn);
    }
    const run = tail.then(fn, fn);
    tail = run.catch(() => undefined);
    return run;
  };
}
