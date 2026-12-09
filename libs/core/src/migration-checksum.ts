const encoder = new TextEncoder();
const domain = encoder.encode("uncutsql-migration-pair-v1\0");
const blockSize = 64;
const digestSize = 32;

// SHA-256 initial state and round constants (FIPS 180-4, sections 5.3.3 and 4.2.2).
const initialState = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
] as const;
const roundConstants = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotateRight(word: number, bits: number): number {
  return (word >>> bits) | (word << (32 - bits));
}

function compress(
  state: Uint32Array,
  schedule: Uint32Array,
  bytes: DataView,
  offset: number,
): void {
  for (let i = 0; i < 16; i++) {
    schedule[i] = bytes.getUint32(offset + i * 4);
  }
  for (let i = 16; i < schedule.length; i++) {
    const word15 = schedule[i - 15]!;
    const word2 = schedule[i - 2]!;
    const sigma0 = rotateRight(word15, 7) ^ rotateRight(word15, 18) ^ (word15 >>> 3);
    const sigma1 = rotateRight(word2, 17) ^ rotateRight(word2, 19) ^ (word2 >>> 10);
    schedule[i] = schedule[i - 16]! + sigma0 + schedule[i - 7]! + sigma1;
  }

  let a = state[0]!;
  let b = state[1]!;
  let c = state[2]!;
  let d = state[3]!;
  let e = state[4]!;
  let f = state[5]!;
  let g = state[6]!;
  let h = state[7]!;
  for (let i = 0; i < schedule.length; i++) {
    const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
    const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
    const choose = (e & f) ^ (~e & g);
    const majority = (a & b) ^ (a & c) ^ (b & c);
    const temp1 = h + sum1 + choose + roundConstants[i]! + schedule[i]!;
    const temp2 = sum0 + majority;
    h = g;
    g = f;
    f = e;
    e = (d + temp1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) >>> 0;
  }

  state[0] = state[0]! + a;
  state[1] = state[1]! + b;
  state[2] = state[2]! + c;
  state[3] = state[3]! + d;
  state[4] = state[4]! + e;
  state[5] = state[5]! + f;
  state[6] = state[6]! + g;
  state[7] = state[7]! + h;
}

function sha256(bytes: Uint8Array): Uint8Array {
  const state = new Uint32Array(initialState);
  const schedule = new Uint32Array(roundConstants.length);
  const input = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const remainder = bytes.byteLength % blockSize;
  const tailOffset = bytes.byteLength - remainder;
  for (let offset = 0; offset < tailOffset; offset += blockSize) {
    compress(state, schedule, input, offset);
  }

  // Append a one bit, zero padding and the original 64-bit bit length.
  const tail = new Uint8Array(remainder + 9 <= blockSize ? blockSize : 2 * blockSize);
  tail.set(bytes.subarray(tailOffset));
  tail[remainder] = 0x80;
  const padded = new DataView(tail.buffer);
  padded.setBigUint64(tail.byteLength - 8, BigInt(bytes.byteLength) * 8n);
  for (let offset = 0; offset < tail.byteLength; offset += blockSize) {
    compress(state, schedule, padded, offset);
  }

  const digest = new Uint8Array(digestSize);
  const output = new DataView(digest.buffer);
  for (let i = 0; i < state.length; i++) {
    output.setUint32(i * 4, state[i]!);
  }
  return digest;
}

export function hashMigrationPair(up: string | Uint8Array, down: string | Uint8Array): string {
  const pair = new Uint8Array(domain.length + 2 * digestSize);
  pair.set(domain);
  pair.set(sha256(typeof up === "string" ? encoder.encode(up) : up), domain.length);
  pair.set(
    sha256(typeof down === "string" ? encoder.encode(down) : down),
    domain.length + digestSize,
  );
  return Array.from(sha256(pair), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The lowercase hex SHA-256 of a text, the hash `hashMigrationPair` is built on. */
export function sha256Hex(text: string): string {
  return Array.from(sha256(encoder.encode(text)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
