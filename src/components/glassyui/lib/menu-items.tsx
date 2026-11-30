import {
  Children,
  Fragment,
  isValidElement,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";
import type { GlassMaterial } from "react-native-liquid-engine";
import type { AnchoredPlacementInput } from "./anchored-placement";

export type MenuAction = {
  id: string;
  title: string;
  subtitle?: string;
  icon?: ReactNode | ((props: { color: string }) => ReactNode);
  accessory?: ReactNode;
  checked?: boolean;
  role?: "menuitem" | "checkbox" | "radio";
  destructive?: boolean;
  disabled?: boolean;
  keepOpen?: boolean;
  submenu?: readonly GlassMenuEntry[];
  onSelect?: () => void;
};

export type GlassMenuEntry =
  | MenuAction
  | { heading: string }
  | { separator: true }
  | { content: ReactNode };
export type GlassMenuConfig = Partial<GlassMaterial> & {
  speed?: number;
  damping?: number;
  jelly?: number;
  highlightOpacity?: number;
  shine?: number;
};

export type MenuContentProps = {
  items?: readonly GlassMenuEntry[];
  width?: number;
  side?: AnchoredPlacementInput["side"] | "auto";
  alignment?: AnchoredPlacementInput["align"] | "auto";
  direction?: "ltr" | "rtl";
  offset?: number;
  overlapAnchor?: boolean;
  edgePadding?: number;
  cornerRadius?: number;
  config?: GlassMenuConfig;
  /** Re-provide route-local React contexts for custom content rendered in the overlay host. */
  scope?: (content: ReactNode) => ReactNode;
  children?: ReactNode;
};

type ItemProps = Omit<MenuAction, "id" | "title"> & {
  id?: string;
  title?: string;
  children?: ReactNode;
};
type TextProps = { children: string };
type IconProps = { children: MenuAction["icon"] };
type RadioItemProps = Omit<ItemProps, "checked" | "role"> & { value: string };
type GroupProps = { title?: string; children?: ReactNode };
type RadioGroupProps = GroupProps & {
  value: string;
  onValueChange: (value: string) => void;
};

export function MenuContent(_props: MenuContentProps) {
  return null;
}
export function MenuItem(_props: ItemProps) {
  return null;
}
export function MenuItemTitle(_props: TextProps) {
  return null;
}
export function MenuItemSubtitle(_props: TextProps) {
  return null;
}
export function MenuItemIcon(_props: IconProps) {
  return null;
}
export function MenuItemIndicator(_props: { children?: ReactNode }) {
  return null;
}
export function MenuLabel(_props: TextProps) {
  return null;
}
export function MenuSeparator() {
  return null;
}
export function MenuGroup(_props: GroupProps) {
  return null;
}
export function MenuRadioGroup(_props: RadioGroupProps) {
  return null;
}
export function MenuRadioItem(_props: RadioItemProps) {
  return null;
}
export function MenuCheckboxItem(
  _props: Omit<ItemProps, "role"> & {
    checked: boolean;
    onCheckedChange: (checked: boolean) => void;
  },
) {
  return null;
}

export function isMenuPart<P>(
  node: ReactNode,
  component: ComponentType<P>,
): node is ReactElement<P> {
  return isValidElement(node) && node.type === component;
}

export type MenuRow =
  | { kind: "item"; key: string; action: MenuAction }
  | { kind: "separator"; key: string }
  | { kind: "heading"; key: string; title: string }
  | { kind: "content"; key: string; content: ReactNode };

function actionFromItem(item: ItemProps, key: string): MenuAction | undefined {
  const parts = Children.toArray(item.children);
  const title = parts.find((part) => isMenuPart(part, MenuItemTitle));
  const subtitle = parts.find((part) => isMenuPart(part, MenuItemSubtitle));
  const icon = parts.find((part) => isMenuPart(part, MenuItemIcon));
  const indicator = parts.find((part) => isMenuPart(part, MenuItemIndicator));
  const label = item.title ?? title?.props.children;
  if (!label) return undefined;
  return {
    ...item,
    id: item.id ?? key,
    title: label,
    subtitle: item.subtitle ?? subtitle?.props.children,
    icon: item.icon ?? icon?.props.children,
    accessory: item.accessory ?? indicator?.props.children,
  };
}

export function menuRows(content: MenuContentProps): MenuRow[] {
  if (content.items)
    return content.items.map((item, index) => {
      const key = `row:${index}`;
      if ("heading" in item)
        return { kind: "heading", key, title: item.heading };
      if ("separator" in item) return { kind: "separator", key };
      if ("content" in item)
        return { kind: "content", key, content: item.content };
      return { kind: "item", key: `item:${item.id}`, action: item };
    });

  const rows: MenuRow[] = [];
  function collect(nodes: ReactNode, prefix: string, radio?: RadioGroupProps) {
    Children.forEach(nodes, (node, index) => {
      if (node == null) return;
      const key = `${prefix}${isValidElement(node) && node.key != null ? node.key : index}`;
      if (isMenuPart(node, MenuLabel)) {
        rows.push({ kind: "heading", key, title: node.props.children });
      } else if (isMenuPart(node, MenuSeparator)) {
        rows.push({ kind: "separator", key });
      } else if (
        isMenuPart(node, MenuGroup) ||
        isMenuPart(node, MenuRadioGroup)
      ) {
        if (node.props.title)
          rows.push({ kind: "heading", key, title: node.props.title });
        collect(
          node.props.children,
          `${key}.`,
          isMenuPart(node, MenuRadioGroup) ? node.props : radio,
        );
      } else if (
        isValidElement<{ children?: ReactNode }>(node) &&
        node.type === Fragment
      ) {
        collect(node.props.children, `${key}.`, radio);
      } else {
        let action: MenuAction | undefined;
        if (isMenuPart(node, MenuItem)) {
          action = actionFromItem(node.props, key);
        } else if (isMenuPart(node, MenuCheckboxItem)) {
          const { checked, onCheckedChange, onSelect, ...item } = node.props;
          action = actionFromItem(
            {
              ...item,
              checked,
              role: "checkbox",
              onSelect: () => {
                onCheckedChange(!checked);
                onSelect?.();
              },
            },
            key,
          );
        } else if (isMenuPart(node, MenuRadioItem) && radio) {
          const { value, onSelect, ...item } = node.props;
          action = actionFromItem(
            {
              ...item,
              checked: radio.value === value,
              role: "radio",
              onSelect: () => {
                radio.onValueChange(value);
                onSelect?.();
              },
            },
            key,
          );
        } else {
          rows.push({ kind: "content", key, content: node });
        }
        if (action) rows.push({ kind: "item", key, action });
      }
    });
  }
  collect(content.children, "");
  return rows;
}

export function resolveMenuPage(root: MenuRow[], path: readonly string[]) {
  let rows = root;
  const keys: string[] = [];
  for (const key of path) {
    const row = rows.find((item) => item.key === key);
    if (row?.kind !== "item" || row.action.disabled || !row.action.submenu)
      break;
    keys.push(key);
    rows = menuRows({ items: row.action.submenu });
  }
  return { keys, rows };
}
