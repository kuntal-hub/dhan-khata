"use client";

import { useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { ShieldOff } from "lucide-react";
import { useBootstrapped, useSessionMeta } from "@/client/hooks";
import { useT } from "@/i18n/I18nProvider";
import { useAppSelector } from "@/store";
import { BootstrapScreen } from "./BootstrapScreen";
import { Splash } from "./Splash";

/**
 * App pages render only for an unlocked session whose first download (bootstrap) finished.
 * Not logged in → /login; session but locked → /unlock (PIN, works offline); a password the
 * operator shared and the user hasn't replaced yet → /change-password (D57).
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const t = useT();
  const router = useRouter();
  const status = useAppSelector((s) => s.session.status);
  const bootstrapped = useBootstrapped();
  const session = useSessionMeta();
  const mustChangePassword = session?.user.mustChangePassword === true;

  useEffect(() => {
    if (status === "anonymous") router.replace("/login");
    else if (status === "locked") router.replace("/unlock");
    else if (status === "active" && mustChangePassword) router.replace("/change-password");
  }, [status, mustChangePassword, router]);

  if (status === "revoked") {
    return (
      <main className="mx-auto flex w-full max-w-md flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
        <ShieldOff className="text-destructive size-10" aria-hidden />
        <h1 className="text-xl font-semibold">{t("auth.deviceRevokedTitle")}</h1>
        <p className="text-muted-foreground text-sm">{t("auth.deviceRevokedBody")}</p>
      </main>
    );
  }
  // `session` undefined = still reading the device (an active status always has one).
  if (status !== "active" || bootstrapped === undefined || !session || mustChangePassword)
    return <Splash label={t("common.loading")} />;
  if (!bootstrapped) return <BootstrapScreen />;
  return <>{children}</>;
}
