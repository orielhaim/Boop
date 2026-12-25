import {
  Children,
  Fragment,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import type {
  DropdownTriggerProps,
  DropdownContentProps,
  DropdownSubmenuProps,
  DropdownItemProps,
  MenuEntry,
} from "../glass-dropdown";

// Fast Refresh can keep a parent's memoized children while replacing the
// dropdown implementation. A stable role survives that change of identity.
const role = Symbol.for("boop.GlassDropdown.role");
function part<P>(name: string) {
  return Object.assign((_props: P) => null, {
    [role]: name,
    displayName: "GlassDropdown." + name,
    matches(node: ReactElement): node is ReactElement<P> {
      const type = node.type;
      return typeof type === "function" && role in type && type[role] === name;
    },
  });
}

export const Trigger = part<DropdownTriggerProps>("Trigger");
export const Content = part<DropdownContentProps>("Content");
export const Item = part<DropdownItemProps>("Item");
export const Submenu = part<DropdownSubmenuProps>("Submenu");
export const Separator = part<object>("Separator");

function elements(children: ReactNode): ReactElement[] {
  return Children.toArray(children).flatMap((child) => {
    if (!isValidElement(child)) return [];
    if (
      child.type === Fragment &&
      isValidElement<{ children: ReactNode }>(child)
    )
      return elements(child.props.children);
    return [child];
  });
}

function entries(children: ReactNode): MenuEntry[] {
  return elements(children).map((child, i) => {
    const key = String(child.key ?? i);
    if (Separator.matches(child)) return { key, separator: true };
    if (Submenu.matches(child)) {
      const { children, ...props } = child.props;
      const submenu = entries(children);
      return {
        ...props,
        key,
        submenu,
        disabled: props.disabled || submenu.length === 0,
      };
    }
    if (Item.matches(child)) {
      const { children: label, ...props } = child.props;
      return { ...props, key, label };
    }
    throw new Error(
      "GlassDropdown.Content accepts Item, Submenu and Separator children.",
    );
  });
}

export function dropdownParts(children: ReactNode) {
  const nodes = elements(children);
  const trigger = nodes.find(Trigger.matches);
  const content = nodes.find(Content.matches);
  if (nodes.length !== 2 || !trigger || !content) {
    throw new Error("GlassDropdown requires one Trigger and one Content.");
  }
  return {
    trigger: trigger.props,
    content: content.props,
    items: entries(content.props.children),
  };
}
