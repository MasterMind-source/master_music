export function createSoundBrowserRequests() {
  let preview = 0;
  let confirmation = 0;

  return {
    stopPreview: () => { preview++; },
    previewToken: () => preview,
    isCurrentPreview: (token: number) => token === preview,
    cancelConfirmation: () => { confirmation++; },
    async confirm(lock: (busy: boolean) => void, commit: (isCurrent: () => boolean) => Promise<void>) {
      const confirmationId = ++confirmation;
      const isCurrent = () => confirmationId === confirmation;
      lock(true);
      try {
        await commit(isCurrent);
      } finally {
        if (isCurrent()) lock(false);
      }
    },
  };
}
