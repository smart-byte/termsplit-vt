/**
 * Public frame-protocol entry point (`@termsplit/terminal/frames`).
 *
 * Exposes the producer-agnostic `FrameStateSource`, binary/JSON frame and
 * resource decoders, mode bitfield constants, and wire types without pulling in
 * the in-process WASM VT engine.
 */

export { FrameStateSource, ModeBits } from "./sources/frame-source";
export type {
  FrameStateDiagnostics,
  ImageDecoder,
  ResourceEvictionEvent,
} from "./sources/frame-source";
export { decodeFrameUpdate, FRAME_DECODE_LIMITS, FrameDecodeError } from "./frame-decoder";
export type { FrameDecodeContext, FrameDecodeErrorCode } from "./frame-decoder";
export {
  decodeImageDropIds,
  decodeImageTransmission,
  decodeScrollbackPage,
  ResourceDecodeError,
  TERMINAL_RESOURCE_LIMITS,
} from "./resource-decoder";
export type {
  DecodedImageTransmission,
  DecodedScrollbackPage,
  ImageTransmissionFormat,
  ScrollbackDecodeContext,
} from "./resource-decoder";
export { BINARY_CELL_WORDS, BINARY_ROW_META_WORDS, FRAME_SCHEMA_VERSION } from "./types/frame";
export type {
  BinaryFramePayload,
  Cell,
  WireCell,
  CellColor,
  ColorOverrides,
  HyperlinkEntry,
  FrameRow,
  DirtyRow,
  ScrollbackRow,
  FrameCursor,
  FramePayload,
  FrameUpdate,
  ScrollbackWindow,
} from "./types/frame";
export { frameToVisibleText, wireCellsToRowText } from "./text-extraction";
export type { FrameTextOptions } from "./text-extraction";
