package com.cadenceaofficial.cadux;

import android.annotation.SuppressLint;
import android.app.Dialog;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.os.Message;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import androidx.activity.OnBackPressedCallback;
import androidx.browser.customtabs.CustomTabColorSchemeParams;
import androidx.browser.customtabs.CustomTabsClient;
import androidx.browser.customtabs.CustomTabsIntent;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.PluginHandle;
import java.util.Map;

public class MainActivity extends BridgeActivity {

    private static final int DARK_BG = Color.parseColor("#0C0C0C");
    private static final int LIGHT_BG = Color.parseColor("#FBF8F6");
    private static final int DARK_TEXT = Color.parseColor("#F5F0EC");
    private static final int LIGHT_TEXT = Color.parseColor("#181311");
    private static final int DARK_LINE = Color.parseColor("#2A221F");
    private static final int LIGHT_LINE = Color.parseColor("#E3DAD4");

    private boolean isLightTheme = false;
    private String pendingOpenChatId = null;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(CaduxAuthPlugin.class);
        registerPlugin(CaduxNativePlugin.class);
        registerPlugin(CaduxUpdaterPlugin.class);
        registerPlugin(CaduxNotificationsPlugin.class);
        super.onCreate(savedInstanceState);

        configureEdgeToEdgeInsets();
        configureWebViewClients();
        configureBackHandler();
        applySystemTheme(false);
        handleLaunchIntent(getIntent());
    }

    @Override
    public void onResume() {
        super.onResume();
        if (bridge != null && bridge.getWebView() != null) {
            bridge.getWebView().onResume();
            bridge.getWebView().post(() -> {
                if (bridge != null && bridge.getWebView() != null && !isFinishing() && !isDestroyed()) {
                    bridge.getWebView().evaluateJavascript(
                        "window.dispatchEvent(new CustomEvent('cadux:app-resume'));",
                        null
                    );
                }
            });
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleLaunchIntent(intent);
    }

    private void handleLaunchIntent(Intent intent) {
        Uri data = intent != null ? intent.getData() : null;
        if (data == null || !"cadux".equals(data.getScheme()) || bridge == null) return;
        String host = data.getHost();
        if ("open-chat".equals(host)) {
            String conversationId = data.getLastPathSegment();
            if (conversationId != null && !conversationId.isEmpty()) {
                pendingOpenChatId = conversationId;
                dispatchOpenChatToWebView(conversationId);
            }
            return;
        }
        PluginHandle handle = bridge.getPlugin("CaduxAuth");
        if (handle != null && handle.getInstance() instanceof CaduxAuthPlugin authPlugin) {
            authPlugin.handleAuthDeepLink(data);
        }
    }

    private void dispatchOpenChatToWebView(String conversationId) {
        if (bridge == null || bridge.getWebView() == null || conversationId == null || conversationId.isEmpty()) return;
        String safeId = org.json.JSONObject.quote(conversationId);
        WebView webView = bridge.getWebView();
        webView.post(() -> {
            if (bridge == null || bridge.getWebView() == null || isFinishing() || isDestroyed()) return;
            bridge.getWebView().evaluateJavascript(
                "window.__caduxPendingChatId=" + safeId + ";window.dispatchEvent(new CustomEvent('cadux:open-chat',{detail:" + safeId + "}));",
                null
            );
        });
    }

    public void applySystemTheme(boolean light) {
        this.isLightTheme = light;
        Window window = getWindow();
        View decor = window.getDecorView();
        int bgColor = light ? LIGHT_BG : DARK_BG;
        decor.setBackgroundColor(bgColor);

        View content = findViewById(android.R.id.content);
        if (content != null) {
            content.setBackgroundColor(bgColor);
        }

        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, decor);
        controller.setAppearanceLightStatusBars(light);
        controller.setAppearanceLightNavigationBars(light);
    }

    private void configureEdgeToEdgeInsets() {
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        View content = findViewById(android.R.id.content);
        if (content == null) return;

        ViewCompat.setOnApplyWindowInsetsListener(content, (view, windowInsets) -> {
            Insets systemBars = windowInsets.getInsets(
                WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout()
            );
            Insets ime = windowInsets.getInsets(WindowInsetsCompat.Type.ime());
            int bottomInset = Math.max(systemBars.bottom, ime.bottom);
            view.setPadding(systemBars.left, systemBars.top, systemBars.right, bottomInset);
            return new WindowInsetsCompat.Builder(windowInsets)
                .setInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout(), Insets.NONE)
                .setInsets(WindowInsetsCompat.Type.ime(), Insets.NONE)
                .build();
        });
        ViewCompat.requestApplyInsets(content);
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void configureWebViewClients() {
        if (bridge == null || bridge.getWebView() == null) return;

        WebView webView = bridge.getWebView();
        WebSettings settings = webView.getSettings();
        settings.setSupportMultipleWindows(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(true);

        bridge.setWebViewClient(new CaduxWebViewClient(bridge));
        webView.setWebChromeClient(new CaduxWebChromeClient(bridge));
    }

    private void configureBackHandler() {
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (bridge == null || bridge.getWebView() == null) {
                    moveTaskToBack(true);
                    return;
                }
                WebView webView = bridge.getWebView();
                webView.evaluateJavascript(
                    "(function(){try{return window.__caduxHandleBack ? Boolean(window.__caduxHandleBack()) : false;}catch(e){return false;}})()",
                    value -> {
                        if ("true".equals(value)) {
                            return;
                        }
                        if (webView.canGoBack()) {
                            webView.goBack();
                        } else {
                            moveTaskToBack(true);
                        }
                    }
                );
            }
        });
    }

    private boolean isAppOrigin(Uri uri) {
        if (uri == null) return false;
        String host = uri.getHost();
        return "localhost".equalsIgnoreCase(host) || "127.0.0.1".equals(host);
    }

    private void openExternalUrl(Uri uri) {
        if (uri == null) return;
        String scheme = uri.getScheme();
        try {
            if ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) {
                CustomTabColorSchemeParams colorParams = new CustomTabColorSchemeParams.Builder()
                    .setToolbarColor(isLightTheme ? LIGHT_BG : DARK_BG)
                    .build();
                CustomTabsIntent customTabsIntent = new CustomTabsIntent.Builder()
                    .setDefaultColorSchemeParams(colorParams)
                    .setShowTitle(true)
                    .build();
                String customTabPackage = CustomTabsClient.getPackageName(this, null);
                if (customTabPackage != null) {
                    customTabsIntent.intent.setPackage(customTabPackage);
                    customTabsIntent.launchUrl(this, uri);
                    return;
                }
            }
            Intent intent = new Intent(Intent.ACTION_VIEW, uri);
            intent.addCategory(Intent.CATEGORY_BROWSABLE);
            startActivity(intent);
        } catch (Exception ignored) {
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private void openInternalWindowDialog(Message resultMsg) {
        Dialog dialog = new Dialog(this, android.R.style.Theme_DeviceDefault_NoActionBar);
        int bgColor = isLightTheme ? LIGHT_BG : DARK_BG;
        int fgColor = isLightTheme ? LIGHT_TEXT : DARK_TEXT;
        int lineColor = isLightTheme ? LIGHT_LINE : DARK_LINE;

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(bgColor);

        LinearLayout topBar = new LinearLayout(this);
        topBar.setOrientation(LinearLayout.HORIZONTAL);
        topBar.setGravity(Gravity.CENTER_VERTICAL);
        int padH = Math.round(16 * getResources().getDisplayMetrics().density);
        int padV = Math.round(10 * getResources().getDisplayMetrics().density);
        topBar.setPadding(padH, padV, padH, padV);
        topBar.setBackgroundColor(bgColor);

        TextView titleView = new TextView(this);
        titleView.setText("Cadux");
        titleView.setTextColor(fgColor);
        titleView.setTextSize(15);
        LinearLayout.LayoutParams titleParams = new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f);
        topBar.addView(titleView, titleParams);

        Button closeBtn = new Button(this);
        closeBtn.setText("Close");
        closeBtn.setTextColor(fgColor);
        closeBtn.setBackgroundColor(Color.TRANSPARENT);
        closeBtn.setOnClickListener(v -> dialog.dismiss());
        topBar.addView(closeBtn);

        View divider = new View(this);
        divider.setBackgroundColor(lineColor);

        WebView popupWebView = new WebView(this);
        WebSettings popupSettings = popupWebView.getSettings();
        popupSettings.setJavaScriptEnabled(true);
        popupSettings.setDomStorageEnabled(true);
        popupWebView.setBackgroundColor(bgColor);
        popupWebView.setWebViewClient(new CaduxWebViewClient(bridge) {
            @Override
            public void onPageFinished(WebView view, String url) {
                super.onPageFinished(view, url);
                String pageTitle = view.getTitle();
                if (pageTitle != null && !pageTitle.isEmpty()) {
                    titleView.setText(pageTitle);
                }
            }
        });

        root.addView(topBar, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        root.addView(divider, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Math.max(1, Math.round(getResources().getDisplayMetrics().density))));
        root.addView(popupWebView, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));

        dialog.setContentView(root);
        dialog.setOnDismissListener(d -> popupWebView.destroy());
        dialog.show();

        WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
        transport.setWebView(popupWebView);
        resultMsg.sendToTarget();
    }

    private class CaduxWebViewClient extends BridgeWebViewClient {

        CaduxWebViewClient(Bridge bridge) {
            super(bridge);
        }

        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri url = request.getUrl();
            if (isAppOrigin(url) && request.isForMainFrame()) {
                String path = url.getPath();
                if (path == null || path.isEmpty() || "/".equals(path) || "/index.html".equals(path)) {
                    Uri routerUri = url.buildUpon().path("/site-router.html").build();
                    return super.shouldInterceptRequest(view, new RewrittenWebResourceRequest(request, routerUri));
                }
                String lastSegment = url.getLastPathSegment();
                if (lastSegment == null || !lastSegment.contains(".")) {
                    Uri routerUri = url.buildUpon().path("/site-router.html").build();
                    return super.shouldInterceptRequest(view, new RewrittenWebResourceRequest(request, routerUri));
                }
            }
            return super.shouldInterceptRequest(view, request);
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri url = request.getUrl();
            if (isAppOrigin(url)) {
                return false;
            }
            openExternalUrl(url);
            return true;
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            super.onPageFinished(view, url);
            if (
                bridge != null
                && !isFinishing()
                && !isDestroyed()
                && view == bridge.getWebView()
                && pendingOpenChatId != null
                && url != null
                && isAppOrigin(Uri.parse(url))
            ) {
                String chatId = pendingOpenChatId;
                pendingOpenChatId = null;
                dispatchOpenChatToWebView(chatId);
            }
        }
    }

    private class CaduxWebChromeClient extends BridgeWebChromeClient {

        CaduxWebChromeClient(Bridge bridge) {
            super(bridge);
        }

        @Override
        public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
            WebView.HitTestResult hit = view.getHitTestResult();
            if (hit != null && hit.getExtra() != null) {
                Uri target = Uri.parse(hit.getExtra());
                if (!isAppOrigin(target)) {
                    openExternalUrl(target);
                    return false;
                }
            }
            openInternalWindowDialog(resultMsg);
            return true;
        }
    }

    private static final class RewrittenWebResourceRequest implements WebResourceRequest {

        private final WebResourceRequest delegate;
        private final Uri rewrittenUrl;

        RewrittenWebResourceRequest(WebResourceRequest delegate, Uri rewrittenUrl) {
            this.delegate = delegate;
            this.rewrittenUrl = rewrittenUrl;
        }

        @Override
        public Uri getUrl() {
            return rewrittenUrl;
        }

        @Override
        public boolean isForMainFrame() {
            return delegate.isForMainFrame();
        }

        @Override
        public boolean isRedirect() {
            return delegate.isRedirect();
        }

        @Override
        public boolean hasGesture() {
            return delegate.hasGesture();
        }

        @Override
        public String getMethod() {
            return delegate.getMethod();
        }

        @Override
        public Map<String, String> getRequestHeaders() {
            return delegate.getRequestHeaders();
        }
    }
}
