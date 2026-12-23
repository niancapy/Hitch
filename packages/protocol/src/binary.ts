export const PTY_BINARY_FRAME_TAG = 0x01;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function encodePtyInputFrame(ptyId: string, data: string | Uint8Array) {
  const id = encoder.encode(ptyId);
  if (!id.length || id.length > 0xffff) throw new RangeError("Invalid PTY id length");
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  const frame = new Uint8Array(3 + id.length + bytes.length);
  frame[0] = PTY_BINARY_FRAME_TAG;
  new DataView(frame.buffer).setUint16(1, id.length);
  frame.set(id, 3);
  frame.set(bytes, 3 + id.length);
  return frame;
}

export function decodePtyOutputFrame(buffer: ArrayBuffer) {
  const view = new DataView(buffer);
  if (view.byteLength < 3 || view.getUint8(0) !== PTY_BINARY_FRAME_TAG) throw new Error("Invalid PTY header");
  const length = view.getUint16(1);
  if (!length || length + 11 > view.byteLength) throw new RangeError("Invalid PTY id length");
  const ptyId = decoder.decode(new Uint8Array(buffer, 3, length));
  const endByteOffset = Number(view.getBigUint64(3 + length));
  const data = new Uint8Array(buffer, 11 + length);
  if (!Number.isSafeInteger(endByteOffset) || endByteOffset < data.length) throw new RangeError("Invalid PTY offset");
  return { ptyId, endByteOffset, data };
}
