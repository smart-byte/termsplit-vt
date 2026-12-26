import { describe, expect, test, vi } from "vitest";
import { EventEmitter } from "./event-emitter";

describe("EventEmitter", () => {
  test("isolates listener failures and still notifies later listeners", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const emitter = new EventEmitter<number>();
    const later = vi.fn();
    emitter.event(() => {
      throw new Error("embedder failure");
    });
    emitter.event(later);

    expect(() => emitter.fire(7)).not.toThrow();
    expect(later).toHaveBeenCalledWith(7);
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });

  test("uses a snapshot when a listener disposes another listener", () => {
    const emitter = new EventEmitter<void>();
    const later = vi.fn();
    let laterSubscription: { dispose(): void };
    emitter.event(() => laterSubscription.dispose());
    laterSubscription = emitter.event(later);

    emitter.fire();
    emitter.fire();

    expect(later).toHaveBeenCalledOnce();
  });

  test("reports listener failures through an embedder-provided hook", () => {
    const report = vi.fn();
    const emitter = new EventEmitter<number>(report);
    const failure = new Error("embedder failure");
    emitter.event(() => {
      throw failure;
    });

    emitter.fire(7);

    expect(report).toHaveBeenCalledWith(failure, 7);
  });
});
