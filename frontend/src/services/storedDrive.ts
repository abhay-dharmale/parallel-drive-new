/**
 * storedDrive.ts — forgetting a saved drive that cannot be restored.
 */
export interface RetireDeps {
  /** Id of the drive on screen now, if any. */
  liveSessionId(): string | null | undefined;
  stopSharing(): Promise<unknown>;
  clearStored(sessionId: string): Promise<unknown>;
}

/**
 * Sharing stops before the saved drive is removed, or the background
 * task could go on writing positions with nothing left to stop it.
 * A drive started meanwhile keeps its sharing and its own save.
 */
export async function retireStoredDrive(sessionId: string, deps: RetireDeps): Promise<void> {
  const live = deps.liveSessionId();
  if (!live || live === sessionId) {
    await deps.stopSharing().catch(() => {});
  }
  await deps.clearStored(sessionId).catch(() => {});
}
