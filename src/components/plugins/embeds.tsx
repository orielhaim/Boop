import { Component, useMemo, type ReactNode } from "react";
import { FileOffers } from "@/components/downloads/file-offers";
import type { Content } from "@/core/marmot/message-content";
import { pluginMessageText } from "@/core/plugins/message-content";
import { useLocal } from "@/services/local-context";

class EmbedBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? null : this.props.children;
  }
}

export function PluginEmbeds({
  group,
  message,
  event,
  text,
  content,
  eligible,
}: {
  group: string;
  message: string;
  event: string;
  text: string;
  content?: Content | null;
  eligible: boolean;
}) {
  const { plugins, authorizeEmbed } = useLocal();
  const cards = useMemo(() => {
    const target = { group, message, sourceId: event };
    return plugins
      .match({ text: pluginMessageText(text, content), eligible: true })
      .map((match) => ({
        ...match,
        authorize: authorizeEmbed(target, match),
      }));
  }, [plugins, authorizeEmbed, group, message, event, text, content]);
  return cards.map(({ id, plugin, provider, embed, authorize }) => (
    <EmbedBoundary key={id}>
      <provider.render
        group={group}
        message={message}
        sourceId={event}
        embed={embed}
        eligible={eligible}
        authorize={authorize}
        renderFiles={(sources) =>
          sources.every(
            (source) =>
              source.kind !== "provider" || source.provider === plugin,
          ) ? (
            <FileOffers
              sources={sources}
              eligible={eligible}
              authorize={authorize}
            />
          ) : null
        }
      />
    </EmbedBoundary>
  ));
}
