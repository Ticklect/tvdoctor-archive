import { describe, expect, it } from "vitest";

import { androidDriverFailureCategory, androidPublicTargetLocation, androidPublicTerminationDetail } from "../src/android-product.js";

describe("Android privacy boundaries", () => {
  it("uses app identity rather than the selected ADB serial for public report targets", () => {
    const publicLocation = androidPublicTargetLocation("org.example.tv");

    expect(publicLocation).toBe("android-app://org.example.tv");
    expect(publicLocation).not.toContain("emulator-5554");
    expect(publicLocation).not.toContain("192.168.1.20:5555");
  });

  it("classifies private driver failures without copying package, device or window details", () => {
    expect(androidDriverFailureCategory("Driver could not settle BACK input: Android target org.private.app is not the focused foreground window; current focused window package is org.other.private.")).toBe("input-target-foreground-lost");
    expect(androidDriverFailureCategory("Driver could not settle SELECT input: Android observer socket connection closed on emulator-5554")).toBe("input-observer-transport");
    expect(androidDriverFailureCategory("driver threw private-token-12345")).toBe("unclassified");
    expect(androidDriverFailureCategory(undefined)).toBe("unclassified");
  });

  it("explains a foreground stop using a fixed message without device output", () => {
    const message = androidPublicTerminationDetail({
      complete: false,
      reason: "target-foreground-lost",
      detail: "unexpected focus on org.private.permissioncontroller",
    });
    expect(message).toContain("foreground window");
    expect(message).toContain("No input was sent for the unresolved action");
    expect(message).not.toContain("org.private");
  });
});
