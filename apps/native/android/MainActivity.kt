package id.or.gys.app

import android.os.Bundle
import android.content.res.Configuration
import android.webkit.WebView
import android.webkit.CookieManager
import android.graphics.Color
import android.net.Uri
import android.view.Gravity
import android.view.ViewGroup
import android.widget.FrameLayout
import kotlin.math.roundToInt
import android.view.View
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import androidx.webkit.WebMessageCompat

class MainActivity : TauriActivity() {
  private var appWebView: WebView? = null
  private var overlayWebView: WebView? = null
  private var statusBackdrop: View? = null
  private var accent = "#0079a8"
  private val accentPattern = Regex("^#[0-9a-fA-F]{6}$")
  private val appOrigins = setOf("https://tauri.localhost", "http://tauri.localhost")
  private var initialAppOrigin = "http://tauri.localhost/"

  private var lastAppliedTopInset = -1
  private var lastAppliedPadding = IntArray(4) { -1 }

  private fun isAppOrigin(url: String?): Boolean {
    if (url.isNullOrBlank()) return false
    val uri = Uri.parse(url)
    return "${uri.scheme}://${uri.authority}" in appOrigins
  }

  private fun isEgysOrigin(url: String?): Boolean {
    if (url.isNullOrBlank()) return false
    val uri = Uri.parse(url)
    return uri.scheme == "https" && uri.host == "e.gys.or.id"
  }

  private fun applyStatusAccent() {
    val color = Color.parseColor(accent)
    statusBackdrop?.setBackgroundColor(color)
    // Paint a native view behind the bar: Android 15+ ignores statusBarColor
    // under enforced edge-to-edge. The WebView remains inside consumed insets.
    val channels = listOf(Color.red(color), Color.green(color), Color.blue(color)).map {
      val s = it / 255.0
      if (s <= 0.04045) s / 12.92 else Math.pow((s + 0.055) / 1.055, 2.4)
    }
    val luminance = channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
    WindowCompat.getInsetsController(window, window.decorView).isAppearanceLightStatusBars =
      (luminance + 0.05) / 0.05 > 1.05 / (luminance + 0.05)
  }

  private fun requestWebAccent() {
    val webView = appWebView ?: return
    val url = webView.url ?: return
    if (!isAppOrigin(url)) return
    webView.evaluateJavascript("window.dispatchEvent(new Event('gys-native-accent-request'))", null)
  }

  private fun activeOverlayWebView(): WebView? {
    val overlay = overlayWebView ?: return null
    if (!overlay.isAttachedToWindow) {
      overlayWebView = null
      return null
    }
    return overlay
  }

  private fun closeOverlayWebView(overlay: WebView) {
    val overlayUrl = overlay.url
    if (isEgysOrigin(overlayUrl)) {
      overlay.evaluateJavascript("window.__gysCloseEgysLogin?.()", null)
      return
    }
    overlay.evaluateJavascript(
      "(function(){if(window.__gysCloseEgysLogin){window.__gysCloseEgysLogin();return 'ok';}return 'missing';})()"
    ) { result ->
      if (result != "\"ok\"") {
        runOnUiThread {
          if (!overlay.isAttachedToWindow) {
            overlayWebView = null
            return@runOnUiThread
          }
          overlay.loadUrl("https://e.gys.or.id/login?gys_close=1")
        }
      }
    }
  }

  private fun handleBackNavigation(callback: OnBackPressedCallback) {
    val overlay = activeOverlayWebView()
    if (overlay != null) {
      if (overlay.canGoBack()) {
        overlay.goBack()
        return
      }
      closeOverlayWebView(overlay)
      return
    }

    val main = appWebView
    if (main != null) {
      val mainUrl = main.url
      if (!isAppOrigin(mainUrl)) {
        if (main.canGoBack()) {
          main.goBack()
          return
        }
        main.loadUrl(initialAppOrigin)
        return
      }
      if (main.canGoBack()) {
        main.goBack()
        return
      }
    }

    callback.isEnabled = false
    onBackPressedDispatcher.onBackPressed()
    callback.isEnabled = true
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    val isPrimary = appWebView == null || appWebView === webView
    if (isPrimary) {
      appWebView = webView
      val currentUrl = webView.url
      if (!currentUrl.isNullOrBlank() && isAppOrigin(currentUrl)) {
        val uri = Uri.parse(currentUrl)
        initialAppOrigin = "${uri.scheme}://${uri.authority}/"
      }
    } else {
      overlayWebView = webView
      webView.settings.allowFileAccess = false
      webView.settings.allowContentAccess = false
      webView.settings.setSupportMultipleWindows(false)
      // Remove Android WebView's "; wv" token on the login overlay so Google
      // Sign-In does not reject the flow with 403 disallowed_useragent.
      val ua = webView.settings.userAgentString
      if (ua.contains("; wv")) {
        webView.settings.userAgentString = ua.replace("; wv", "").replace("Version/4.0 ", "")
      }
    }
    if (isPrimary && WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
      // Origin-scoped messaging exposes only color updates, including a main
      // frame check. No Java reflection bridge or general native commands.
      WebViewCompat.addWebMessageListener(webView, "GysStatusAccent", appOrigins) {
        _, message, sourceOrigin, isMainFrame, _ ->
        val next = if (message.type == WebMessageCompat.TYPE_STRING) message.data else null
        if (isMainFrame && sourceOrigin.toString() in appOrigins && next != null && accentPattern.matches(next)) {
          val normalized = next.lowercase()
          if (normalized != accent) {
            accent = normalized
            getSharedPreferences("gys-chrome", MODE_PRIVATE).edit().putString("accent", accent).apply()
            applyStatusAccent()
          }
        }
      }
    }
    // BFF auth uses HttpOnly SameSite=None cookies on workers.dev; the native
    // tauri.localhost origin is cross-site. Android disables these by default.
    CookieManager.getInstance().setAcceptCookie(true)
    CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)
    // Android's edge stretch moves the whole viewport at scroll boundaries.
    webView.overScrollMode = View.OVER_SCROLL_NEVER
    updateTextScale()
    applyStatusAccent()
    requestWebAccent()
  }

  private fun updateTextScale() {
    // WebView defaults to 100 even when Android accessibility font size changes.
    val zoom = (resources.configuration.fontScale * 100).roundToInt()
    if (appWebView?.settings?.textZoom != zoom) appWebView?.settings?.textZoom = zoom
    activeOverlayWebView()?.let { overlay ->
      if (overlay.settings.textZoom != zoom) overlay.settings.textZoom = zoom
    }
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    updateTextScale()
    applyStatusAccent()
    requestWebAccent()
  }

  override fun onResume() {
    super.onResume()
    updateTextScale()
    applyStatusAccent()
    requestWebAccent()
  }

  override fun onPause() {
    CookieManager.getInstance().flush()
    super.onPause()
  }

  override fun onDestroy() {
    CookieManager.getInstance().flush()
    overlayWebView = null
    appWebView = null
    statusBackdrop = null
    super.onDestroy()
  }

  private external fun initializeCredentialContext(context: android.content.Context)

  override fun onCreate(savedInstanceState: Bundle?) {
    // Wry loads this same library later; repeated loading is safe. Initialize
    // secure storage before any frontend IPC, including the profile on More.
    System.loadLibrary("gysapp_native_lib")
    initializeCredentialContext(applicationContext)
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)

    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        handleBackNavigation(this)
      }
    })

    accent = getSharedPreferences("gys-chrome", MODE_PRIVATE).getString("accent", null)
      ?.takeIf { accentPattern.matches(it) } ?: "#0079a8"
    statusBackdrop = View(this).apply {
      importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
      isClickable = false
    }
    (window.decorView as ViewGroup).addView(statusBackdrop,
      FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, Gravity.TOP))
    applyStatusAccent()

    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
      // Native host owns the safe viewport. WebView CSS safe-area stays zero,
      // avoiding duplicate padding in fixed headers, drawers and media players.
      val safe = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
      )
      val keyboard = insets.getInsets(WindowInsetsCompat.Type.ime())
      if (safe.top != lastAppliedTopInset) {
        lastAppliedTopInset = safe.top
        statusBackdrop?.layoutParams = FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT, safe.top, Gravity.TOP)
      }
      val bottom = maxOf(safe.bottom, keyboard.bottom)
      if (
        lastAppliedPadding[0] != safe.left ||
        lastAppliedPadding[1] != safe.top ||
        lastAppliedPadding[2] != safe.right ||
        lastAppliedPadding[3] != bottom
      ) {
        lastAppliedPadding[0] = safe.left
        lastAppliedPadding[1] = safe.top
        lastAppliedPadding[2] = safe.right
        lastAppliedPadding[3] = bottom
        view.setPadding(safe.left, safe.top, safe.right, bottom)
      }
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(content)
  }
}
