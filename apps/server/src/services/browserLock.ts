export interface BrowserLockState {
  locked: boolean;
  activeHolder: string | null;
  activeSince: string | null;
  queueLength: number;
}

export interface BrowserLockWaitInfo {
  activeHolder: string | null;
  queuePosition: number;
}

export interface AcquireBrowserLockOptions {
  onWait?: (info: BrowserLockWaitInfo) => void;
}

interface WaitQueueItem {
  holder: string;
  resolve: (release: () => void) => void;
}

let locked = false;
let activeHolder: string | null = null;
let activeSince: string | null = null;
const waitQueue: WaitQueueItem[] = [];

function createReleaseFn(): () => void {
  let released = false;

  return () => {
    if (released) return;
    released = true;

    const next = waitQueue.shift();
    if (next) {
      activeHolder = next.holder;
      activeSince = new Date().toISOString();
      const nextRelease = createReleaseFn();
      queueMicrotask(() => {
        next.resolve(nextRelease);
      });
      return;
    }

    locked = false;
    activeHolder = null;
    activeSince = null;
  };
}

export function isBrowserBusy(): boolean {
  return locked;
}

export function getBrowserLockState(): BrowserLockState {
  return {
    locked,
    activeHolder,
    activeSince,
    queueLength: waitQueue.length,
  };
}

export function acquireBrowserLock(
  holder: string,
  options?: AcquireBrowserLockOptions
): Promise<() => void> {
  if (!locked) {
    locked = true;
    activeHolder = holder;
    activeSince = new Date().toISOString();
    return Promise.resolve(createReleaseFn());
  }

  const queuePosition = waitQueue.length + 1;
  options?.onWait?.({
    activeHolder,
    queuePosition,
  });

  return new Promise<() => void>((resolve) => {
    waitQueue.push({ holder, resolve });
  });
}

export async function withBrowserLock<T>(
  holder: string,
  fn: () => Promise<T>,
  options?: AcquireBrowserLockOptions
): Promise<T> {
  const release = await acquireBrowserLock(holder, options);
  try {
    return await fn();
  } finally {
    release();
  }
}
