"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { AuthHeader, Field, FormError, PasswordInput, TextInput } from "@/components/auth/AuthBits";
import { useAfterSignIn } from "@/components/auth/useAfterSignIn";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { getLogoutReason, getSession, login, type LogoutReason } from "@/client/auth/session";
import { errorKey } from "@/client/errors";
import { DomainError } from "@/domain/errors";
import { useI18n } from "@/i18n/I18nProvider";
import type { TKey } from "@/i18n/translate";

export default function LoginPage() {
  const { t } = useI18n();
  const afterSignIn = useAfterSignIn();
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TKey | null>(null);
  // Why the server signed this device out (D60): shown until the next sign-in. The mobile number
  // of the kept session is filled in (same user = local data and unsent entries carry on).
  const [reason, setReason] = useState<LogoutReason | null>(null);
  useEffect(() => {
    let alive = true;
    void Promise.all([getLogoutReason(), getSession()]).then(([r, s]) => {
      if (!alive) return;
      setReason(r ?? null);
      if (r && s?.user.phone) setPhone((p) => p || s.user.phone);
    });
    return () => {
      alive = false;
    };
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const session = await login({
        phone,
        password,
        deviceLabel: navigator.userAgent.slice(0, 80),
      });
      await afterSignIn(session);
    } catch (err) {
      setError(
        err instanceof DomainError && err.detail === "pending-ops-of-other-user"
          ? "auth.otherUserPending"
          : errorKey(err),
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <AuthHeader />
      <Card className="shadow-lift rounded-3xl">
        <CardContent className="pt-6">
          <form className="flex flex-col gap-4" onSubmit={(e) => void submit(e)}>
            {reason ? (
              <p
                role="alert"
                className="rounded-xl bg-amber-50 p-3 text-sm text-amber-950 dark:bg-amber-950/60 dark:text-amber-100"
                data-testid="logout-reason"
                data-code={reason.code}
              >
                {t(`auth.logoutReason.${reason.code}` as TKey)}
              </p>
            ) : null}
            <p className="text-muted-foreground text-sm">{t("auth.loginSubtitle")}</p>
            <Field id="phone" label={t("acct.mobile")}>
              <TextInput
                id="phone"
                name="phone"
                inputMode="tel"
                autoComplete="username"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                required
              />
            </Field>
            <Field id="password" label={t("auth.password")}>
              <PasswordInput
                id="password"
                name="password"
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </Field>
            <FormError message={error ? t(error) : null} />
            <Button
              type="submit"
              className="h-12 text-base"
              disabled={busy}
              data-testid="login-submit"
            >
              {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
              {busy ? t("auth.loggingIn") : t("auth.login")}
            </Button>
            <Link
              href="/forgot"
              className="text-primary min-h-11 py-2 text-center text-base underline-offset-4 hover:underline"
              data-testid="go-forgot"
            >
              {t("acct.forgot")}
            </Link>
          </form>
        </CardContent>
      </Card>
      <p className="text-muted-foreground px-2 text-center text-sm">{t("acct.noAccountHint")}</p>
    </>
  );
}
