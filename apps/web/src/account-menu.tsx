import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Link, useLocation } from "react-router-dom";
import { AccountAvatar } from "./account-avatar.js";
import {
  readCachedEgysProfile,
  saveEgysProfile,
  subscribeEgysProfile,
} from "./egys-cache.js";
import { isTauriShell } from "./tauri-detect.js";
import { translate, type Locale } from "./i18n.js";
import { Icon } from "./icons.js";
import { useMenuPresence } from "./use-menu-presence.js";

const EgysGoogleButton = lazy(() =>
  import("./egys-google-button.js").then(({ EgysGoogleButton: Button }) => ({
    default: Button,
  })),
);

export function AccountMenu({ locale }: { locale: Locale }) {
  const [profile, setProfile] = useState(readCachedEgysProfile);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const present = useMenuPresence(open, panel);
  const location = useLocation();
  const native = isTauriShell();
  useEffect(
    () => subscribeEgysProfile(() => setProfile(readCachedEgysProfile())),
    [],
  );
  useEffect(() => {
    setOpen(false);
  }, [location.key]);
  const refreshProfile = useCallback(async () => {
    const { getEgysProfile } = await import("./egys.js");
    const next = await getEgysProfile();
    if (!next) throw new Error("Profile unavailable");
    saveEgysProfile(next);
  }, []);
  useEffect(() => {
    if (!native) return;
    let active = true;
    let dispose: (() => void) | undefined;
    void import("./native-platform.js")
      .then(({ subscribeNativeEgysLogin }) => {
        if (!active) return;
        dispose = subscribeNativeEgysLogin(() => {
          void refreshProfile().catch(() =>
            setError(translate(locale, "more.profileReadFailed")),
          );
        });
      })
      .catch(() => undefined);
    return () => {
      active = false;
      dispose?.();
    };
  }, [native, refreshProfile, locale]);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const keyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", keyboard);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", keyboard);
    };
  }, [open]);
  const run = useCallback(
    async (action: () => Promise<void>) => {
      setBusy(true);
      setError("");
      try {
        await action();
      } catch {
        setError(translate(locale, "more.loginFailed"));
      } finally {
        setBusy(false);
      }
    },
    [locale],
  );
  const googleLogin = useCallback(
    (credential: string) =>
      run(async () => {
        const { signInEgysWithGoogle } = await import("./egys.js");
        await signInEgysWithGoogle(credential);
        await refreshProfile();
      }),
    [run, refreshProfile],
  );
  return (
    <div
      className="account-menu"
      ref={root}
      onBlur={(event) => {
        if (
          event.relatedTarget &&
          !event.currentTarget.contains(event.relatedTarget)
        )
          setOpen(false);
      }}
    >
      <button
        ref={trigger}
        className="account-button"
        type="button"
        aria-label={translate(locale, "shell.account")}
        aria-expanded={open}
        aria-controls={present ? "header-account-panel" : undefined}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="account-button-avatar" aria-hidden="true">
          <AccountAvatar />
        </span>
        <span className="account-button-label">
          {profile?.displayName?.trim().split(/\s+/)[0] ||
            translate(locale, "shell.account")}
        </span>
      </button>
      {present && (
        <div
          ref={panel}
          id="header-account-panel"
          className="account-popover"
          data-menu-open={open}
          inert={!open}
          role="region"
          aria-label={translate(locale, "more.accountEgys")}
        >
          <div className="account-popover-identity">
            <span className="account-menu-avatar">
              <AccountAvatar />
            </span>
            <div>
              <strong>
                {profile?.displayName ?? translate(locale, "more.accountEgys")}
              </strong>
              <span>
                {profile?.branchName ??
                  profile?.email ??
                  translate(locale, "more.guest")}
              </span>
            </div>
            {profile && <Icon name="checkCircle" size={18} />}
          </div>
          {profile?.branchName && profile.email && (
            <p className="account-popover-email">{profile.email}</p>
          )}
          {!profile && (
            <div className="account-menu-login" aria-busy={busy}>
              {native ? (
                <button
                  type="button"
                  className="quiet-button"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const { openNativeEgysLogin } =
                        await import("./native-platform.js");
                      await openNativeEgysLogin();
                    })
                  }
                >
                  {translate(locale, "more.googleLogin")}
                </button>
              ) : (
                <Suspense fallback={null}>
                  <EgysGoogleButton
                    locale={locale}
                    onCredential={googleLogin}
                  />
                </Suspense>
              )}
            </div>
          )}
          <div className="account-popover-actions">
            <Link to="/lainnya?section=account">
              <Icon name="settings" size={18} />
              <span>
                {profile
                  ? translate(locale, "more.accountEgys")
                  : translate(locale, "more.otherSignInMethods")}
              </span>
              <Icon name="chevronRight" size={16} />
            </Link>
            <button
              type="button"
              onClick={() =>
                void run(async () => {
                  const { createPlatformServices } =
                    await import("./platform.js");
                  await createPlatformServices().openExternal(
                    "https://e.gys.or.id",
                  );
                })
              }
            >
              <Icon name="externalLink" size={18} />
              <span>{translate(locale, "account.openPortal")}</span>
              <Icon name="chevronRight" size={16} />
            </button>
            {profile && (
              <button
                type="button"
                className="account-menu-signout"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const { signOutEgys } = await import("./egys.js");
                    await signOutEgys();
                  })
                }
              >
                <Icon name="logout" size={18} />
                <span>{translate(locale, "account.signOut")}</span>
              </button>
            )}
          </div>
          {error && (
            <p className="account-menu-error" role="alert">
              {error}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
