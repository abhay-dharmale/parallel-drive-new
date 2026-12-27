/**
 * broadcastOutbox.ts — broadcasts that survive a dead socket.
 *
 * A half-open socket can leave channel.send() pending forever, so
 * every send (first try and flush alike) races a cap; anything not
 * confirmed goes back to the queue. A capped send may still arrive
 * later: receivers drop the repeat by its eventId.
 */
import { OfflineQueue } from './networkResilience';

export interface OutboxChannel {
  send(message: {
    type: 'broadcast';
    event: string;
    payload: Record<string, unknown>;
  }): Promise<unknown>;
}

interface Outgoing {
  event: string;
  payload: Record<string, unknown>;
  /** Order of the intent; a newer one for the same key replaces it. */
  seq: number;
}

export class BroadcastOutbox {
  private readonly queue: OfflineQueue<Outgoing>;
  private latest = new Map<string, number>();
  private seq = 0;
  /** Bumped by clear(): nothing from an ended drive is kept. */
  private generation = 0;

  constructor(
    maxSize: number,
    ttlMs: number,
    private readonly sendCapMs: number
  ) {
    this.queue = new OfflineQueue<Outgoing>(maxSize, ttlMs);
  }

  /** Resolves 'sent', 'queued', or 'dropped' (ended or replaced). */
  async send(
    channel: OutboxChannel,
    event: string,
    payload: Record<string, unknown>,
    key: string
  ): Promise<'sent' | 'queued' | 'dropped'> {
    const generation = this.generation;
    const startedAt = Date.now();
    const item: Outgoing = { event, payload, seq: ++this.seq };
    this.latest.set(key, item.seq);
    if (await this.attempt(channel, item)) return 'sent';
    if (!this.isCurrent(generation, key, item)) return 'dropped';
    // Lateness counts from the tap, not from when the send gave up.
    this.queue.enqueue(key, item, startedAt);
    return 'queued';
  }

  async flush(channel: OutboxChannel): Promise<void> {
    const generation = this.generation;
    await Promise.all(
      this.queue.drain(Date.now()).map(async (queued) => {
        // Replaced by a newer intent that was already delivered.
        if (!this.isCurrent(generation, queued.key, queued.payload)) return;
        if (await this.attempt(channel, queued.payload)) return;
        if (this.isCurrent(generation, queued.key, queued.payload)) {
          this.queue.requeue(queued, Date.now());
        }
      })
    );
  }

  clear(): void {
    this.generation += 1;
    this.queue.clear();
    this.latest.clear();
  }

  get size(): number {
    return this.queue.size;
  }

  private isCurrent(generation: number, key: string, item: Outgoing): boolean {
    return generation === this.generation && this.latest.get(key) === item.seq;
  }

  private async attempt(channel: OutboxChannel, item: Outgoing): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        channel.send({ type: 'broadcast', event: item.event, payload: item.payload }),
        new Promise<'cap'>((resolve) => {
          timer = setTimeout(() => resolve('cap'), this.sendCapMs);
        }),
      ]);
      return result === 'ok';
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}
