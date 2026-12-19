import { expect, test } from "bun:test";
import {
  maxSharedItems,
  parseSharedPayloads,
  safeExternalContentUri,
  sharedPayloadFingerprint,
} from "../src/core/share-in/payloads";

test("raw text and content files parse without opening paths or resolving URLs", () => {
  const values = [
    { value: "hello שלום", shareType: "text", mimeType: "text/plain" },
    {
      value: "content://provider.example/document/7",
      shareType: "file",
      mimeType: "application/pdf",
    },
  ];
  expect(parseSharedPayloads(values, (index) => `item-${index}`)).toEqual([
    {
      id: "item-0",
      kind: "text",
      text: "hello שלום",
      mimeType: "text/plain",
    },
    {
      id: "item-1",
      kind: "file",
      name: "shared-2",
      mimeType: "application/pdf",
    },
  ]);
  expect(safeExternalContentUri("https://example.com/file.mp4")).toBe(false);
});

test("only external provider URIs and valid MIME types are eligible for staging", () => {
  expect(safeExternalContentUri("content://media.provider/images/7")).toBe(
    true,
  );
  expect(
    safeExternalContentUri("content://com.orielhaim.boop.provider/item/7"),
  ).toBe(false);
  expect(safeExternalContentUri("file:///data/user/0/other/private")).toBe(
    false,
  );
  expect(() =>
    parseSharedPayloads(
      [
        {
          value: "file:///private/file.pdf",
          shareType: "file",
          mimeType: "application/pdf",
        },
      ],
      (index) => String(index),
    ),
  ).toThrow("Only external content files can be imported");
  expect(() =>
    parseSharedPayloads(
      [
        {
          value: "content://files.provider/1",
          shareType: "file",
          mimeType: "bad",
        },
      ],
      (index) => String(index),
    ),
  ).toThrow("Only external content files can be imported");
});

test("text payloads are bounded and share batches match the outgoing attachment cap", () => {
  expect(maxSharedItems).toBe(64);
  expect(() =>
    parseSharedPayloads(
      Array.from({ length: maxSharedItems + 1 }, () => ({
        value: "x",
        shareType: "text",
        mimeType: "text/plain",
      })),
      (index) => String(index),
    ),
  ).toThrow("Choose at most 64 shared items");
  expect(() =>
    parseSharedPayloads(
      [
        {
          value: "x".repeat(20_001),
          shareType: "text",
          mimeType: "text/plain",
        },
      ],
      (index) => String(index),
    ),
  ).toThrow("Shared text is unsupported or too long");
  expect(
    sharedPayloadFingerprint([
      { value: "text", shareType: "text", mimeType: "text/plain" },
    ]),
  ).toBe(
    sharedPayloadFingerprint([
      { value: "text", shareType: "text", mimeType: "text/plain" },
    ]),
  );
});
