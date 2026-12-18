import { gzipSync } from "node:zlib";
import { Timestamp } from "spacetimedb";
import { describe, expect, it } from "vitest";
import {
  decompressRelayFrame,
  RELAY_FRAME_BYTES,
} from "../scripts/relay-binary";
import { decodeRelayValue } from "../scripts/bitcraft-relay";

describe("binary relay frames", () => {
  it("accepts uncompressed frames and the requested gzip encoding", () => {
    const body = Buffer.from("relay application frame");
    expect(decompressRelayFrame(Buffer.concat([Buffer.of(0), body]))).toEqual(
      body,
    );
    expect(
      decompressRelayFrame(Buffer.concat([Buffer.of(2), gzipSync(body)])),
    ).toEqual(body);
  });

  it("rejects truncated gzip and caps decompressed data before the SDK sees it", () => {
    expect(() => decompressRelayFrame(Buffer.of(2, 0))).toThrow();
    const tooLarge = gzipSync(Buffer.alloc(RELAY_FRAME_BYTES + 1), {
      level: 1,
    });
    expect(() =>
      decompressRelayFrame(Buffer.concat([Buffer.of(2), tooLarge])),
    ).toThrow();
  });

  it("normalizes SDK options, enums and timestamps to the JSON collector contract", () => {
    const option = {
      Sum: {
        variants: [
          { name: "some", type: { U64: [] } },
          { name: "none", type: { Product: { elements: [] } } },
        ],
      },
    };
    const timestamp = {
      Product: {
        elements: [
          { name: "__timestamp_micros_since_unix_epoch__", type: { I64: [] } },
        ],
      },
    };
    const enumType = {
      Sum: { variants: [{ name: "queued", type: timestamp }] },
    };
    const budget = () => ({ remaining: 12 });
    const big = 9_007_199_254_740_993n;
    expect(decodeRelayValue(option, big, budget(), true)).toEqual({
      some: String(big),
    });
    expect(decodeRelayValue(option, undefined, budget(), true)).toEqual({
      none: {},
    });
    expect(
      decodeRelayValue(
        enumType,
        { tag: "queued", value: new Timestamp(big) },
        budget(),
        true,
      ),
    ).toEqual({
      queued: { __timestamp_micros_since_unix_epoch__: String(big) },
    });
  });
});
