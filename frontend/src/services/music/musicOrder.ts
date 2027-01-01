/**
 * Order and saving of shared music (live test 2027-01-01).
 *
 * Two counters that used to be one:
 *   - the song counter (eventSeq): orders play/pause/seek/skip between
 *     phones. It follows the shared clock, so a phone that restarted or
 *     joined late never looks older than the others.
 *   - the save revision: the server's own counter for its one saved row.
 *     Only ever used to save.
 */

export function nextMusicSeq(previous: number | null | undefined, serverNowMs: number): number {
  const clock = Number.isFinite(serverNowMs) ? Math.floor(serverNowMs / 1000) : 0;
  return Math.max((previous || 0) + 1, clock);
}

/**
 * The server accepts an id once. A pause or a new leader reuses the
 * song's event id, so the saved id also carries the counter and leader.
 */
export function savedEventId(eventId: string, seq: number, leaderId: string): string {
  return `${eventId}~${seq}~${leaderId.slice(0, 8)}`;
}

export interface MusicSave {
  eventId: string;
  eventSeq: number;
  songId: string;
  songMetadata?: unknown;
  playbackAuthorityUserId: string;
  requestingUserId?: string;
  positionMs: number;
  isPlaying: boolean;
  startAtServerMs?: number | null;
}

export interface MusicSaveResult {
  status: number;
  /** Saved revision, on success. */
  revision?: number;
  code?: string;
  currentRevision?: number;
}

/** Up to five phones may save at the same moment. */
const MAX_TRIES = 4;

export function createMusicStateSaver(deps: {
  post: (body: MusicSave & { expectedRevision: number }, driveId: string) => Promise<MusicSaveResult>;
  /** The newest song counter this phone knows. */
  currentSeq: () => number;
}) {
  let driveId = '';
  let revision = 0;
  let lastSavedId = '';
  let queue: Promise<unknown> = Promise.resolve();

  const use = (id: string) => {
    if (id === driveId) return;
    driveId = id;
    revision = 0;
    lastSavedId = '';
  };

  const run = async (id: string, save: MusicSave): Promise<boolean> => {
    use(id);
    const eventId = savedEventId(save.eventId, save.eventSeq, save.playbackAuthorityUserId);
    if (eventId === lastSavedId) return true;
    for (let i = 0; i < MAX_TRIES; i++) {
      // Something newer happened: that one gets saved instead.
      if (save.eventSeq < deps.currentSeq()) return false;
      const res = await deps.post({ ...save, eventId, expectedRevision: revision }, id);
      if (id !== driveId) return false;
      if (res.status >= 200 && res.status < 300) {
        if (typeof res.revision === 'number') revision = Math.max(revision, res.revision);
        lastSavedId = eventId;
        return true;
      }
      // Another phone saved this very event.
      if (res.code === 'IDEMPOTENCY_KEY_REUSE') {
        lastSavedId = eventId;
        return true;
      }
      if (res.status !== 409 || typeof res.currentRevision !== 'number') return false;
      revision = res.currentRevision;
    }
    return false;
  };

  return {
    save(id: string, save: MusicSave): Promise<boolean> {
      const next = queue.then(() => run(id, save));
      queue = next.catch(() => {});
      return next;
    },
    /** The revision read from the server. */
    learn(id: string, serverRevision: number): void {
      use(id);
      if (Number.isFinite(serverRevision)) revision = Math.max(revision, serverRevision);
    },
  };
}

export interface SavedMusic {
  eventId: string;
  seq: number;
  /** False: this phone already knows this or something newer. */
  news: boolean;
  /** Server time at which the saved position was being played. */
  playingFromMs: number | null;
}

export function readSavedMusic(
  saved: {
    eventId?: unknown;
    revision?: unknown;
    positionMs?: number;
    isPlaying?: boolean;
    serverTimestamp?: unknown;
    startAtServerMs?: unknown;
    songMetadata?: { durationMs?: unknown } | null;
  },
  now: { currentSeq: number; serverNowMs: number }
): SavedMusic {
  const [eventId, rawSeq] = String(saved.eventId ?? '').split('~');
  const parsed = Number(rawSeq);
  const seq = rawSeq && Number.isSafeInteger(parsed) ? parsed : Number(saved.revision) || 0;
  const savedAt = typeof saved.serverTimestamp === 'number' ? saved.serverTimestamp : null;
  const startAt = typeof saved.startAtServerMs === 'number' ? saved.startAtServerMs : null;
  const playingFromMs = startAt ?? savedAt;
  const durationMs = Number(saved.songMetadata?.durationMs) || 0;
  const ended =
    saved.isPlaying === true &&
    durationMs > 0 &&
    playingFromMs !== null &&
    (saved.positionMs ?? 0) + now.serverNowMs - playingFromMs >= durationMs;
  return { eventId, seq, news: seq > now.currentSeq && !ended, playingFromMs };
}
