/** Share one producer until its last consumer releases (including React StrictMode remounts). */
export function sharedSubscription(connect: () => () => void): () => () => void {
  let owners = 0;
  let disconnect: (() => void) | undefined;
  return () => {
    disconnect ??= connect();
    owners++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--owners === 0) {
        const stop = disconnect;
        disconnect = undefined;
        stop?.();
      }
    };
  };
}
