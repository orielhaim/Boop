import { describe, expect, test } from "bun:test";
import {
  SocialBridgeError,
  socialBridgeError,
  socialCall,
} from "@/core/social/errors";

describe("Social bridge errors", () => {
  test("retains native cancellation and stale handle codes", () => {
    expect(socialBridgeError({ code: "SocialCancelled" }).code).toBe(
      "SocialCancelled",
    );
    expect(socialBridgeError({ code: "SocialSessionClosed" }).code).toBe(
      "SocialSessionClosed",
    );
    expect(socialBridgeError({ code: "SocialWindowClosed" }).code).toBe(
      "SocialWindowClosed",
    );
  });

  test("normalizes invalid arguments and wrapped SDK errors", () => {
    expect(socialBridgeError({ code: "SocialInvalidArgument" }).code).toBe(
      "SocialInvalidArgument",
    );
    expect(
      socialBridgeError({ message: "Operation failed: SocialUnauthorized" })
        .code,
    ).toBe("SocialUnauthorized");
  });

  test("uses a typed fallback for unexpected native failures", async () => {
    const original = new Error("unknown native failure");
    const normalized = socialBridgeError(original);
    expect(normalized).toBeInstanceOf(SocialBridgeError);
    expect(normalized.code).toBe("SocialNativeFailure");
    expect(normalized.cause).toBe(original);
    expect(socialBridgeError(normalized)).toBe(normalized);
    await expect(
      socialCall(async () => {
        throw original;
      }),
    ).rejects.toMatchObject({ code: "SocialNativeFailure" });
  });
});
