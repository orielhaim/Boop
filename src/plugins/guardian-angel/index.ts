import { z } from "zod";
import type {
  Assessment,
  FileSubject,
  LinkSubject,
  Plugin,
} from "@/core/plugins/contracts";
import { guardianEn } from "./strings";

const modes = ["high-confidence", "medium-confidence", "best-guess"] as const;
const reasonKeys = Object.keys(guardianEn).filter(
  (
    key,
  ): key is Extract<
    keyof typeof guardianEn,
    `link${string}` | `file${string}`
  > => key.startsWith("link") || key.startsWith("file"),
);
const reportSchema = z.strictObject({
  level: z.enum(["low", "caution", "high", "unknown"]),
  reasons: z.array(z.enum(reasonKeys)).max(reasonKeys.length),
  host: z
    .string()
    .min(1)
    .max(253)
    .regex(/^[a-z0-9._:\[\]-]+$/iu)
    .optional(),
  detectedType: z
    .string()
    .min(1)
    .max(160)
    .regex(/^[\x20-\x7e]+$/u)
    .optional(),
});

export const guardianAngel = {
  descriptor: {
    id: "guardian_angel",
    native: { module: "guardian_angel", abi: 1 },
    title: "guardianAngel",
    description: "guardianDescription",
    notice: "guardianNotice",
    settings: {
      links: {
        kind: "toggle",
        title: "guardianLinks",
        detail: "guardianLinksDetail",
        default: true,
      },
      files: {
        kind: "toggle",
        title: "guardianFiles",
        detail: "guardianFilesDetail",
        default: true,
      },
      mode: {
        kind: "choice",
        title: "guardianMode",
        detail: "guardianModeHelp",
        requires: "files",
        default: modes[0],
        options: [
          { value: modes[0], label: "guardianHigh" },
          { value: modes[1], label: "guardianMedium" },
          { value: modes[2], label: "guardianBest" },
        ],
      },
    },
  },
  register(runtime) {
    async function check(
      command:
        | ({ kind: "link" } & LinkSubject)
        | ({ kind: "file"; mode: string } & FileSubject),
      signal: AbortSignal,
    ): Promise<Assessment> {
      signal.throwIfAborted();
      const input = JSON.stringify(command);
      if (!runtime.delivery || input.length > 32_768)
        throw new Error("InvalidInput");
      const response = await runtime.delivery.execute(input);
      signal.throwIfAborted();
      if (response.length > 2048) throw new Error("InvalidResponse");
      const result = reportSchema.parse(JSON.parse(response));
      if (
        (result.level === "low") !== (result.reasons.length === 0) ||
        result.reasons.some((key) => !key.startsWith(command.kind)) ||
        (command.kind === "file" &&
          result.level === "low" &&
          (!command.path || !result.detectedType))
      ) {
        throw new Error("IncompleteAssessment");
      }
      return {
        ...result,
        note:
          command.kind === "file"
            ? "guardianFileNote"
            : result.level === "low"
              ? "guardianLinkNote"
              : undefined,
      };
    }
    return {
      links: {
        setting: "links",
        assess: ({ url, label }, signal) =>
          check({ kind: "link", url, label }, signal),
      },
      files: {
        setting: "files",
        assess: ({ name, type, path }, signal) =>
          check(
            {
              kind: "file",
              name,
              type,
              path,
              mode: String(runtime.state.getState().settings.mode),
            },
            signal,
          ),
      },
    };
  },
} satisfies Plugin;
