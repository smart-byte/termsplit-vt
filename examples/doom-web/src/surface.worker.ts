/// <reference lib="webworker" />
// One band of the wall: writes the terminals and keeps their views on the surface of the page up to date.
import {
  TerminalSurfacePort,
  type TerminalPlace,
  type TerminalView,
} from "@termsplit/terminal/surface";
import { getEngine, init, type VtTerminalGroup } from "@termsplit/terminal/wasm";

/** Size of a terminal in device pixels, and the font that fills it. */
export type Cell = { width: number; height: number; fontSize: number };
export type Request =
  | { type: "start"; first: number; count: number; across: number; cell: Cell; port: MessagePort }
  | { type: "write"; data: Uint8Array; offsets: Uint32Array }
  | { type: "render" }
  | { type: "layout"; cell: Cell }
  | { type: "snapshot"; terminal: number };
export type Reply =
  | { type: "ready"; count: number }
  | { type: "done"; work: number }
  | { type: "snapshot"; bytes: Uint8Array }
  | { type: "error"; error: string };

let group: VtTerminalGroup;
let surface: TerminalSurfacePort;
let views: TerminalView[] = [];
let cell: Cell;
/** Place of a view for the size in `cell`. */
let placeOf: (i: number) => TerminalPlace;

async function start(request: Extract<Request, { type: "start" }>): Promise<Reply> {
  const { first, count, across, port } = request;
  cell = request.cell;
  await init();
  group = getEngine().createTerminalGroup(count, 1, 1, { scrollbackLimit: 1 });
  surface = new TerminalSurfacePort(port);
  placeOf = (i) => ({
    left: ((first + i) % across) * cell.width,
    top: Math.floor((first + i) / across) * cell.height,
    fontSize: cell.fontSize,
    cursor: false,
  });
  views = Array.from({ length: count }, (_, index) =>
    surface.add({ group, index }, placeOf(index)),
  );
  return { type: "ready", count };
}

async function answer(request: Exclude<Request, { type: "layout" }>): Promise<Reply> {
  const started = performance.now();
  if (request.type === "start") return start(request);
  if (request.type === "snapshot")
    return { type: "snapshot", bytes: group.snapshot(request.terminal) };
  if (request.type === "write") group.write(request.data, request.offsets);
  else await surface.render();
  return { type: "done", work: performance.now() - started };
}

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  // Has no answer, since it can come while another request waits for one, also before there are views.
  if (data.type === "layout") {
    ({ cell } = data);
    views.forEach((view, i) => view.move(placeOf(i)));
    return;
  }
  const reply = await answer(data).catch(
    (error: unknown): Reply => ({ type: "error", error: String(error) }),
  );
  (self as DedicatedWorkerGlobalScope).postMessage(reply);
};
