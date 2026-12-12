import { describe, expect, it } from "vitest";
import { sanitiseSnapshotUrl } from "../src/security.js";

describe("bounded private URL route identity", () => {
  const original = "https://user:pass@example.test/private/path?tab=first&tab=second&view=details&token=do-not-show";

  it("preserves duplicate parameter order without exposing selector values", () => {
    const token = sanitiseSnapshotUrl(original);
    expect(token).toBe(sanitiseSnapshotUrl(
      "https://example.test/private/path?view=details&tab=first&token=another-secret&tab=second",
    ));
    expect(token).not.toBe(sanitiseSnapshotUrl(
      "https://example.test/private/path?tab=second&tab=first&view=details",
    ));
    expect(token).toMatch(/^https:\/\/example\.test\/__tvroute\/r_[a-f0-9]{24}\?tab=r_[a-f0-9]{24}&view=r_[a-f0-9]{24}$/u);
    for (const secret of ["user", "pass", "private", "first", "second", "details", "do-not-show"]) {
      expect(token).not.toContain(secret);
    }
  });

  it("keeps unrelated keys reorderable and identical repeated values equivalent", () => {
    const first = sanitiseSnapshotUrl("https://example.test/?tab=a&view=search&tab=a&screen=home");
    const reordered = sanitiseSnapshotUrl("https://example.test/?screen=home&tab=a&tab=a&view=search");
    expect(first).toBe(reordered);
    expect(sanitiseSnapshotUrl("https://example.test/?tab=a&tab=a&tab=a&screen=home"))
      .not.toBe(first);
  });

  it("retains ordered duplicates in SPA hash routes and bounded overflow", () => {
    const route = "https://example.test/#/app?tab=first&view=search&tab=second";
    const swapped = "https://example.test/#/app?tab=second&view=search&tab=first";
    expect(sanitiseSnapshotUrl(route)).not.toBe(sanitiseSnapshotUrl(swapped));

    const names = ["route", "view", "screen", "panel", "section", "mode", "page", "step", "id", "item", "title", "episode", "video", "tab"];
    const other = names.map((name, index) => `${name}=private-${index}`).join("&");
    const first = sanitiseSnapshotUrl(`https://example.test/?${other}&video=x&video=y`);
    const reversed = sanitiseSnapshotUrl(`https://example.test/?video=y&${other}&video=x`);
    expect(first).not.toBe(reversed);
    expect(first.length).toBeLessThan(700);
    expect(first).not.toContain("private-");
  });

  it("handles thousands of ordered duplicates without growing output", () => {
    const tokens = Array.from({ length: 1600 }, (_, index) => `tab=private-${index}`);
    const first = sanitiseSnapshotUrl(`https://example.test/?${tokens.join("&")}`);
    const reversed = sanitiseSnapshotUrl(`https://example.test/?${[...tokens].reverse().join("&")}`);
    expect(first).not.toBe(reversed);
    expect(first.length).toBeLessThan(200);
    expect(first).not.toContain("private");
  });
});
