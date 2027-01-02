#[cfg(target_os = "android")]
mod android_context;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::OnceLock;
use tauri::webview::{NewWindowResponse, PageLoadEvent, WebviewWindowBuilder};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_dialog::{DialogExt, FileAccessMode, FilePath};
use tauri_plugin_fs::{FsExt, OpenOptions};
use tauri_plugin_keyring_store::KeyringExt;
use tauri_plugin_shell::ShellExt;

static TEMP_SEQUENCE: AtomicU64 = AtomicU64::new(0);
static SW_RETIRED: AtomicBool = AtomicBool::new(false);
static APP_DATA_DIR: OnceLock<PathBuf> = OnceLock::new();
struct DatabaseState(std::sync::Mutex<Option<Connection>>);
struct StorageLock(std::sync::RwLock<()>);
struct EgysLoginOpenLock(std::sync::Mutex<()>);

/// Defense-in-depth bounds on the native persistence boundary. The web layer
/// only writes verified, bounded assets, but a corrupt or future frontend
/// must not be able to grow app-data without limit through one command.
const BLOB_PAYLOAD_MAX_BYTES: usize = 128 * 1024 * 1024; // 128 MB (verified media)
const FILE_DIALOG_MAX_BYTES: usize = 64 * 1024 * 1024; // 64 MB (dialog import/export)
const KV_VALUE_MAX_BYTES: usize = 8 * 1024 * 1024; // 8 MB (preferences)
const DATABASE_VALUE_MAX_BYTES: usize = 8 * 1024 * 1024; // 8 MB (records)
const DATABASE_KEY_MAX_BYTES: usize = 512;

fn max_base64_len(max_decoded_bytes: usize) -> usize {
    max_decoded_bytes.div_ceil(3) * 4
}
const EGYS_LOGIN_WINDOW_LABEL: &str = "egys-login";
const EGYS_LOGIN_TOKEN_KEY: &str = "egys-live-v1-token";
const EGYS_LOGIN_BRIDGE_SCRIPT: &str = r#"
(() => {
  const installNavBar = () => {
    if (window.top !== window.self) return;
    if (document.getElementById('gys-native-login-bar')) return;
    const isEgys = window.location.hostname === 'e.gys.or.id';
    const closeLogin = () => {
      if (isEgys) {
        const internals = window.__TAURI_INTERNALS__;
        const invoke =
          internals?.invoke?.bind(internals) ??
          window.__TAURI__?.core?.invoke?.bind(window.__TAURI__.core);
        if (invoke) {
          invoke('egys_login_message', { message: { cmd: 'closelogin' } }).catch(() => {
            window.close();
          });
          return;
        }
      }
      window.location.replace('https://e.gys.or.id/login?gys_close=1');
    };
    window.__gysCloseEgysLogin = closeLogin;
    const mount = () => {
      if (!document.body || document.getElementById('gys-native-login-bar')) return;
      const bar = document.createElement('div');
      bar.id = 'gys-native-login-bar';
      bar.style.cssText = 'position:sticky;top:0;z-index:2147483647;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:10px 14px;background:rgba(255,255,255,0.94);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border-bottom:1px solid rgba(15,23,42,0.1);font:600 14px/1.2 system-ui,-apple-system,sans-serif;color:#0f172a;';
      const backBtn = document.createElement('button');
      backBtn.type = 'button';
      backBtn.textContent = isEgys ? '← Kembali ke Aplikasi' : '← Kembali ke e-GYS';
      backBtn.style.cssText = 'border:1px solid rgba(0,102,143,0.22);background:rgba(0,102,143,0.08);color:#00668f;padding:7px 12px;border-radius:999px;font:inherit;cursor:pointer;';
      backBtn.addEventListener('click', () => {
        if (!isEgys && window.history.length > 1) {
          window.history.back();
        } else if (!isEgys) {
          window.location.replace('https://e.gys.or.id/login');
        } else {
          closeLogin();
        }
      });
      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.textContent = 'Tutup';
      closeBtn.style.cssText = 'border:1px solid rgba(15,23,42,0.14);background:#fff;color:#334155;padding:7px 12px;border-radius:999px;font:inherit;cursor:pointer;';
      closeBtn.addEventListener('click', closeLogin);
      bar.append(backBtn, closeBtn);
      document.body.prepend(bar);
    };
    if (document.body) mount();
    else document.addEventListener('DOMContentLoaded', mount, { once: true });
  };
  installNavBar();

  if (window.top !== window.self || window.location.hostname !== 'e.gys.or.id') return;
  let retries = 0;
  const MAX_RETRIES = 200;
  const install = () => {
    if (new URLSearchParams(window.location.search).get('gys_close') === '1') {
      const internals = window.__TAURI_INTERNALS__;
      const invoke =
        internals?.invoke?.bind(internals) ??
        window.__TAURI__?.core?.invoke?.bind(window.__TAURI__.core);
      if (invoke) {
        invoke('egys_login_message', { message: { cmd: 'closelogin' } }).catch(() => undefined);
        return;
      }
      if (retries < MAX_RETRIES) {
        retries += 1;
        window.setTimeout(install, 25);
      }
      return;
    }
    const internals = window.__TAURI_INTERNALS__;
    const invoke =
      internals?.invoke?.bind(internals) ??
      window.__TAURI__?.core?.invoke?.bind(window.__TAURI__.core);
    if (!invoke) {
      if (retries < MAX_RETRIES) {
        retries += 1;
        window.setTimeout(install, 25);
      }
      return;
    }
    const setStatus = (message, tone = 'info') => {
      const render = () => {
        let node = document.querySelector('#gys-native-login-status');
        if (!node) {
          node = document.createElement('div');
          node.id = 'gys-native-login-status';
          node.setAttribute('role', 'status');
          node.style.cssText = 'margin:12px 0 0;padding:10px 12px;border-radius:8px;background:#f2f4f7;color:#344054;font:13px/1.45 system-ui,sans-serif;text-align:center;';
          const anchor = document.querySelector('.login-form .card-body') || document.body;
          anchor.appendChild(node);
        }
        node.textContent = message;
        node.style.color = tone === 'error' ? '#b42318' : '#344054';
        node.style.background = tone === 'error' ? '#fef3f2' : '#f2f4f7';
      };
      if (document.body) render();
      else document.addEventListener('DOMContentLoaded', render, { once: true });
    };
    const sendToNative = (data) => {
      const command = data?.cmd;
      if (command === 'googlelogin') setStatus('Memuat login Google...');
      if (command === 'whatsappopen') setStatus('Membuka WhatsApp...');
      if (command === 'applelogged' || command === 'googlelogged' || command === 'whatsapplogged')
        setStatus('Memverifikasi login e-GYS...');
      return invoke('egys_login_message', { message: data }).catch(() => {
        setStatus('Login belum dapat diteruskan ke aplikasi.', 'error');
        return null;
      });
    };
    window.__gysEgysSetStatus = setStatus;
    window.flutter_inappwebview = {
      callHandler(name, data) {
        if (name !== 'mobile') return Promise.resolve(null);
        return sendToNative(data);
      },
    };
    if (!window.__gysEgysAppleBridgeInstalled) {
      window.__gysEgysAppleBridgeInstalled = true;
      document.addEventListener('AppleIDSignInOnSuccess', (event) => {
        event.stopImmediatePropagation();
        setStatus('Memverifikasi akun Apple...');
        const authorization = event.detail?.authorization;
        if (!authorization?.code || !authorization?.id_token) return;
        fetch('/auth/apple/callback', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ismobile: 1,
            code: authorization.code,
            id_token: authorization.id_token,
          }),
        })
          .then((response) => {
            if (!response.ok) throw new Error('HTTP ' + response.status);
            return response.json();
          })
          .then((result) => {
            if (result?.token && !result?.error)
              sendToNative({ cmd: 'applelogged', token: result.token });
            else setStatus('Apple belum mengembalikan sesi login.', 'error');
          })
          .catch(() => setStatus('Login Apple belum dapat diverifikasi.', 'error'));
      }, true);
    }
    document.addEventListener('click', (event) => {
      const element = event.target instanceof Element ? event.target : null;
      const externalLink = element?.closest('a[href]');
      const href = externalLink?.getAttribute('href');
      if (href) {
        try {
          const url = new URL(href, window.location.href);
          if (url.protocol === 'https:' &&
              (url.hostname === 'api.whatsapp.com' ||
                url.hostname === 'wa.me' ||
                url.hostname === 'web.whatsapp.com')) {
            event.preventDefault();
            event.stopImmediatePropagation();
            void sendToNative({ cmd: 'whatsappopen', url: url.href });
            return;
          }
        } catch (_) {
          setStatus('Tautan WhatsApp tidak valid.', 'error');
          return;
        }
      }
      if (element?.closest('#button-whatsapp-login'))
        setStatus('Menyiapkan permintaan login WhatsApp...');
      if (element?.closest('#appleid-signin')) setStatus('Membuka login Apple...');
    }, true);
    const dispatchReady = () => {
      if (window.__gysEgysPlatformReadyDispatched) return;
      window.__gysEgysPlatformReadyDispatched = true;
      window.dispatchEvent(new Event('flutterInAppWebViewPlatformReady'));
      window.setTimeout(() => {
        const mobile = document.querySelector('#mobile-google-signin');
        const google = document.querySelector('.g_id_signin');
        if (mobile && google) {
          mobile.style.setProperty('display', 'none', 'important');
          google.style.setProperty('display', 'block', 'important');
        }
      }, 50);
    };
    if (document.readyState === 'loading')
      document.addEventListener('DOMContentLoaded', () => setTimeout(dispatchReady, 0), { once: true });
    else setTimeout(dispatchReady, 0);
  };
  install();
})();
"#;

fn enforce_cap(limit: usize, actual: usize, label: &str) -> Result<(), String> {
    if actual > limit {
        return Err(format!("native {label} value is too large"));
    }
    Ok(())
}

#[tauri::command]
fn platform_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "windows"
    } else if cfg!(target_os = "android") {
        "android"
    } else if cfg!(target_os = "ios") {
        "ios"
    } else {
        "native"
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(DatabaseState(std::sync::Mutex::new(None)))
        .manage(StorageLock(std::sync::RwLock::new(())))
        .manage(EgysLoginOpenLock(std::sync::Mutex::new(())))
        .on_page_load(|webview, payload| {
            let local_origin = matches!(
                payload.url().host_str(),
                Some("tauri.localhost") | Some("localhost")
            );
            if webview.label() == "main"
                && local_origin
                && matches!(payload.event(), PageLoadEvent::Finished)
                && !SW_RETIRED.load(Ordering::Acquire)
            {
                // Browser workers cannot reliably fetch the WebView2 custom protocol.
                // Retire old PWA registrations even if they served an empty document.
                if webview
                    .eval(
                        r#"(() => {
                    if (!['tauri.localhost', 'localhost'].includes(location.hostname) ||
                        !('serviceWorker' in navigator)) return;
                    navigator.serviceWorker.getRegistrations().then(async registrations => {
                        const owned = registrations.filter(registration =>
                            new URL(registration.scope).origin === location.origin &&
                            [registration.active, registration.waiting, registration.installing]
                                .some(worker => worker && new URL(worker.scriptURL).pathname === '/sw.js'));
                        await Promise.all(owned.map(registration => registration.unregister()));
                        if (owned.length) location.replace(new URL('/index.html', location.origin).href);
                    }).catch(error => console.warn('Native worker retirement failed', error));
                })()"#,
                    )
                    .is_ok()
                {
                    SW_RETIRED.store(true, Ordering::Release);
                }
            }
        })
        .plugin(tauri_plugin_websocket::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(
            tauri_plugin_keyring_store::Builder::new()
                .service("id.or.gys.app.credentials")
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_shell::init())
        .invoke_handler(tauri::generate_handler![
            platform_name,
            key_value_get,
            key_value_set,
            key_value_remove,
            database_get,
            database_set,
            database_remove,
            blob_get,
            blob_put_atomic,
            blob_remove,
            platform_clear_data,
            open_external,
            open_egys_login,
            egys_login_message,
            secret_get,
            secret_set,
            secret_remove,
            file_dialog_open,
            file_dialog_save,
            deep_link_current
        ])
        .run(tauri::generate_context!())
        .expect("error while running GYSApp native shell");
}

#[derive(Debug, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct FileDialogOptions {
    accept: Option<Vec<String>>,
    multiple: Option<bool>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct NativeFile {
    name: String,
    mime_type: String,
    bytes: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct NativeFileToSave {
    name: String,
    mime_type: String,
    bytes: String,
}

fn secret_account(key: &str) -> Result<String, String> {
    let trimmed = key.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || trimmed.contains("..")
        || !trimmed
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
    {
        return Err("native secret key is invalid".to_owned());
    }
    Ok(format!("gysapp.{trimmed}"))
}

#[tauri::command]
async fn secret_get(app: AppHandle, key: String) -> Result<Option<String>, String> {
    let account = secret_account(&key)?;
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "android")]
        android_context::ensure_ready()?;
        app.keyring()
            .store
            .get_password(&account)
            .map_err(|_| "native secure storage read failed".to_owned())
    })
    .await
    .map_err(|_| "native secure storage task failed".to_owned())?
}

#[tauri::command]
async fn secret_set(app: AppHandle, key: String, value: String) -> Result<(), String> {
    let account = secret_account(&key)?;
    if value.len() > 32_768 {
        return Err("native secret value is too large".to_owned());
    }
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "android")]
        android_context::ensure_ready()?;
        app.keyring()
            .store
            .set_password(&account, &value)
            .map_err(|_| "native secure storage write failed".to_owned())
    })
    .await
    .map_err(|_| "native secure storage task failed".to_owned())?
}

#[tauri::command]
async fn secret_remove(app: AppHandle, key: String) -> Result<(), String> {
    let account = secret_account(&key)?;
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "android")]
        android_context::ensure_ready()?;
        app.keyring()
            .store
            .delete(&account)
            .map_err(|_| "native secure storage remove failed".to_owned())
    })
    .await
    .map_err(|_| "native secure storage task failed".to_owned())?
}

fn egys_login_url(theme: Option<&str>) -> String {
    let theme = match theme.map(str::trim) {
        Some("dark") => "dark",
        Some("light") => "light",
        Some("amoled") => "amoled",
        Some("sepia") => "sepia",
        Some("system") => "system",
        _ => "light",
    };
    format!("https://e.gys.or.id/login?theme={theme}")
}

fn has_no_userinfo(url: &url::Url) -> bool {
    url.username().is_empty() && url.password().is_none()
}

fn is_allowed_egys_navigation(url: &url::Url) -> bool {
    if url.scheme() != "https" || !matches!(url.port(), None | Some(443)) || !has_no_userinfo(url) {
        return false;
    }
    matches!(
        url.host_str(),
        Some("e.gys.or.id")
            | Some("accounts.google.com")
            | Some("accounts.youtube.com")
            | Some("myaccount.google.com")
            | Some("gds.google.com")
            | Some("consent.google.com")
            | Some("oauth2.googleapis.com")
            | Some("appleid.apple.com")
            | Some("appleid.cdn-apple.com")
    )
}

fn is_egys_close_url(url: &url::Url) -> bool {
    url.scheme() == "https"
        && matches!(url.port(), None | Some(443))
        && has_no_userinfo(url)
        && url.host_str() == Some("e.gys.or.id")
        && url
            .query_pairs()
            .any(|(key, value)| key == "gys_close" && value == "1")
}

/// Where a popup raised by the e-GYS login page belongs.
///
/// Google's sign-in button opens `accounts.google.com` in a popup on some
/// Android WebViews. Letting Tauri create a second webview there can hand the
/// flow to the system browser, which is exactly what the in-app overlay is
/// meant to avoid, so an allowed host is loaded in the window that already
/// exists.
#[derive(Debug, PartialEq, Eq)]
enum EgysPopup {
    SameWindow,
    External,
    Deny,
}

fn egys_popup_action(url: &url::Url) -> EgysPopup {
    if is_allowed_egys_external_link(url) {
        EgysPopup::External
    } else if is_allowed_egys_navigation(url) {
        EgysPopup::SameWindow
    } else {
        EgysPopup::Deny
    }
}

fn is_allowed_egys_external_link(url: &url::Url) -> bool {
    url.scheme() == "https"
        && matches!(url.port(), None | Some(443))
        && has_no_userinfo(url)
        && matches!(
            url.host_str(),
            Some("api.whatsapp.com") | Some("wa.me") | Some("web.whatsapp.com")
        )
}

fn validate_external_url(raw: &str) -> Result<url::Url, String> {
    if raw.len() > 4096 {
        return Err("external URL is too long".to_owned());
    }
    let parsed = url::Url::parse(raw).map_err(|_| "external URL is invalid".to_owned())?;
    if !matches!(parsed.scheme(), "http" | "https") || !has_no_userinfo(&parsed) {
        return Err("external URL is not allowed".to_owned());
    }
    Ok(parsed)
}

fn handoff_whatsapp_url(app_handle: AppHandle, target: String) {
    tauri::async_runtime::spawn_blocking(move || {
        #[allow(deprecated)]
        let result = app_handle.shell().open(&target, None);
        if let Some(login) = app_handle.get_webview_window(EGYS_LOGIN_WINDOW_LABEL) {
            let status = if result.is_ok() {
                "WhatsApp sudah dibuka. Kembali ke jendela ini setelah kode diterima."
            } else {
                "WhatsApp belum dapat dibuka. Coba lagi atau buka tautan secara manual."
            };
            if let Ok(status_json) = serde_json::to_string(status) {
                let _ = login.eval(format!("window.__gysEgysSetStatus?.({status_json})"));
            }
        }
    });
}

fn validate_egys_login_message(message: &serde_json::Value) -> Result<String, String> {
    let command = message
        .get("cmd")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    if !matches!(command, "googlelogged" | "applelogged" | "whatsapplogged") {
        return Err("native e-GYS login message is not a session result".to_owned());
    }
    let token = message
        .get("token")
        .and_then(serde_json::Value::as_str)
        .map(str::trim)
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 32_768
                && !value
                    .chars()
                    .any(|ch| ch.is_control() || ch.is_whitespace())
        })
        .ok_or_else(|| "native e-GYS login token is invalid".to_owned())?;
    Ok(token.to_owned())
}

#[tauri::command]
async fn open_egys_login(app: AppHandle, theme: Option<String>) -> Result<(), String> {
    let open_lock = app.state::<EgysLoginOpenLock>();
    let _guard = open_lock
        .0
        .lock()
        .map_err(|_| "e-GYS login window lock poisoned".to_owned())?;
    if let Some(window) = app.get_webview_window(EGYS_LOGIN_WINDOW_LABEL) {
        let _ = window.unminimize();
        let _ = window.show();
        window
            .set_focus()
            .map_err(|_| "e-GYS login window could not be focused".to_owned())?;
        return Ok(());
    }

    let app_for_nav = app.clone();
    let app_for_links = app.clone();
    let login_url = egys_login_url(theme.as_deref());
    let url = login_url
        .parse()
        .map_err(|_| "e-GYS login URL is invalid".to_owned())?;
    WebviewWindowBuilder::new(&app, EGYS_LOGIN_WINDOW_LABEL, WebviewUrl::External(url))
        .title("Login e-GYS")
        .inner_size(480.0, 760.0)
        .min_inner_size(360.0, 560.0)
        .initialization_script(EGYS_LOGIN_BRIDGE_SCRIPT)
        .on_navigation(move |url| {
            if is_egys_close_url(url) {
                let app_handle = app_for_nav.clone();
                tauri::async_runtime::spawn(async move {
                    if let Some(login) = app_handle.get_webview_window(EGYS_LOGIN_WINDOW_LABEL) {
                        let _ = login.close();
                    }
                });
                return false;
            }
            if is_allowed_egys_external_link(url) {
                handoff_whatsapp_url(app_for_nav.clone(), url.as_str().to_owned());
                return false;
            }
            is_allowed_egys_navigation(url)
        })
        .on_new_window(move |url, _| match egys_popup_action(&url) {
            EgysPopup::SameWindow => {
                // Keep the Google step inside the overlay the user opened.
                if let Some(login) = app_for_links.get_webview_window(EGYS_LOGIN_WINDOW_LABEL) {
                    let _ = login.navigate(url.clone());
                }
                NewWindowResponse::Deny
            }
            EgysPopup::Deny => NewWindowResponse::Deny,
            EgysPopup::External => {
                handoff_whatsapp_url(app_for_links.clone(), url.as_str().to_owned());
                NewWindowResponse::Deny
            }
        })
        .build()
        .map(|_| ())
        .map_err(|_| "e-GYS login window could not be opened".to_owned())
}

#[tauri::command]
async fn egys_login_message(
    app: AppHandle,
    window: tauri::WebviewWindow,
    message: serde_json::Value,
) -> Result<(), String> {
    if window.label() != EGYS_LOGIN_WINDOW_LABEL {
        return Err("e-GYS login message came from an unexpected window".to_owned());
    }
    let current_url = window
        .url()
        .map_err(|_| "e-GYS login origin could not be verified".to_owned())?;
    let valid_port = current_url.port().is_none() || current_url.port() == Some(443);
    if current_url.scheme() != "https"
        || !valid_port
        || current_url.host_str() != Some("e.gys.or.id")
    {
        return Err("e-GYS login message came from an untrusted origin".to_owned());
    }

    let command = message
        .get("cmd")
        .and_then(serde_json::Value::as_str)
        .unwrap_or_default();
    if command == "closelogin" {
        let _ = window.close();
        return Ok(());
    }
    if command == "googlelogin" {
        window
            .eval(
                "document.querySelector('#mobile-google-signin')?.style.setProperty('display','none','important'); document.querySelector('.g_id_signin')?.style.setProperty('display','block','important');",
            )
            .map_err(|_| "Google login control could not be shown".to_owned())?;
        return Ok(());
    }

    if command == "whatsappopen" {
        let raw_url = message
            .get("url")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|value| !value.is_empty() && value.len() <= 4096)
            .ok_or_else(|| "WhatsApp login URL is invalid".to_owned())?;
        let url =
            url::Url::parse(raw_url).map_err(|_| "WhatsApp login URL is invalid".to_owned())?;
        if !is_allowed_egys_external_link(&url) {
            return Err("WhatsApp login URL is not allowed".to_owned());
        }
        let app_for_shell = app.clone();
        let target = url.as_str().to_owned();
        tauri::async_runtime::spawn_blocking(move || {
            #[allow(deprecated)]
            app_for_shell
                .shell()
                .open(&target, None)
                .map_err(|_| "WhatsApp could not be opened".to_owned())
        })
        .await
        .map_err(|_| "WhatsApp handoff task failed".to_owned())??;
        window
            .eval("window.__gysEgysSetStatus?.('WhatsApp sudah dibuka. Kembali ke jendela ini setelah kode diterima.')")
            .map_err(|_| "WhatsApp login status could not be shown".to_owned())?;
        return Ok(());
    }

    let token = validate_egys_login_message(&message)?;
    secret_set(app.clone(), EGYS_LOGIN_TOKEN_KEY.to_owned(), token).await?;
    app.emit_to(
        "main",
        "egys-login-message",
        serde_json::json!({ "cmd": command, "authenticated": true }),
    )
    .map_err(|_| "e-GYS login result could not be delivered".to_owned())?;
    window
        .close()
        .map_err(|_| "e-GYS login window could not be closed".to_owned())
}

fn file_name(path: &FilePath) -> String {
    path.as_path()
        .and_then(Path::file_name)
        .and_then(|value| value.to_str())
        .map(str::to_owned)
        .unwrap_or_else(|| "gysapp-file".to_owned())
}

fn normalize_dialog_extensions(accept: &[String]) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut extensions = Vec::new();
    let mut push_ext = |ext: &str| {
        let lower = ext.trim().trim_start_matches('.').to_ascii_lowercase();
        if !lower.is_empty()
            && lower.len() <= 32
            && lower != "*"
            && lower != "octet-stream"
            && lower
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            && seen.insert(lower.clone())
        {
            extensions.push(lower);
        }
    };
    for raw in accept {
        let trimmed = raw.trim().to_ascii_lowercase();
        match trimmed.as_str() {
            "application/json" => push_ext("json"),
            "text/plain" => push_ext("txt"),
            "application/pdf" => push_ext("pdf"),
            "audio/midi" | "audio/x-midi" => {
                push_ext("mid");
                push_ext("midi");
            }
            "image/png" => push_ext("png"),
            "image/jpeg" => {
                push_ext("jpg");
                push_ext("jpeg");
            }
            "image/webp" => push_ext("webp"),
            _ => {
                let candidate = trimmed
                    .trim_start_matches('.')
                    .split('/')
                    .next_back()
                    .unwrap_or_default()
                    .trim_start_matches('*')
                    .trim_start_matches('.');
                push_ext(candidate);
            }
        }
    }
    extensions
}

fn build_file_dialog(
    app: &AppHandle,
    options: &FileDialogOptions,
) -> tauri_plugin_dialog::FileDialogBuilder<tauri::Wry> {
    let mut builder = app
        .dialog()
        .file()
        .set_title("Pilih berkas GYSApp")
        .set_file_access_mode(FileAccessMode::Copy);
    if let Some(filters) = &options.accept {
        let extensions = normalize_dialog_extensions(filters);
        if !extensions.is_empty() {
            let ext_refs: Vec<&str> = extensions.iter().map(String::as_str).collect();
            builder = builder.add_filter("Berkas yang didukung", &ext_refs);
        }
    }
    builder
}

#[tauri::command]
async fn file_dialog_open(
    app: AppHandle,
    options: Option<FileDialogOptions>,
) -> Result<Option<Vec<NativeFile>>, String> {
    let options = options.unwrap_or_default();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let mut sender = Some(sender);
    let builder = build_file_dialog(&app, &options);
    if options.multiple.unwrap_or(false) {
        builder.pick_files(move |paths| {
            if let Some(sender) = sender.take() {
                let _ = sender.send(paths);
            }
        });
    } else {
        builder.pick_file(move |path| {
            if let Some(sender) = sender.take() {
                let _ = sender.send(path.map(|value| vec![value]));
            }
        });
    }
    let Some(paths) = receiver
        .await
        .map_err(|_| "native file dialog was interrupted".to_owned())?
    else {
        return Ok(None);
    };
    let app_for_read = app.clone();
    let files = tauri::async_runtime::spawn_blocking(move || {
        let mut files = Vec::with_capacity(paths.len());
        let mut total_bytes: usize = 0;
        for path in paths {
            let remaining = FILE_DIALOG_MAX_BYTES.saturating_sub(total_bytes);
            if remaining == 0 {
                return Err("native file payload is too large".to_owned());
            }
            let name = file_name(&path);
            let mut capacity = 0usize;
            if let Some(local_path) = path.as_path() {
                let meta = fs::metadata(local_path)
                    .map_err(|_| "native file metadata could not be read".to_owned())?;
                if meta.len() > remaining as u64 {
                    return Err("native file payload is too large".to_owned());
                }
                capacity = meta.len() as usize;
            }
            let mut open_options = OpenOptions::default();
            open_options.read(true);
            let file = app_for_read
                .fs()
                .open(path, open_options)
                .map_err(|_| "native file could not be read".to_owned())?;
            let mut bytes = Vec::with_capacity(capacity);
            file.take((remaining as u64) + 1)
                .read_to_end(&mut bytes)
                .map_err(|_| "native file could not be read".to_owned())?;
            enforce_cap(remaining, bytes.len(), "file")?;
            total_bytes += bytes.len();
            files.push(NativeFile {
                name,
                mime_type: "application/octet-stream".to_owned(),
                bytes: BASE64.encode(bytes),
            });
        }
        Ok::<Vec<NativeFile>, String>(files)
    })
    .await
    .map_err(|_| "native file task failed".to_owned())??;
    Ok(Some(files))
}

#[tauri::command]
async fn file_dialog_save(app: AppHandle, file: NativeFileToSave) -> Result<bool, String> {
    let name = file.name.trim();
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.len() > 255
        || name.chars().any(|value| {
            value.is_control()
                || matches!(value, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
        })
    {
        return Err("native file name is invalid".to_owned());
    }
    enforce_cap(
        max_base64_len(FILE_DIALOG_MAX_BYTES),
        file.bytes.len(),
        "file",
    )?;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_file_name(name)
        .save_file(move |path| {
            let _ = sender.send(path);
        });
    let Some(path) = receiver
        .await
        .map_err(|_| "native save dialog was interrupted".to_owned())?
    else {
        return Ok(false);
    };
    let encoded_bytes = file.bytes;
    let app_for_write = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = BASE64
            .decode(encoded_bytes)
            .map_err(|_| "native file payload is invalid".to_owned())?;
        enforce_cap(FILE_DIALOG_MAX_BYTES, bytes.len(), "file")?;
        let mut open_options = OpenOptions::default();
        open_options.write(true).create(true).truncate(true);
        let mut output = app_for_write
            .fs()
            .open(path, open_options)
            .map_err(|_| "native output file could not be opened".to_owned())?;
        output
            .write_all(&bytes)
            .map_err(|_| "native output file could not be written".to_owned())
    })
    .await
    .map_err(|_| "native file write task failed".to_owned())??;
    let _ = file.mime_type;
    Ok(true)
}

#[tauri::command]
async fn deep_link_current(app: AppHandle) -> Result<Option<Vec<String>>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        app.deep_link()
            .get_current()
            .map_err(|_| "native deep-link state is unavailable".to_owned())
            .map(|urls| urls.map(|values| values.into_iter().map(|url| url.to_string()).collect()))
    })
    .await
    .map_err(|_| "native deep-link task failed".to_owned())?
}

fn app_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(cached) = APP_DATA_DIR.get() {
        return Ok(cached.clone());
    }
    let resolved = app
        .path()
        .app_data_dir()
        .map_err(|_| "native app-data directory is unavailable".to_owned())?;
    let _ = APP_DATA_DIR.set(resolved.clone());
    Ok(resolved)
}

fn fnv1a_64(bytes: &[u8], seed: u64) -> u64 {
    let mut hash = seed;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

const HEX_DIGITS: &[u8; 16] = b"0123456789abcdef";

fn safe_key(key: &str) -> String {
    if key.is_empty() {
        return "empty".to_owned();
    }
    if key.len() > 80 {
        let a = fnv1a_64(key.as_bytes(), 0xcbf29ce484222325);
        let b = fnv1a_64(key.as_bytes(), 0x84222325cbf29ce4);
        return format!("h_{a:016x}{b:016x}");
    }
    let mut encoded = String::with_capacity(key.len() * 2);
    for &byte in key.as_bytes() {
        encoded.push(HEX_DIGITS[(byte >> 4) as usize] as char);
        encoded.push(HEX_DIGITS[(byte & 0x0f) as usize] as char);
    }
    encoded
}

fn ensure_directory(path: &Path) -> Result<(), String> {
    fs::create_dir_all(path).map_err(|_| "native storage directory cannot be created".to_owned())
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| "native storage path has no parent".to_owned())?;
    let temporary = path.with_extension(format!(
        "tmp-{}-{}",
        std::process::id(),
        TEMP_SEQUENCE.fetch_add(1, Ordering::Relaxed)
    ));
    let write_result = (|| -> Result<(), std::io::Error> {
        let mut file = match fs::File::create(&temporary) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir_all(parent)?;
                fs::File::create(&temporary)?
            }
            Err(error) => return Err(error),
        };
        file.write_all(bytes)?;
        file.sync_data()?;
        Ok(())
    })();
    if write_result.is_err() {
        let _ = fs::remove_file(&temporary);
        return Err("native storage write failed".to_owned());
    }
    for attempt in 0..3 {
        match fs::rename(&temporary, path) {
            Ok(()) => return Ok(()),
            Err(error)
                if attempt < 2
                    && (error.kind() == std::io::ErrorKind::PermissionDenied
                        || matches!(error.raw_os_error(), Some(5) | Some(32))) =>
            {
                std::thread::sleep(std::time::Duration::from_millis(15));
            }
            Err(_) => break,
        }
    }
    let _ = fs::remove_file(&temporary);
    Err("native storage commit failed".to_owned())
}

fn read_file_bounded(
    path: &Path,
    max_bytes: usize,
    label: &str,
) -> Result<Option<Vec<u8>>, String> {
    let file = match fs::File::open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(format!("native {label} read failed")),
    };
    let capacity = match file.metadata() {
        Ok(meta) => {
            if meta.len() > max_bytes as u64 {
                return Err(format!("native {label} value is too large"));
            }
            meta.len() as usize
        }
        Err(_) => 0,
    };
    let mut bytes = Vec::with_capacity(capacity);
    file.take((max_bytes as u64) + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| format!("native {label} read failed"))?;
    enforce_cap(max_bytes, bytes.len(), label)?;
    Ok(Some(bytes))
}

fn value_path(app: &AppHandle, key: &str) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?
        .join("key-value")
        .join(format!("{}.json", safe_key(key))))
}

fn blob_path(app: &AppHandle, key: &str) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?
        .join("blobs")
        .join(format!("{}.bin", safe_key(key))))
}

fn database_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app_data_dir(app)?.join("gysapp.sqlite3"))
}

fn open_database(app: &AppHandle) -> Result<Connection, String> {
    let path = database_path(app)?;
    if let Some(parent) = path.parent() {
        ensure_directory(parent)?;
    }
    let connection =
        Connection::open(path).map_err(|_| "native database cannot be opened".to_owned())?;
    connection
        .execute_batch(
            "PRAGMA busy_timeout = 5000;
             PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA temp_store = MEMORY;
             PRAGMA cache_size = -4000;
             PRAGMA auto_vacuum = INCREMENTAL;
             CREATE TABLE IF NOT EXISTS platform_kv (
               key TEXT PRIMARY KEY NOT NULL,
               value TEXT NOT NULL
             );
             PRAGMA incremental_vacuum(64);
             PRAGMA optimize(0x10002);",
        )
        .map_err(|_| "native database schema cannot be initialized".to_owned())?;
    Ok(connection)
}

fn with_database<T>(
    app: &AppHandle,
    operation: impl FnOnce(&mut Connection) -> Result<T, String>,
) -> Result<T, String> {
    let state = app.state::<DatabaseState>();
    let mut guard = state
        .0
        .lock()
        .map_err(|_| "native database lock poisoned".to_owned())?;
    if guard.is_none() {
        *guard = Some(open_database(app)?);
    }
    let connection = guard
        .as_mut()
        .ok_or_else(|| "native database is unavailable".to_owned())?;
    operation(connection)
}

#[tauri::command]
async fn database_get(app: AppHandle, key: String) -> Result<Option<String>, String> {
    enforce_cap(DATABASE_KEY_MAX_BYTES, key.len(), "database key")?;
    tauri::async_runtime::spawn_blocking(move || {
        with_database(&app, |connection| {
            let mut stmt = connection
                .prepare_cached("SELECT value FROM platform_kv WHERE key = ?1")
                .map_err(|_| "native database read failed".to_owned())?;
            stmt.query_row(params![key], |row| row.get(0))
                .optional()
                .map_err(|_| "native database read failed".to_owned())
        })
    })
    .await
    .map_err(|_| "native database task failed".to_owned())?
}

#[tauri::command]
async fn database_set(app: AppHandle, key: String, value: String) -> Result<(), String> {
    enforce_cap(DATABASE_KEY_MAX_BYTES, key.len(), "database key")?;
    enforce_cap(DATABASE_VALUE_MAX_BYTES, value.len(), "database")?;
    tauri::async_runtime::spawn_blocking(move || {
        with_database(&app, |connection| {
            let mut stmt = connection
                .prepare_cached(
                    "INSERT INTO platform_kv (key, value) VALUES (?1, ?2)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                )
                .map_err(|_| "native database write failed".to_owned())?;
            stmt.execute(params![key, value])
                .map(|_| ())
                .map_err(|_| "native database write failed".to_owned())
        })
    })
    .await
    .map_err(|_| "native database task failed".to_owned())?
}

#[tauri::command]
async fn database_remove(app: AppHandle, key: String) -> Result<(), String> {
    enforce_cap(DATABASE_KEY_MAX_BYTES, key.len(), "database key")?;
    tauri::async_runtime::spawn_blocking(move || {
        with_database(&app, |connection| {
            let mut stmt = connection
                .prepare_cached("DELETE FROM platform_kv WHERE key = ?1")
                .map_err(|_| "native database remove failed".to_owned())?;
            stmt.execute(params![key])
                .map(|_| ())
                .map_err(|_| "native database remove failed".to_owned())
        })
    })
    .await
    .map_err(|_| "native database task failed".to_owned())?
}

#[tauri::command]
async fn key_value_get(app: AppHandle, key: String) -> Result<Option<String>, String> {
    enforce_cap(DATABASE_KEY_MAX_BYTES, key.len(), "key-value key")?;
    tauri::async_runtime::spawn_blocking(move || {
        let storage_lock = app.state::<StorageLock>();
        let _guard = storage_lock
            .0
            .read()
            .map_err(|_| "native storage lock poisoned".to_owned())?;
        let path = value_path(&app, &key)?;
        match read_file_bounded(&path, KV_VALUE_MAX_BYTES, "key-value")? {
            Some(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| "native key-value read failed".to_owned()),
            None => Ok(None),
        }
    })
    .await
    .map_err(|_| "native key-value task failed".to_owned())?
}

#[tauri::command]
async fn key_value_set(app: AppHandle, key: String, value: String) -> Result<(), String> {
    enforce_cap(DATABASE_KEY_MAX_BYTES, key.len(), "key-value key")?;
    enforce_cap(KV_VALUE_MAX_BYTES, value.len(), "key-value")?;
    tauri::async_runtime::spawn_blocking(move || {
        let storage_lock = app.state::<StorageLock>();
        let _guard = storage_lock
            .0
            .read()
            .map_err(|_| "native storage lock poisoned".to_owned())?;
        let path = value_path(&app, &key)?;
        atomic_write(&path, value.as_bytes())
    })
    .await
    .map_err(|_| "native key-value task failed".to_owned())?
}

#[tauri::command]
async fn key_value_remove(app: AppHandle, key: String) -> Result<(), String> {
    enforce_cap(DATABASE_KEY_MAX_BYTES, key.len(), "key-value key")?;
    tauri::async_runtime::spawn_blocking(move || {
        let storage_lock = app.state::<StorageLock>();
        let _guard = storage_lock
            .0
            .read()
            .map_err(|_| "native storage lock poisoned".to_owned())?;
        let path = value_path(&app, &key)?;
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("native key-value remove failed".to_owned()),
        }
    })
    .await
    .map_err(|_| "native key-value task failed".to_owned())?
}

#[tauri::command]
async fn blob_get(app: AppHandle, key: String) -> Result<Option<String>, String> {
    enforce_cap(DATABASE_KEY_MAX_BYTES, key.len(), "blob key")?;
    tauri::async_runtime::spawn_blocking(move || {
        let storage_lock = app.state::<StorageLock>();
        let _guard = storage_lock
            .0
            .read()
            .map_err(|_| "native storage lock poisoned".to_owned())?;
        let path = blob_path(&app, &key)?;
        Ok(read_file_bounded(&path, BLOB_PAYLOAD_MAX_BYTES, "blob")?
            .map(|value| BASE64.encode(value)))
    })
    .await
    .map_err(|_| "native blob task failed".to_owned())?
}

#[tauri::command]
async fn blob_put_atomic(app: AppHandle, key: String, bytes: String) -> Result<(), String> {
    enforce_cap(DATABASE_KEY_MAX_BYTES, key.len(), "blob key")?;
    enforce_cap(max_base64_len(BLOB_PAYLOAD_MAX_BYTES), bytes.len(), "blob")?;
    tauri::async_runtime::spawn_blocking(move || {
        let decoded = BASE64
            .decode(bytes)
            .map_err(|_| "native blob payload is invalid".to_owned())?;
        enforce_cap(BLOB_PAYLOAD_MAX_BYTES, decoded.len(), "blob")?;
        let storage_lock = app.state::<StorageLock>();
        let _guard = storage_lock
            .0
            .read()
            .map_err(|_| "native storage lock poisoned".to_owned())?;
        let path = blob_path(&app, &key)?;
        atomic_write(&path, &decoded)
    })
    .await
    .map_err(|_| "native blob task failed".to_owned())?
}

#[tauri::command]
async fn blob_remove(app: AppHandle, key: String) -> Result<(), String> {
    enforce_cap(DATABASE_KEY_MAX_BYTES, key.len(), "blob key")?;
    tauri::async_runtime::spawn_blocking(move || {
        let storage_lock = app.state::<StorageLock>();
        let _guard = storage_lock
            .0
            .read()
            .map_err(|_| "native storage lock poisoned".to_owned())?;
        let path = blob_path(&app, &key)?;
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(_) => Err("native blob remove failed".to_owned()),
        }
    })
    .await
    .map_err(|_| "native blob task failed".to_owned())?
}

/// Reset only GYS-owned preferences and verified binary blobs. The parent
/// app-data directory may contain future platform metadata, so remove the two
/// versioned stores rather than recursively deleting the whole directory.
#[tauri::command]
async fn platform_clear_data(app: AppHandle) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let storage_lock = app.state::<StorageLock>();
        let _storage_guard = storage_lock
            .0
            .write()
            .map_err(|_| "native storage lock poisoned".to_owned())?;
        let state = app.state::<DatabaseState>();
        let mut guard = state
            .0
            .lock()
            .map_err(|_| "native database lock poisoned".to_owned())?;
        *guard = None;
        let root = app_data_dir(&app)?;
        for directory in ["key-value", "blobs"] {
            let path = root.join(directory);
            match fs::remove_dir_all(path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err("native app-data reset failed".to_owned()),
            }
        }
        for suffix in ["", "-wal", "-shm"] {
            let path = root.join(format!("gysapp.sqlite3{suffix}"));
            match fs::remove_file(path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => return Err("native app-data reset failed".to_owned()),
            }
        }
        if let Ok(account) = secret_account(EGYS_LOGIN_TOKEN_KEY) {
            #[cfg(target_os = "android")]
            let ready = android_context::ensure_ready().is_ok();
            #[cfg(not(target_os = "android"))]
            let ready = true;
            if ready {
                let _ = app.keyring().store.delete(&account);
            }
        }
        Ok(())
    })
    .await
    .map_err(|_| "native app-data reset task failed".to_owned())?
}

#[tauri::command]
async fn open_external(app: AppHandle, url: String) -> Result<(), String> {
    let parsed = validate_external_url(&url)?;
    let target = parsed.as_str().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        #[allow(deprecated)]
        app.shell()
            .open(&target, None)
            .map_err(|_| "external URL could not be opened".to_owned())
    })
    .await
    .map_err(|_| "external URL task failed".to_owned())?
}

#[cfg(test)]
mod tests {
    use super::{
        atomic_write, egys_login_url, egys_popup_action, enforce_cap,
        is_allowed_egys_external_link, max_base64_len, safe_key, secret_account,
        validate_egys_login_message, EgysPopup, BLOB_PAYLOAD_MAX_BYTES, DATABASE_VALUE_MAX_BYTES,
        FILE_DIALOG_MAX_BYTES, KV_VALUE_MAX_BYTES,
    };
    use serde_json::json;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn the_google_step_stays_inside_the_overlay_window() {
        let google: url::Url = "https://accounts.google.com/o/oauth2/auth?client_id=x"
            .parse()
            .expect("google url");
        assert_eq!(egys_popup_action(&google), EgysPopup::SameWindow);
        let login: url::Url = "https://e.gys.or.id/login?theme=light"
            .parse()
            .expect("login url");
        assert_eq!(egys_popup_action(&login), EgysPopup::SameWindow);
        let whatsapp: url::Url = "https://wa.me/628123".parse().expect("whatsapp url");
        assert_eq!(egys_popup_action(&whatsapp), EgysPopup::External);
        let hostile: url::Url = "https://evil.example/harvest".parse().expect("hostile url");
        assert_eq!(egys_popup_action(&hostile), EgysPopup::Deny);
        let insecure: url::Url = "http://accounts.google.com/".parse().expect("http url");
        assert_eq!(egys_popup_action(&insecure), EgysPopup::Deny);
        let alt_port: url::Url = "https://e.gys.or.id:8443/login"
            .parse()
            .expect("alt port url");
        assert_eq!(egys_popup_action(&alt_port), EgysPopup::Deny);
    }

    #[test]
    fn payload_caps_reject_oversized_values_and_accept_boundaries() {
        assert!(enforce_cap(BLOB_PAYLOAD_MAX_BYTES, BLOB_PAYLOAD_MAX_BYTES, "blob").is_ok());
        assert!(enforce_cap(BLOB_PAYLOAD_MAX_BYTES, BLOB_PAYLOAD_MAX_BYTES + 1, "blob").is_err());
        assert!(enforce_cap(KV_VALUE_MAX_BYTES, 1, "key-value").is_ok());
        assert!(enforce_cap(KV_VALUE_MAX_BYTES, KV_VALUE_MAX_BYTES + 1, "key-value").is_err());
        assert!(enforce_cap(
            DATABASE_VALUE_MAX_BYTES,
            DATABASE_VALUE_MAX_BYTES,
            "database"
        )
        .is_ok());
        assert!(enforce_cap(
            DATABASE_VALUE_MAX_BYTES,
            DATABASE_VALUE_MAX_BYTES + 1,
            "database"
        )
        .is_err());
        assert_eq!(max_base64_len(1), 4);
        assert_eq!(max_base64_len(3), 4);
        assert_eq!(max_base64_len(4), 8);
        assert!(max_base64_len(FILE_DIALOG_MAX_BYTES) > FILE_DIALOG_MAX_BYTES);
    }

    #[test]
    fn storage_keys_cannot_escape_the_app_data_directory() {
        assert_eq!(safe_key("../../secrets"), "2e2e2f2e2e2f73656372657473");
        assert_eq!(safe_key(""), "empty");
        assert!(!safe_key("a/b").contains('/'));
        let long_a = format!("pref-{}", "a".repeat(120));
        let long_b = format!("pref-{}", "b".repeat(120));
        let hashed_a = safe_key(&long_a);
        assert!(hashed_a.starts_with("h_"));
        assert_eq!(hashed_a.len(), 34);
        assert_eq!(hashed_a, safe_key(&long_a));
        assert_ne!(hashed_a, safe_key(&long_b));
    }

    #[test]
    fn secret_account_accepts_only_safe_identifiers() {
        assert_eq!(
            secret_account("egys-live-v1-token").expect("valid secret key"),
            "gysapp.egys-live-v1-token"
        );
        assert!(secret_account("").is_err());
        assert!(secret_account("bad..key").is_err());
        assert!(secret_account("bad/key").is_err());
        assert!(secret_account("bad key").is_err());
        assert!(secret_account(&"a".repeat(129)).is_err());
    }

    #[test]
    fn atomic_write_replaces_content_without_leaving_a_temporary_file() {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock before unix epoch")
            .as_nanos();
        let directory = std::env::temp_dir().join(format!("gysapp-native-test-{suffix}"));
        let path = directory.join("value.json");

        atomic_write(&path, br#"{"version":1}"#).expect("first write");
        atomic_write(&path, br#"{"version":2}"#).expect("replacement write");

        assert_eq!(
            fs::read_to_string(&path).expect("value exists"),
            r#"{"version":2}"#
        );
        assert!(!fs::read_dir(&directory)
            .expect("test directory exists")
            .any(|entry| {
                entry
                    .ok()
                    .and_then(|value| value.file_name().to_str().map(str::to_owned))
                    .is_some_and(|name| name.starts_with("value.tmp-"))
            }));
        fs::remove_dir_all(directory).expect("test directory cleanup");
    }

    #[test]
    fn native_login_bridge_accepts_only_e_gys_session_messages() {
        assert_eq!(
            validate_egys_login_message(&json!({
                "cmd": "googlelogged",
                "token": "live-v1-token"
            }))
            .expect("valid login message"),
            "live-v1-token"
        );
        assert!(validate_egys_login_message(&json!({
            "cmd": "googlelogged",
            "token": ""
        }))
        .is_err());
        assert!(validate_egys_login_message(&json!({
            "cmd": "javascript",
            "token": "secret"
        }))
        .is_err());
    }

    #[test]
    fn native_login_url_is_fixed_to_the_live_e_gys_origin() {
        assert_eq!(
            egys_login_url(Some("dark")),
            "https://e.gys.or.id/login?theme=dark"
        );
        assert_eq!(
            egys_login_url(Some("https://evil.example/")),
            "https://e.gys.or.id/login?theme=light"
        );
    }

    #[test]
    fn native_login_can_open_only_whatsapp_handoff_hosts() {
        assert!(is_allowed_egys_external_link(
            &url::Url::parse("https://api.whatsapp.com/send?phone=1").expect("valid URL")
        ));
        assert!(is_allowed_egys_external_link(
            &url::Url::parse("https://wa.me/123").expect("valid URL")
        ));
        assert!(is_allowed_egys_external_link(
            &url::Url::parse("https://wa.me:443/123").expect("valid URL")
        ));
        assert!(!is_allowed_egys_external_link(
            &url::Url::parse("https://wa.me:8443/123").expect("valid URL")
        ));
        assert!(!is_allowed_egys_external_link(
            &url::Url::parse("https://evil.example/?next=https://api.whatsapp.com")
                .expect("valid URL")
        ));
    }

    #[test]
    fn native_login_rejects_control_or_whitespace_tokens() {
        assert!(validate_egys_login_message(&json!({
            "cmd": "googlelogged",
            "token": "abc def"
        }))
        .is_err());
        assert!(validate_egys_login_message(&json!({
            "cmd": "googlelogged",
            "token": "abc\ndef"
        }))
        .is_err());
    }

    #[test]
    fn read_file_bounded_rejects_oversized_payloads() {
        let suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock before unix epoch")
            .as_nanos();
        let path = std::env::temp_dir().join(format!("gysapp-bounded-{suffix}.bin"));
        fs::write(&path, b"abcdef").expect("write temp file");
        assert_eq!(
            super::read_file_bounded(&path, 6, "test").expect("exact bound"),
            Some(b"abcdef".to_vec())
        );
        assert!(super::read_file_bounded(&path, 5, "test").is_err());
        fs::remove_file(&path).expect("cleanup temp file");
    }

    #[test]
    fn url_guards_reject_userinfo_and_oversized_external_urls() {
        let nav_with_user: url::Url = "https://user:pass@e.gys.or.id/login".parse().expect("url");
        assert!(!super::is_allowed_egys_navigation(&nav_with_user));
        let wa_with_user: url::Url = "https://user@api.whatsapp.com/send?phone=1"
            .parse()
            .expect("url");
        assert!(!is_allowed_egys_external_link(&wa_with_user));
        assert!(super::validate_external_url("https://tjc.org/id").is_ok());
        assert!(super::validate_external_url("https://user:pass@tjc.org/").is_err());
        assert!(super::validate_external_url("javascript:alert(1)").is_err());
        let ok_4096 = format!("https://tjc.org/{}", "a".repeat(4096 - 16));
        assert_eq!(ok_4096.len(), 4096);
        assert!(super::validate_external_url(&ok_4096).is_ok());
        let bad_4097 = format!("https://tjc.org/{}", "a".repeat(4097 - 16));
        assert!(super::validate_external_url(&bad_4097).is_err());
    }

    #[test]
    fn egys_close_url_requires_trusted_origin_and_flag() {
        assert!(super::is_egys_close_url(
            &url::Url::parse("https://e.gys.or.id/login?gys_close=1").expect("url")
        ));
        assert!(super::is_egys_close_url(
            &url::Url::parse("https://e.gys.or.id:443/?foo=bar&gys_close=1").expect("url")
        ));
        assert!(!super::is_egys_close_url(
            &url::Url::parse("https://e.gys.or.id/login?gys_close=0").expect("url")
        ));
        assert!(!super::is_egys_close_url(
            &url::Url::parse("https://evil.example/login?gys_close=1").expect("url")
        ));
        assert!(!super::is_egys_close_url(
            &url::Url::parse("https://user@e.gys.or.id/login?gys_close=1").expect("url")
        ));
    }

    #[test]
    fn dialog_extensions_map_mime_types_and_deduplicate() {
        let inputs = vec![
            "application/json".to_owned(),
            ".JSON".to_owned(),
            "text/plain".to_owned(),
            "application/pdf".to_owned(),
            "audio/midi".to_owned(),
            "audio/x-midi".to_owned(),
            "application/octet-stream".to_owned(),
            "*/*".to_owned(),
        ];
        assert_eq!(
            super::normalize_dialog_extensions(&inputs),
            vec!["json", "txt", "pdf", "mid", "midi"]
        );
    }
}
