export function requestId(version: 4 | 7 = 4) {
  // LAN HTTP may lack randomUUID. The host accepts UUID strings only.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  if (version === 7) {
    // Room message IDs require a big-endian, 48-bit Unix millisecond timestamp.
    for (let i = 5, ms = Date.now(); i >= 0; i--, ms = Math.floor(ms / 256)) bytes[i] = ms & 255;
  }
  bytes[6] = (bytes[6]! & 15) | (version << 4);
  bytes[8] = (bytes[8]! & 63) | 128;
  return Array.from(bytes, (b, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + b.toString(16).padStart(2, "0")).join("");
}
