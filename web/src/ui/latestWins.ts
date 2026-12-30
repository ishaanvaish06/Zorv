export interface LatestWinsQueue<T> {
  push(value: T): void;
  done(): void;
}

// Sends one value at a time. While one is running, only the newest waiting value is kept.
export function createLatestWinsQueue<T>(send: (value: T) => void): LatestWinsQueue<T> {
  let busy = false;
  let waiting: { value: T } | null = null;

  return {
    push(value) {
      if (busy) {
        waiting = { value };
        return;
      }
      busy = true;
      send(value);
    },
    done() {
      if (waiting === null) {
        busy = false;
        return;
      }
      const { value } = waiting;
      waiting = null;
      send(value);
    },
  };
}
