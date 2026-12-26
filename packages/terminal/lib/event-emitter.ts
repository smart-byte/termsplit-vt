import type { IEvent } from "./interfaces";

/**
 * Typed event channel. `event` subscribes a listener and returns a disposable. `fire` calls a
 * snapshot of the listeners; a listener that throws is reported to `onListenerError` and the
 * others still run.
 */
export class EventEmitter<T> {
  private listeners: Array<(arg: T) => void> = [];

  /** `onListenerError` receives a listener's error and the value; by default it is logged. */
  constructor(
    private readonly onListenerError: (error: unknown, value: T) => void = (error) => {
      console.error("[EventEmitter] listener failed", error);
    },
  ) {}

  /** True while at least one listener is subscribed. */
  get hasListeners(): boolean {
    return this.listeners.length > 0;
  }

  /** Calls every subscribed listener with `arg`. */
  fire(arg: T): void {
    // Snapshot the listener set so a listener can safely dispose itself (or a
    // sibling) without changing which callbacks receive the current event.
    // One embedder callback must never prevent terminal state from reaching the
    // remaining listeners.
    for (const listener of [...this.listeners]) {
      try {
        listener(arg);
      } catch (error) {
        try {
          this.onListenerError(error, arg);
        } catch (reportingError) {
          console.error("[EventEmitter] listener-error handler failed", reportingError);
        }
      }
    }
  }

  /** Subscribes a listener. The returned disposable unsubscribes it. */
  event: IEvent<T> = (listener) => {
    this.listeners.push(listener);
    return {
      dispose: () => {
        const index = this.listeners.indexOf(listener);
        if (index >= 0) {
          this.listeners.splice(index, 1);
        }
      },
    };
  };

  /** Unsubscribes every listener. */
  dispose(): void {
    this.listeners = [];
  }
}
