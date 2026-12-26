// Numbers in the address of the pages. Anything the page cannot use gives the default, so that a
// value in the address can never start more machines, memory or terminals than the page allows.

/**
 * A whole number from the address: a decimal number within `min` and `max` (rounded down), or
 * `fallback` when the value is missing or is not a decimal number.
 */
export function wholeParam(
  value: string | null,
  min: number,
  max: number,
  fallback: number,
): number {
  if (value === null || !/^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i.test(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(Number(value))));
}

/** The fewest Linux machines of the wall: 2,880 MB of terminals need 1,024 MB for each machine at most. */
export const MIN_MACHINES = 3;
/**
 * Memory of all machines that the 64,000 terminals need, in MB: ten machines of 288 MB each. Fewer
 * machines hold more terminals each and need more memory each.
 */
const TERMINAL_MEGABYTES = 2880;
/** The most memory of one machine: the kernel's module declares 16,384 pages of 64 KiB. */
const MAX_MACHINE_MEGABYTES = 1024;

/**
 * The Linux machines of the wall from `?machines=`, which the wall starts beside the Doom machine.
 * Fewer than `MIN_MACHINES` do not fit the memory of one machine.
 */
export function machinesParam(search = location.search): number {
  return wholeParam(new URLSearchParams(search).get("machines"), MIN_MACHINES, 32, 10);
}

/**
 * The memory of each machine in MB, from `?megabytes=`: at least what the terminals need with
 * `machines` machines, and at most one machine's limit. Without the address the need is the value.
 */
export function megabytesParam(value: string | null, machines: number): number {
  const need = Math.ceil(TERMINAL_MEGABYTES / machines);
  return Math.min(
    MAX_MACHINE_MEGABYTES,
    Math.max(need, wholeParam(value, 1, MAX_MACHINE_MEGABYTES, need)),
  );
}

/** Pane grids of the widgets, from one terminal to 1,000. Doom's 320 columns split evenly. */
export const LAYOUTS = [
  [1, 1],
  [2, 2],
  [4, 4],
  [5, 5],
  [8, 8],
  [10, 10],
  [16, 10],
  [20, 20],
  [32, 20],
  [40, 25],
] as const;

/** The layout that `WxH` names in the address, when it is one of `LAYOUTS`; otherwise `fallback`. */
export function gridParam(
  value: string | null,
  fallback: readonly [number, number],
): readonly [number, number] {
  return LAYOUTS.find(([x, y]) => `${x}x${y}` === value) ?? fallback;
}
