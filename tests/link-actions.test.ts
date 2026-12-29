import { describe, expect, test } from "bun:test";
import { activateLink } from "../src/core/messaging/link-actions";

describe("authoritative Markdown link verdicts", () => {
  test("confirmation verdict never opens on a tap, even in long-press mode", async () => {
    let opened = 0;
    const menu = await activateLink(
      {
        url: "https://xn--e1afmkfd.example/path",
        label: "https://example.test/path",
        confirmation: {
          displayHost: {
            ascii: "xn--e1afmkfd.example",
            unicode: "пример.example",
          },
        },
        open: () => opened++,
      },
      "press",
      {
        mode: "long-press",
        signal: new AbortController().signal,
        allowed: () => true,
      },
    );

    expect(opened).toBe(0);
    expect(menu?.url).toBe("https://xn--e1afmkfd.example/path");
    menu?.open?.();
    expect(opened).toBe(1);
  });
});
