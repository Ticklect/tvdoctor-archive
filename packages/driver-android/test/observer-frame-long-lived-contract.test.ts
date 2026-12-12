import { describe, expect, it } from "vitest";
import { ANDROID_OBSERVER_MAX_FRAME_BYTES, ObserverFrameDecoder } from "../src/observer-protocol.js";

function frame(value: unknown): Uint8Array {
  const payload = Buffer.from(JSON.stringify(value), "utf8");
  const result = Buffer.allocUnsafe(payload.byteLength + 4);
  result.writeUInt32BE(payload.byteLength, 0);
  payload.copy(result, 4);
  return result;
}

describe("long-lived observer decoder contract", () => {
  it("keeps mixed large and small response order after a threshold crossing", () => {
    const large = { id: 1, text: "x".repeat(160 * 1024) };
    const small = [{ id: 2 }, { id: 3 }, { id: 4 }];
    const first = frame(large);
    const trailing = Buffer.concat(small.map((item) => frame(item)));
    const decoder = new ObserverFrameDecoder();
    const observed: unknown[] = [];

    // The producer may reuse its incoming Uint8Array after every push.
    for (let offset = 0; offset < first.byteLength; offset += 4_096) {
      const original = first.subarray(offset, offset + 4_096);
      const mutableInput = Uint8Array.from(original);
      observed.push(...decoder.push(mutableInput));
      mutableInput.fill(0);
    }
    observed.push(...decoder.push(trailing));
    expect(observed).toEqual([large, ...small]);
    decoder.finish();
  });

  it("decodes split UTF-8 characters across internal segment boundaries", () => {
    const value = { id: 12, text: "z".repeat(65_530) + "🦆".repeat(150) };
    const encoded = frame(value);
    const decoder = new ObserverFrameDecoder();
    const results: unknown[] = [];
    for (let offset = 0; offset < encoded.byteLength; offset += 1_037) {
      results.push(...decoder.push(encoded.subarray(offset, offset + 1_037)));
    }
    expect(results).toEqual([value]);
    decoder.finish();
  });

  it("owns each complete small reply after a large reply when the producer reuses its input buffer", () => {
    const decoder = new ObserverFrameDecoder();
    const initial = frame({ id: 1, text: "x".repeat(160 * 1024) });
    const firstReplies: unknown[] = [];
    for (let offset = 0; offset < initial.byteLength; offset += 4_096) {
      firstReplies.push(...decoder.push(initial.subarray(offset, offset + 4_096)));
    }
    expect(firstReplies).toEqual([{ id: 1, text: "x".repeat(160 * 1024) }]);

    const reusable = new Uint8Array(1_024);
    const replies: unknown[] = [];
    for (let id = 2; id < 102; id += 1) {
      const expected = { id, text: "ok".repeat(190) };
      const encoded = frame(expected);
      reusable.set(encoded, 0);
      replies.push(...decoder.push(reusable.subarray(0, encoded.byteLength)));
      reusable.fill(0);
    }
    expect(replies).toEqual(Array.from({ length: 100 }, (_, index) => ({
      id: index + 2,
      text: "ok".repeat(190),
    })));
    decoder.finish();
  });

  it("preserves malformed JSON error and subsequent frame recovery on the scratch path", () => {
    const decoder = new ObserverFrameDecoder();
    const initial = frame({ id: 1, data: "x".repeat(90 * 1024) });
    for (let offset = 0; offset < initial.byteLength; offset += 4_096) {
      decoder.push(initial.subarray(offset, offset + 4_096));
    }

    const invalid = Buffer.from("{broken", "utf8");
    const malformed = Buffer.allocUnsafe(invalid.byteLength + 4);
    malformed.writeUInt32BE(invalid.byteLength, 0);
    invalid.copy(malformed, 4);
    expect(() => decoder.push(malformed)).toThrowError("Observer frame contains malformed JSON.");
    expect(decoder.push(frame({ id: 2, healthy: true }))).toEqual([{ id: 2, healthy: true }]);
    decoder.finish();
  });

  it("rejects invalid lengths and retains the exact partial-frame ending error", () => {
    const invalid = Buffer.alloc(4);
    invalid.writeUInt32BE(ANDROID_OBSERVER_MAX_FRAME_BYTES + 1);
    const invalidDecoder = new ObserverFrameDecoder();
    expect(() => invalidDecoder.push(invalid)).toThrowError("Observer frame length is invalid.");

    const partialDecoder = new ObserverFrameDecoder();
    const partial = frame({ id: 10, text: "t".repeat(96 * 1024) });
    for (let offset = 0; offset < partial.byteLength - 3; offset += 8_192) {
      partialDecoder.push(partial.subarray(offset, Math.min(offset + 8_192, partial.byteLength - 3)));
    }
    expect(() => partialDecoder.finish()).toThrowError("Observer connection ended with a partial frame.");
  });

  it("accepts a maximum-size frame through reusable one-byte input without retaining per-chunk views", () => {
    const text = "x".repeat(ANDROID_OBSERVER_MAX_FRAME_BYTES - 2);
    const encoded = frame(text);
    expect(encoded.byteLength).toBe(ANDROID_OBSERVER_MAX_FRAME_BYTES + 4);
    const decoder = new ObserverFrameDecoder();
    const prefix = Uint8Array.from(encoded.subarray(0, 64 * 1024 + 1));
    expect(decoder.push(prefix)).toEqual([]);
    prefix.fill(0);

    const oneByte = new Uint8Array(1);
    let completed: readonly unknown[] = [];
    for (let offset = 64 * 1024 + 1; offset < encoded.byteLength; offset += 1) {
      oneByte[0] = encoded[offset] ?? 0;
      const result = decoder.push(oneByte);
      if (result.length > 0) completed = result;
      oneByte[0] = 0;
    }
    expect(completed).toEqual([text]);
    decoder.finish();
  }, 30_000);

  it("releases completed large frames while retaining a valid trailing partial frame", () => {
    const values = [1, 2, 3, 4].map((id) => ({ id, text: "z".repeat(256 * 1024) }));
    const frames = values.map((value) => frame(value));
    const decoder = new ObserverFrameDecoder();
    const prefix = frames[0];
    if (prefix === undefined) throw new Error("Missing first test frame.");
    expect(decoder.push(prefix.subarray(0, 64 * 1024 + 1))).toEqual([]);
    const tail = 80 * 1024;
    const appended = Buffer.concat([
      prefix.subarray(64 * 1024 + 1),
      ...frames.slice(1, 3),
      frames[3]?.subarray(0, tail) ?? Buffer.alloc(0),
    ]);
    expect(decoder.push(appended)).toEqual(values.slice(0, 3));
    expect(() => decoder.finish()).toThrowError("Observer connection ended with a partial frame.");
    const last = frames[3];
    if (last === undefined) throw new Error("Missing final test frame.");
    expect(decoder.push(last.subarray(tail))).toEqual([values[3]]);
    decoder.finish();
    // An emptied decoder must not retain stale framing state on the same socket.
    expect(decoder.push(frame({ id: 5 }))).toEqual([{ id: 5 }]);
    decoder.finish();
  });
});
