import type { LinkReviewMode } from "@/core/privacy";
import { unavailable, type Assessments } from "@/core/plugins/assessments";
import type { LinkSubject } from "@/core/plugins/contracts";

// The originating surface owns navigation. An inert destination has no opener.
// "reviewed" means the user selected Open explicitly, never that a URL is safe.
export type LinkTarget = LinkSubject & {
  confirmation?: { displayHost?: { ascii: string; unicode: string } | null };
  open?(reviewed: boolean): void;
  allowed?(): boolean;
};

export async function activateLink(
  target: LinkTarget,
  gesture: "press" | "longPress",
  context: {
    mode: LinkReviewMode;
    signal: AbortSignal;
    allowed(): boolean;
    checks?: Pick<Assessments, "hasLinks" | "link">;
  },
) {
  const { signal, checks } = context;
  const { url, label, open } = target;
  const allowed = () =>
    !signal.aborted && context.allowed() && (target.allowed?.() ?? true);
  if (!allowed()) return;
  if (
    gesture === "press" &&
    open &&
    !target.confirmation &&
    context.mode === "long-press"
  ) {
    open(false);
    return;
  }

  const reports = checks?.hasLinks()
    ? await checks
        .link({ url, label: label === url ? undefined : label }, signal)
        .catch(() => [unavailable])
    : [];
  if (!allowed()) return;
  return {
    url,
    reports,
    allowed,
    open:
      open &&
      (() => {
        if (allowed()) open(true);
      }),
  };
}
