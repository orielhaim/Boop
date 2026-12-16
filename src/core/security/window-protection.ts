type WindowControls = {
  capture: (prevent: boolean) => Promise<void>;
  switcher?: (protect: boolean) => Promise<void>;
};

// The app switcher has no per-screen keys. Serialize native changes, including
// a blur during acquisition, and keep protection until the last owner leaves.
export function createWindowProtection({ capture, switcher }: WindowControls) {
  let lock = false;
  let screens = 0;
  let capturingBlocked: boolean | undefined = false;
  let switcherProtected: boolean | undefined = false;
  let turn = Promise.resolve();

  function update() {
    const result = turn.then(async () => {
      const prevent = screens > 0 || (!switcher && lock);
      const protect = screens > 0 || lock;
      if (switcher && switcherProtected !== protect) {
        switcherProtected = undefined;
        await switcher(protect);
        switcherProtected = protect;
      }
      if (capturingBlocked !== prevent) {
        capturingBlocked = undefined;
        await capture(prevent);
        capturingBlocked = prevent;
      }
    });
    turn = result.catch(() => undefined);
    return result;
  }

  return {
    setAppLock(enabled: boolean) {
      lock = enabled;
      return update().catch((error: unknown) => {
        if (enabled && lock) {
          lock = false;
          void update().catch(() => undefined);
        }
        throw error;
      });
    },
    protectSecrets(ready: () => void, failed: () => void) {
      let current = true;
      screens++;
      function release() {
        if (!current) return;
        current = false;
        screens--;
        void update().catch(() => undefined);
      }
      void update().then(
        () => {
          if (current) ready();
        },
        () => {
          if (!current) return;
          release();
          failed();
        },
      );
      return release;
    },
  };
}
