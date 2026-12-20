export function workbenchWindow<T extends object>(
  create: () => Promise<T>,
  load: (window: T) => Promise<void>,
) {
  let current: T | null = null;
  let opening: Promise<void> | undefined;

  return {
    current: () => current,
    open(): Promise<void> {
      if (opening) return opening;
      if (current) return Promise.resolve();
      opening = create().then(window => {
        current = window;
        return load(window);
      }).finally(() => {
        opening = undefined;
      });
      return opening;
    },
    closed(window: T) {
      if (current !== window) return false;
      current = null;
      return true;
    },
  };
}
