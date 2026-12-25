import { expect, test } from "bun:test";
import {
  Content,
  Trigger,
  Item,
  Submenu,
  Separator,
  dropdownParts,
} from "../src/components/glassyui/dropdown/parts";

test("memoized dropdown children keep their roles across a module refresh", () => {
  const KeptTrigger = Object.assign(() => null, Trigger);
  const KeptContent = Object.assign(() => null, Content);
  const KeptItem = Object.assign(() => null, Item);
  const parts = dropdownParts(
    <>
      <KeptTrigger accessibilityLabel="Link security">
        <span />
      </KeptTrigger>
      <KeptContent>
        <KeptItem onSelect={() => {}}>Long press only</KeptItem>
        <Separator />
        <Submenu label="More">
          <Item onSelect={() => {}}>Before opening</Item>
        </Submenu>
      </KeptContent>
    </>,
  );
  expect(parts.trigger.accessibilityLabel).toBe("Link security");
  expect(parts.items).toMatchObject([
    { label: "Long press only" },
    { separator: true },
    { label: "More", submenu: [{ label: "Before opening" }] },
  ]);
});

test("a missing, duplicate or invalid dropdown part is still rejected", () => {
  const trigger = (
    <Trigger>
      <span />
    </Trigger>
  );
  expect(() => dropdownParts(trigger)).toThrow("one Trigger");
  expect(() => dropdownParts([trigger, trigger])).toThrow("one Trigger");
  expect(() =>
    dropdownParts(
      <>
        {trigger}
        <Content>
          <span />
        </Content>
      </>,
    ),
  ).toThrow("accepts Item");
});
