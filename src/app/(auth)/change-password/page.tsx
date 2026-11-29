"use client";

/**
 * First sign-in with a password the operator shared (D57): the user must choose their own
 * password before the app opens. Nothing else is reachable meanwhile (the server refuses every
 * other call too). Needs the internet, like the sign-in that led here.
 */
import { useLiveQuery } from "dexie-react-hooks";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import { KeyRound, Loader2 } from "lucide-react";
import { AuthHeader, Field, FormError, PasswordInput } from "@/components/auth/AuthBits";
import { lazyToast } from "@/components/system/IdleToaster";
import { Splash } from "@/components/system/Splash";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { MIN_PASSWORD_LENGTH, changePassword } from "@/client/auth/password";
import { hasPin } from "@/client/auth/pin";
import { LogoutBlockedError, getSession, logout } from "@/client/auth/session";
import { errorKey } from "@/client/errors";
import { useI18n } from "@/i18n/I18nProvider";
import { actions, useAppDispatch } from "@/store";

type Errors = Partial<Record<"next" | "again", string>>;

export default function ChangePasswordPage() {
  const { t } = useI18n();
  const router = useRouter();
  const dispatch = useAppDispatch();
  // undefined = still reading the device; null = nobody signed in on this device.
  const session = useLiveQuery(async () => (await getSession()) ?? null, []);
  const [form, setForm] = useState({ next: "", again: "" });
  const [errors, setErrors] = useState<Errors>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Only for a signed-in user who still has the shared password.
  useEffect(() => {
    if (session === undefined || busy) return;
    if (session === null) router.replace("/login");
    else if (!session.user.mustChangePassword) router.replace("/");
  }, [session, busy, router]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const v: Errors = {};
    if (form.next.length < MIN_PASSWORD_LENGTH) v.next = t("acct.passwordTooShort");
    if (form.again !== form.next) v.again = t("acct.passwordMismatch");
    setErrors(v);
    if (Object.keys(v).length > 0) return;
    setBusy(true);
    setError(null);
    try {
      await changePassword(form.next);
      lazyToast(t("acct.passwordChanged"), "success");
      router.replace((await hasPin()) ? "/" : "/unlock");
    } catch (err) {
      setError(t(errorKey(err)));
      setBusy(false);
    }
  };

  const signOut = async () => {
    try {
      await logout();
      dispatch(actions.session.signedOut());
      dispatch(actions.activeGodown.godownCleared());
      router.replace("/login");
    } catch (err) {
      setError(
        err instanceof LogoutBlockedError
          ? t("auth.logoutBlocked", { count: err.pending })
          : t(errorKey(err)),
      );
    }
  };

  if (!session?.user.mustChangePassword && !busy) return <Splash label={t("common.loading")} />;

  return (
    <>
      <AuthHeader />
      <Card className="shadow-lift rounded-3xl" data-testid="change-password">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-xl">
            <KeyRound className="text-forest size-6 shrink-0" aria-hidden />
            {t("acct.firstPasswordTitle")}
          </CardTitle>
          <p className="text-muted-foreground text-sm">{t("acct.firstPasswordHint")}</p>
          {session ? (
            <p className="text-sm font-medium">
              {session.user.name} · {session.user.phone}
            </p>
          ) : null}
        </CardHeader>
        <CardContent>
          <form className="flex flex-col gap-4" onSubmit={(e) => void submit(e)} noValidate>
            <Field
              id="cp-next"
              label={t("acct.newPassword")}
              hint={t("acct.passwordRule")}
              error={errors.next}
            >
              <PasswordInput
                id="cp-next"
                autoComplete="new-password"
                value={form.next}
                onChange={(e) => setForm((f) => ({ ...f, next: e.target.value }))}
              />
            </Field>
            <Field id="cp-again" label={t("acct.passwordAgain")} error={errors.again}>
              <PasswordInput
                id="cp-again"
                autoComplete="new-password"
                value={form.again}
                onChange={(e) => setForm((f) => ({ ...f, again: e.target.value }))}
              />
            </Field>
            <FormError message={error} />
            <Button
              type="submit"
              className="h-12 text-base"
              disabled={busy}
              data-testid="cp-submit"
            >
              {busy ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
              {busy ? t("acct.firstPasswordSaving") : t("acct.firstPasswordSave")}
            </Button>
          </form>
        </CardContent>
      </Card>
      <Button
        variant="ghost"
        className="h-12 text-base"
        onClick={() => void signOut()}
        data-testid="cp-logout"
      >
        {t("menu.logout")}
      </Button>
    </>
  );
}
