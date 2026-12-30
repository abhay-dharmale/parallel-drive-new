/**
 * inviteLink.ts — what an invite link may do right now (pure).
 * A drive that is running or waiting is never left by a link: the
 * driver would stay in the old drive as a ghost.
 */
export function inviteLinkAction(
  code: string,
  session: { code: string; status: string } | null | undefined
): 'join' | 'already-in' | 'busy' {
  if (!session || (session.status !== 'active' && session.status !== 'waiting')) {
    return 'join';
  }
  return session.code.toUpperCase() === code ? 'already-in' : 'busy';
}
