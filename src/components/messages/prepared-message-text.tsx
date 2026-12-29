import {
  type IMessage,
  MessageText,
  useTheme,
} from "@kesha-antonov/react-native-chat";
import type { ComponentProps, ReactNode } from "react";
import { Linking, Text, View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import {
  type Content,
  type ContentNode,
  type DecodedReference,
  formatTimestamp,
  mentionLabel,
} from "@/core/marmot/message-content";
import { useSocialNavigation } from "@/components/social/navigation";
import { useLinkMenu } from "@/components/ui/link-menu";

export function PreparedMessageText<TMessage extends IMessage>({
  content,
  names,
  ...props
}: ComponentProps<typeof MessageText<TMessage>> & {
  content?: Content | null;
  names: ReadonlyMap<string, string>;
}) {
  const { position = "left", currentMessage, trailing } = props;
  const { colors, typography, spacing } = useTheme();
  const navigation = useSocialNavigation();
  const menu = useLinkMenu(currentMessage._id);
  function openReference(reference: DecodedReference) {
    if (reference.kind === "identity") navigation.onProfile(reference.key);
    else if (reference.kind === "event")
      navigation.onTarget({ kind: "event", id: reference.id });
    else
      navigation.onTarget({
        kind: "address",
        coordinate: reference.coordinate,
      });
  }
  if (!content?.blocks.length || content.truncated)
    return (
      <MessageText
        {...props}
        linkProps={(target) => menu.linkProps({ ...target, confirmation: {} })}
      />
    );

  const outgoing = position === "right";
  const color = outgoing ? colors.outgoingText : colors.incomingText;
  const linkColor = outgoing ? colors.outgoingLink : colors.incomingLink;

  function render(
    node: ContentNode,
    key: number,
    interactive = true,
  ): ReactNode {
    if (node.kind === "break") return <Text key={key}>─────</Text>;
    if (node.kind === "timestamp") return formatTimestamp(node);
    if (node.kind === "nostr") {
      const reference = node.target;
      if (!interactive || !reference) return mentionLabel(node.text, names);
      const open = () => openReference(reference);
      return (
        <Text
          key={key}
          accessibilityRole="link"
          style={[styles.link, { color: linkColor }]}
          {...menu.bind({
            url: "nostr:" + node.text.replace(/^nostr:/iu, ""),
            open,
          })}
        >
          {mentionLabel(node.text, names)}
        </Text>
      );
    }
    if (node.kind === "text") return node.text;
    if (node.kind === "code" || node.kind === "math")
      return (
        <Text key={key} style={styles.code}>
          {node.text}
        </Text>
      );

    if (!("children" in node)) return null;
    const children = node.children.map((child, index) =>
      render(child, index, interactive && node.kind !== "link"),
    );
    switch (node.kind) {
      case "link": {
        const verdict = node.linkVerdict;
        if (!interactive || verdict.kind === "inert")
          return <Text key={key}>{children}</Text>;
        const url = verdict.url;
        const reference = verdict.kind === "inApp" ? verdict.target : null;
        if (verdict.kind === "inApp" && !reference)
          return <Text key={key}>{children}</Text>;
        const open = reference
          ? () => openReference(reference)
          : () => {
              const kind = /^mailto:/iu.test(url)
                ? "email"
                : /^tel:/iu.test(url)
                  ? "phone"
                  : "url";
              if (props.onPress) props.onPress(currentMessage, url, kind);
              else void Linking.openURL(url).catch(() => undefined);
            };
        const target = {
          url,
          label: linkText(node.children),
          open,
          ...(verdict.kind === "external" &&
          verdict.confirmationReasons.length > 0
            ? { confirmation: { displayHost: verdict.displayHost } }
            : {}),
        };
        return (
          <Text
            key={key}
            accessibilityRole="link"
            style={[styles.link, { color: linkColor }]}
            {...menu.bind(target)}
          >
            {children}
          </Text>
        );
      }
      case "heading":
        return (
          <Text
            key={key}
            accessibilityRole="header"
            style={[
              styles.bold,
              {
                fontSize: Math.max(
                  typography.message.fontSize,
                  22 - node.level,
                ),
              },
            ]}
          >
            {children}
          </Text>
        );
      case "listItem":
        return (
          <Text key={key}>
            {node.text} {join(children, "\n")}
          </Text>
        );
      case "tableRow":
        return <Text key={key}>{join(children, "  |  ")}</Text>;
      case "list":
      case "table":
      case "details":
        return <Text key={key}>{join(children, "\n")}</Text>;
      case "quote":
        return (
          <Text key={key} style={styles.italic}>
            │ {join(children, "\n│ ")}
          </Text>
        );
      case "bold":
      case "italic":
      case "strike":
        return (
          <Text key={key} style={styles[node.kind]}>
            {children}
          </Text>
        );
      case "paragraph":
      case "tableCell":
        return <Text key={key}>{children}</Text>;
    }
  }

  return (
    <View
      style={[
        {
          marginTop: spacing.bubblePaddingV,
          marginBottom: spacing.bubblePaddingBottom,
          marginHorizontal: spacing.bubblePaddingH,
        },
        props.containerStyle?.[position],
      ]}
    >
      <Text
        style={[
          typography.message,
          { color },
          props.textStyle?.[position],
          props.customTextStyle,
        ]}
      >
        {join(
          content.blocks.map((node, index) => render(node, index)),
          "\n",
        )}
        {trailing}
      </Text>
    </View>
  );
}

function linkText(nodes: ContentNode[]): string {
  return nodes
    .map((node) => {
      if (node.kind === "text" || node.kind === "code" || node.kind === "math")
        return node.text;
      if (node.kind === "break") return "\n";
      if (node.kind === "timestamp") return node.text;
      if ("children" in node) return linkText(node.children);
      return "";
    })
    .join("");
}

function join(nodes: ReactNode[], separator: string): ReactNode[] {
  return nodes.flatMap((node, index) => (index ? [separator, node] : [node]));
}

const styles = StyleSheet.create({
  bold: { fontWeight: "bold" },
  italic: { fontStyle: "italic" },
  strike: { textDecorationLine: "line-through" },
  link: { textDecorationLine: "underline" },
  code: { fontFamily: "monospace" },
});
