export type EventHandler = (payload: unknown) => void;

export interface EventBus {
  publish(channel: string, payload: unknown): Promise<void>;
  subscribe(channel: string, handler: EventHandler): () => void;
}

/**
 * In-memory pub/sub EventBus for single-node dev and tests.
 *
 * Production replacement:
 *   Swap for Redis Pub/Sub / Redis Streams / NATS so any API pod can dispatch
 *   jobs or kill-switch commands to the specific Print Gateway pod holding
 *   the agent's WebSocket connection.
 */
export class InMemoryEventBus implements EventBus {
  private readonly channels = new Map<string, Set<EventHandler>>();

  async publish(channel: string, payload: unknown): Promise<void> {
    const listeners = this.channels.get(channel);
    if (!listeners) {
      return;
    }
    for (const handler of [...listeners]) {
      handler(payload);
    }
  }

  subscribe(channel: string, handler: EventHandler): () => void {
    let listeners = this.channels.get(channel);
    if (!listeners) {
      listeners = new Set();
      this.channels.set(channel, listeners);
    }
    listeners.add(handler);

    return () => {
      const current = this.channels.get(channel);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.channels.delete(channel);
      }
    };
  }
}
