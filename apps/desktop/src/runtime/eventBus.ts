import type { Disposable } from "@vexel/sdk";

type Listener = (payload: unknown) => void;

const topicListeners = new Map<string, Set<Listener>>();

export const hostEventBus = {
  emit<T = unknown>(topic: string, payload: T): void {
    const set = topicListeners.get(topic);
    if (!set || set.size === 0) return;
    for (const listener of [...set]) {
      try {
        listener(payload);
      } catch (err) {
        console.error(`[Vexel EventBus] listener error on topic '${topic}':`, err);
      }
    }
  },

  on<T = unknown>(topic: string, listener: (payload: T) => void): Disposable {
    let set = topicListeners.get(topic);
    if (!set) {
      set = new Set<Listener>();
      topicListeners.set(topic, set);
    }
    const wrapped: Listener = (payload) => listener(payload as T);
    set.add(wrapped);
    return {
      dispose: () => {
        const cur = topicListeners.get(topic);
        if (!cur) return;
        cur.delete(wrapped);
        if (cur.size === 0) {
          topicListeners.delete(topic);
        }
      },
    };
  },
};
