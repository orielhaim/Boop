import { usePathname } from "expo-router";
import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { ScreenHeader } from "@/components/navigation/screen-header";
import { useSocialSession } from "@/components/social/use-window";
import { SocialTermsGate } from "@/components/social/terms";
import { useDialog } from "@/components/ui/dialog";
import { Screen } from "@/components/ui/kit";
import {
  ListGroup,
  ListRow,
  SettingsDescription,
} from "@/components/ui/list-group";
import {
  socialAction,
  type SocialSettingsMutation,
  type SocialSettingsSnapshot,
} from "@/core/social/mutations";
import type { SocialSessionHandle } from "@/core/social/native";
import { useLocal } from "@/services/local-context";

type Load =
  | {
      session: SocialSessionHandle;
      status: "ready";
      settings: SocialSettingsSnapshot;
    }
  | { session: SocialSessionHandle; status: "failed" };

type SocialSettings = {
  session: SocialSessionHandle | null;
  settings: SocialSettingsSnapshot | undefined;
  busy: boolean;
  failed: boolean;
  retry: () => void;
  update: (request: SocialSettingsMutation) => Promise<boolean>;
};

const SettingsContext = createContext<SocialSettings | null>(null);

export function SocialSettingsProvider({ children }: { children: ReactNode }) {
  const { social } = useLocal();
  const { session, status } = useSocialSession();
  const path = usePathname();
  const open =
    path === "/settings/social" || path.startsWith("/settings/social/");
  const [load, setLoad] = useState<Load>();
  const [attempt, setAttempt] = useState(0);
  const [busySession, setBusySession] = useState<SocialSessionHandle>();
  const reading = useRef<AbortController | null>(null);
  const mutation = useRef<AbortController | null>(null);
  const current = load?.session === session ? load : undefined;
  const active = open && status === "active" ? session : null;

  useEffect(() => {
    if (!active) return;
    const job = new AbortController();
    reading.current = job;
    void socialAction(active, { kind: "settings_snapshot" }, job.signal)
      .then((settings) => {
        if (!job.signal.aborted && social.getState().session === active)
          setLoad({ session: active, status: "ready", settings });
      })
      .catch(() => {
        if (!job.signal.aborted && social.getState().session === active)
          setLoad({ session: active, status: "failed" });
      })
      .finally(() => {
        if (reading.current === job) reading.current = null;
      });
    return () => {
      job.abort();
      if (reading.current === job) reading.current = null;
      mutation.current?.abort();
      mutation.current = null;
      setBusySession(undefined);
    };
  }, [active, attempt, social]);

  async function update(request: SocialSettingsMutation) {
    if (
      !active ||
      current?.status !== "ready" ||
      mutation.current ||
      social.getState().session !== active
    )
      return false;
    const job = new AbortController();
    reading.current?.abort();
    mutation.current = job;
    setBusySession(active);
    let saved = false;
    try {
      await socialAction(active, request, job.signal);
      saved = true;
    } catch {
      // A cancellation or failed bridge response can race the native commit.
    }
    try {
      if (!job.signal.aborted && social.getState().session === active) {
        const settings = await socialAction(
          active,
          { kind: "settings_snapshot" },
          job.signal,
        );
        if (!job.signal.aborted && social.getState().session === active)
          setLoad({ session: active, status: "ready", settings });
      }
    } catch {
      if (!job.signal.aborted && social.getState().session === active)
        setLoad({ session: active, status: "failed" });
    } finally {
      if (mutation.current === job) {
        mutation.current = null;
        setBusySession(undefined);
      }
    }
    return saved && !job.signal.aborted && social.getState().session === active;
  }

  return (
    <SettingsContext.Provider
      value={{
        session,
        settings: current?.status === "ready" ? current.settings : undefined,
        busy: Boolean(session && busySession === session),
        failed: current?.status === "failed" || status === "failed",
        retry: () => {
          void social.sync();
          setAttempt((value) => value + 1);
        },
        update,
      }}
    >
      {children}
    </SettingsContext.Provider>
  );
}

export function useSocialSettings() {
  const context = useContext(SettingsContext);
  if (!context) throw new Error("Social settings provider missing");
  const dialog = useDialog();
  const { t } = useTranslation("social");
  const { social } = useLocal();
  return {
    ...context,
    async update(request: SocialSettingsMutation) {
      const saved = await context.update(request);
      if (
        !saved &&
        context.session &&
        social.getState().session === context.session
      )
        void dialog.show({ title: t("settings.saveFailed"), tone: "error" });
      return saved;
    },
  };
}

export function useSocialRelaySearch() {
  const { socialRelaySearch } = useLocal();
  return useSyncExternalStore(
    socialRelaySearch.subscribe,
    socialRelaySearch.getState,
  );
}

export function SocialSettingsScreen({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  const { t } = useTranslation("social");
  const { settings, failed, retry } = useSocialSettings();
  return (
    <SocialTermsGate>
      <Screen keyboardAware navigationHeader={<ScreenHeader title={title} />}>
        {settings ? (
          children
        ) : (
          <>
            <SettingsDescription>
              {t(failed ? "settings.unavailable" : "settings.loading")}
            </SettingsDescription>
            {failed && (
              <ListGroup>
                <ListRow title={t("retry")} icon="refresh" onPress={retry} />
              </ListGroup>
            )}
          </>
        )}
      </Screen>
    </SocialTermsGate>
  );
}
