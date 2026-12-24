package com.cadenceaofficial.cadux;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Dialog;
import android.app.KeyguardManager;
import android.app.NotificationManager;
import android.app.PictureInPictureParams;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Message;
import android.provider.Settings;
import android.util.Rational;
import android.util.Log;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.appcompat.app.AlertDialog;
import androidx.browser.customtabs.CustomTabColorSchemeParams;
import androidx.browser.customtabs.CustomTabsClient;
import androidx.browser.customtabs.CustomTabsIntent;
import androidx.core.content.ContextCompat;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.WebViewListener;
import com.getcapacitor.PluginHandle;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    private static final String TAG = "CaduxMainActivity";
    private static final String CALL_PERMISSION_PREFS = "cadux_call_permission_prompt";
    private static final String CALL_PERMISSION_PROMPT_VERSION = "last_prompted_version";
    private static final String LOCK_CALL_ONLY_CLASS = "cadux-lockscreen-call-only";

    private static final int DARK_BG = Color.parseColor("#0C0C0C");
    private static final int LIGHT_BG = Color.parseColor("#FBF8F6");
    private static final int DARK_TEXT = Color.parseColor("#F5F0EC");
    private static final int LIGHT_TEXT = Color.parseColor("#181311");
    private static final int DARK_LINE = Color.parseColor("#2A221F");
    private static final int LIGHT_LINE = Color.parseColor("#E3DAD4");

    private boolean isLightTheme = false;
    private String pendingOpenChatId = null;
    private boolean pendingOpenChatFocusComposer = false;
    private String pendingOpenCallPayloadJson = null;
    private String pendingActiveCallActionJson = null;
    private volatile boolean callOnlyLockScreen = false;
    private volatile boolean webViewPageReady = false;
    private boolean fullScreenPermissionDialogShowing = false;
    private volatile boolean videoPipEligible = false;
    private volatile boolean activityForeground = false;
    private PermissionRequest pendingWebRtcPermissionRequest = null;
    private ActivityResultLauncher<String[]> webRtcPermissionLauncher;
    private FrameLayout webRecoveryOverlay;
    private TextView webRecoveryDetails;
    private boolean webRendererGone;

    @Override
    protected void load() {
        // BridgeActivity begins the initial local page load inside super.load(). Register this
        // listener before that happens so cold-start failures are diagnosable too.
        bridgeBuilder.addWebViewListener(new WebViewListener() {
            @Override
            public void onReceivedError(WebView webView) {
                Log.e(TAG, "Capacitor WebView load error. url=" + (webView != null ? webView.getUrl() : "unknown"));
            }

            @Override
            public void onReceivedHttpError(WebView webView) {
                Log.e(TAG, "Capacitor WebView HTTP error. url=" + (webView != null ? webView.getUrl() : "unknown"));
            }
        });
        if (callOnlyLockScreen) {
            WebView webView = findWebView(findViewById(android.R.id.content));
            if (webView != null) webView.setVisibility(View.INVISIBLE);
        }
        super.load();
    }

    private static WebView findWebView(View view) {
        if (view instanceof WebView webView) return webView;
        if (!(view instanceof ViewGroup group)) return null;
        for (int index = 0; index < group.getChildCount(); index++) {
            WebView nested = findWebView(group.getChildAt(index));
            if (nested != null) return nested;
        }
        return null;
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        prepareInitialLockScreenCall(getIntent());
        registerPlugin(CaduxAuthPlugin.class);
        registerPlugin(CaduxNativePlugin.class);
        registerPlugin(CaduxUpdaterPlugin.class);
        registerPlugin(CaduxNotificationsPlugin.class);
        registerPlugin(CaduxCallsPlugin.class);
        registerPlugin(CaduxDrivePlugin.class);
        registerPlugin(CaduxMediaPlugin.class);
        webRtcPermissionLauncher = registerForActivityResult(
            new ActivityResultContracts.RequestMultiplePermissions(),
            ignored -> resolvePendingWebRtcPermissionRequest()
        );
        super.onCreate(savedInstanceState);

        if (callOnlyLockScreen && bridge != null && bridge.getWebView() != null) {
            // Never expose the normal app while Keyguard is still covering the device. The
            // WebView remains hidden until its local page has the call-only mask installed.
            bridge.getWebView().setVisibility(View.INVISIBLE);
        }

        configureEdgeToEdgeInsets();
        configureWebViewClients();
        configureBackHandler();
        applySystemTheme(false);
        // BridgeActivity does not forward a cold-start Intent to onNewIntent(). Consume the
        // original notification/deep-link Intent only after the native plugins and WebView
        // client are ready; WebView dispatch remains queued until the packaged app route loads.
        handleLaunchIntent(getIntent());
    }

    @Override
    public void onResume() {
        super.onResume();
        activityForeground = true;
        CaduxCallsPlugin.setActivityForeground(true);
        CaduxCallsPlugin.notifyBackgroundCallLifecycleIfLoaded(false, isInPictureInPictureModeCompat(), true);
        refreshCallOnlyLockScreenState();
        maybePromptFullScreenIntentPermission();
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
    public void onStop() {
        super.onStop();
        if (!isChangingConfigurations() && !isInPictureInPictureModeCompat()) {
            activityForeground = false;
            CaduxCallsPlugin.setActivityForeground(false);
            CaduxCallsPlugin.notifyBackgroundCallLifecycleIfLoaded(true, false, false);
        }
    }

    @Override
    protected void onUserLeaveHint() {
        super.onUserLeaveHint();
        if (videoPipEligible && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !isInPictureInPictureModeCompat()) {
            enterVideoPipMode();
        }
    }

    @Override
    public void onPictureInPictureModeChanged(boolean isInPictureInPictureMode, Configuration newConfig) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig);
        CaduxCallsPlugin.notifyPipModeChangedIfLoaded(isInPictureInPictureMode);
    }

    boolean isInPictureInPictureModeCompat() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && isInPictureInPictureMode();
    }

    boolean isActivityForegroundCompat() {
        return activityForeground;
    }

    void setVideoPipEligibleState(boolean eligible) {
        this.videoPipEligible = eligible;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && hasPipSupport()) {
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed()) return;
                try {
                    setPictureInPictureParams(
                        new PictureInPictureParams.Builder()
                            .setAspectRatio(new Rational(9, 16))
                            .setAutoEnterEnabled(eligible)
                            .build()
                    );
                } catch (Exception ignored) {
                }
            });
        }
    }

    boolean hasPipSupport() {
        return Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            && getPackageManager().hasSystemFeature(PackageManager.FEATURE_PICTURE_IN_PICTURE);
    }

    boolean enterVideoPipMode() {
        if (!videoPipEligible || !hasPipSupport() || isFinishing() || isDestroyed()) {
            return false;
        }
        try {
            PictureInPictureParams params = new PictureInPictureParams.Builder()
                .setAspectRatio(new Rational(9, 16))
                .build();
            return enterPictureInPictureMode(params);
        } catch (Exception ignored) {
            return false;
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        prepareInitialLockScreenCall(intent);
        super.onNewIntent(intent);
        setIntent(intent);
        handleLaunchIntent(intent);
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) refreshCallOnlyLockScreenState();
    }

    private void prepareInitialLockScreenCall(Intent intent) {
        if (!"accept".equals(callActionFromIntent(intent)) || !isKeyguardLockedCompat()) return;
        setCallOnlyLockScreen(true);
    }

    private static String callActionFromIntent(Intent intent) {
        if (intent == null) return "";
        String action = intent.getStringExtra(CaduxCallCoordinator.EXTRA_CALL_ACTION);
        if (action != null && !action.trim().isEmpty()) return action.trim();
        Uri data = intent.getData();
        return data != null && "cadux".equals(data.getScheme())
            ? data.getQueryParameter("action")
            : "";
    }

    private boolean isKeyguardLockedCompat() {
        KeyguardManager manager = (KeyguardManager) getSystemService(KEYGUARD_SERVICE);
        return manager != null && manager.isKeyguardLocked();
    }

    private void setCallOnlyLockScreen(boolean enabled) {
        callOnlyLockScreen = enabled;
        if (enabled) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                setShowWhenLocked(true);
                setTurnScreenOn(true);
            } else {
                getWindow().addFlags(
                    WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                        | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                );
            }
            getWindow().setBackgroundDrawable(new ColorDrawable(DARK_BG));
        } else {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
                setShowWhenLocked(false);
                setTurnScreenOn(false);
            } else {
                getWindow().clearFlags(
                    WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                        | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
                );
            }
        }

        if (bridge == null || bridge.getWebView() == null) return;
        WebView webView = bridge.getWebView();
        if (enabled) webView.setVisibility(View.INVISIBLE);
        if (webViewPageReady && (!enabled || isMessagingAppCurrentPage())) {
            applyCallOnlyMask(webView, enabled);
        }
    }

    private void applyCallOnlyMask(WebView webView, boolean enabled) {
        if (webView == null || isFinishing() || isDestroyed()) return;
        String className = JSONObject.quote(LOCK_CALL_ONLY_CLASS);
        String script = "(function(){if(!document.body)return false;var c=" + className + ";"
            + "window.__caduxCallLockScreenOnly=" + enabled + ";"
            + "document.body.classList.toggle(c," + enabled + ");"
            + "window.dispatchEvent(new CustomEvent('cadux:lock-call-mode',{detail:{active:" + enabled + "}}));"
            + "return true;})()";
        webView.evaluateJavascript(script, result -> {
            if (isFinishing() || isDestroyed() || bridge == null || bridge.getWebView() != webView) return;
            if (enabled && !"true".equals(result)) {
                Log.e(TAG, "Call-only mask was not ready; keeping the WebView hidden until the local app page is ready.");
                return;
            }
            webView.setVisibility(View.VISIBLE);
        });
    }

    private void refreshCallOnlyLockScreenState() {
        if (callOnlyLockScreen && !isKeyguardLockedCompat()) {
            setCallOnlyLockScreen(false);
        }
    }

    boolean isCallOnlyLockScreen() {
        return callOnlyLockScreen && isKeyguardLockedCompat();
    }

    void finishCallOnlyLockScreen() {
        if (isCallOnlyLockScreen()) {
            callOnlyLockScreen = false;
            finish();
            return;
        }
        setCallOnlyLockScreen(false);
    }

    private void maybePromptFullScreenIntentPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE || isFinishing() || isDestroyed()) return;
        NotificationManager notificationManager = getSystemService(NotificationManager.class);
        if (notificationManager == null) return;
        boolean granted = notificationManager.canUseFullScreenIntent();
        int versionCode = getAppVersionCode();
        android.content.SharedPreferences preferences = getSharedPreferences(CALL_PERMISSION_PREFS, MODE_PRIVATE);
        int promptedVersion = preferences.getInt(CALL_PERMISSION_PROMPT_VERSION, 0);
        if (granted) {
            if (promptedVersion != versionCode) {
                preferences.edit().putInt(CALL_PERMISSION_PROMPT_VERSION, versionCode).apply();
            }
            return;
        }
        if (!FullScreenIntentPromptPolicy.shouldShow(
                true,
                false,
                CaduxCallCoordinator.hasOngoingCall()
                    || callOnlyLockScreen
                    || "accept".equals(callActionFromIntent(getIntent())),
                versionCode,
                promptedVersion
            ) || fullScreenPermissionDialogShowing) {
            return;
        }

        // Persist before displaying: choosing Not now must not trigger a prompt on every resume.
        preferences.edit().putInt(CALL_PERMISSION_PROMPT_VERSION, versionCode).apply();
        fullScreenPermissionDialogShowing = true;
        new AlertDialog.Builder(this)
            .setTitle("Enable full-screen incoming calls?")
            .setMessage("Allow Cadux to show incoming calls full-screen when your phone is locked. You can change this later in Settings → Notifications.")
            .setPositiveButton("Enable Now", (dialog, which) -> openFullScreenIntentSettings())
            .setNegativeButton("Not now", (dialog, which) -> dialog.dismiss())
            .setOnDismissListener(dialog -> fullScreenPermissionDialogShowing = false)
            .show();
    }

    private void openFullScreenIntentSettings() {
        try {
            Intent intent = new Intent(
                Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
                Uri.parse("package:" + getPackageName())
            );
            startActivity(intent);
        } catch (Exception unsupported) {
            try {
                startActivity(new Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + getPackageName())
                ));
            } catch (Exception ignored) {
                Log.w(TAG, "No compatible Android settings screen is available for full-screen call access.");
            }
        }
    }

    private int getAppVersionCode() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            return Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                ? (int) info.getLongVersionCode()
                : info.versionCode;
        } catch (Exception error) {
            Log.e(TAG, "Could not read the installed Cadux version for the call permission prompt.", error);
            return 0;
        }
    }

    private void handleLaunchIntent(Intent intent) {
        if (intent == null || bridge == null) return;
        Uri data = intent.getData();
        String host = data != null && "cadux".equals(data.getScheme()) ? data.getHost() : "";

        if (CaduxCallCoordinator.ACTION_OPEN_CALL.equals(intent.getAction())
            || intent.hasExtra(CaduxCallCoordinator.EXTRA_CALL_ID)) {
            String callId = intent.getStringExtra(CaduxCallCoordinator.EXTRA_CALL_ID);
            String conversationId = intent.getStringExtra(CaduxCallCoordinator.EXTRA_CONVERSATION_ID);
            String action = intent.getStringExtra(CaduxCallCoordinator.EXTRA_CALL_ACTION);
            handleCallAction(intent, callId, conversationId, action);
            return;
        }

        if ("open-chat".equals(host)) {
            String conversationId = data.getLastPathSegment();
            boolean focusComposer = "1".equals(data.getQueryParameter("focusComposer"));
            if (isSafeConversationId(conversationId)) {
                requestDismissKeyguardIfLocked(
                    () -> queueAndDispatchOpenChat(conversationId, focusComposer)
                );
            }
            return;
        }
        if ("open-call".equals(host)) {
            String callId = data.getLastPathSegment();
            handleCallAction(
                intent,
                callId,
                data.getQueryParameter("conversationId"),
                data.getQueryParameter("action")
            );
            return;
        }
        if (data == null || !"cadux".equals(data.getScheme())) return;
        if ("drive-auth-complete".equals(host) || "drive-auth-cancel".equals(host)) {
            PluginHandle driveHandle = bridge.getPlugin("CaduxDrive");
            if (driveHandle != null && driveHandle.getInstance() instanceof CaduxDrivePlugin drivePlugin) {
                drivePlugin.handleAuthDeepLink(data);
            }
            return;
        }
        PluginHandle handle = bridge.getPlugin("CaduxAuth");
        if (handle != null && handle.getInstance() instanceof CaduxAuthPlugin authPlugin) {
            authPlugin.handleAuthDeepLink(data);
        }
    }

    private static boolean isSafeCallId(String value) {
        return value != null && value.matches("^[A-Za-z0-9_-]{8,96}$");
    }

    private static boolean isSafeConversationId(String value) {
        return value != null && value.matches("^[A-Za-z0-9_-]{8,128}$");
    }

    private void handleCallAction(Intent intent, String callId, String conversationId, String requestedAction) {
        if (!isSafeCallId(callId)) return;
        String safeAction = requestedAction == null || requestedAction.trim().isEmpty() ? "view" : requestedAction.trim();
        if (!("view".equals(safeAction)
            || "accept".equals(safeAction)
            || "message".equals(safeAction)
            || "reject".equals(safeAction)
            || "focus".equals(safeAction))) return;
        String safeConvId = isSafeConversationId(conversationId) ? conversationId : "";
        boolean fromIncomingUi = intent.getBooleanExtra(CaduxCallsPlugin.EXTRA_FROM_INCOMING_UI, false);
        String handoffToken = intent.getStringExtra(CaduxCallCoordinator.EXTRA_HANDOFF_TOKEN);
        String internalSecret = intent.getStringExtra(CaduxCallCoordinator.EXTRA_INTERNAL_INTENT_SECRET);

        boolean handoffValid = false;
        boolean internalSecretValid = false;
        boolean claimAcquired = false;
        boolean actionIntent = "accept".equals(safeAction) || "message".equals(safeAction) || "reject".equals(safeAction);
        if ("focus".equals(safeAction)) {
            internalSecretValid = CaduxCallCoordinator.isValidInternalIntentSecret(this, internalSecret);
        } else if (actionIntent) {
            if (fromIncomingUi) {
                handoffValid = CaduxCallCoordinator.consumeIncomingUiHandoff(this, callId, safeAction, handoffToken);
            } else {
                internalSecretValid = CaduxCallCoordinator.isValidInternalIntentSecret(this, internalSecret);
                if (internalSecretValid) {
                    claimAcquired = CaduxCallCoordinator.tryClaimCallAction(this, callId, safeAction);
                }
            }
        }

        CaduxCallCoordinator.MainCallDispatchDecision decision = CaduxCallCoordinator.resolveMainCallDispatch(
            callId, safeAction, fromIncomingUi, handoffValid, internalSecretValid, claimAcquired
        );
        if (!decision.shouldDispatch) return;
        if ("focus".equals(decision.action)) {
            ensureMessagingAppRouteLoaded();
            try {
                JSONObject focusPayload = new JSONObject();
                focusPayload.put("callId", callId);
                focusPayload.put("action", "focus");
                focusPayload.put("conversationId", safeConvId);
                if (webViewPageReady && isMessagingAppCurrentPage() && CaduxCallsPlugin.isPluginLoaded()) {
                    CaduxCallsPlugin.notifyActiveCallActionIfLoaded(callId, "focus", safeConvId);
                } else {
                    pendingActiveCallActionJson = focusPayload.toString();
                }
            } catch (Exception error) {
                Log.w(TAG, "Could not queue the active call focus action.", error);
            }
            return;
        }

        if (decision.shouldDismissIncomingUi) CaduxCallCoordinator.dismissIncomingCallUi(this, callId);
        if (decision.shouldRejectInBackground) CaduxCallCoordinator.rejectCallInBackground(this, callId);
        if ("accept".equals(decision.action) && isKeyguardLockedCompat()) {
            setCallOnlyLockScreen(true);
        }

        final String callerNameExtra = firstNonEmptyExtra(
            intent,
            CaduxCallCoordinator.EXTRA_CALLER_NAME,
            IncomingCallActivity.EXTRA_CALLER_NAME
        );
        final String callerEmojiExtra = firstNonEmptyExtra(
            intent,
            CaduxCallCoordinator.EXTRA_CALLER_AVATAR_EMOJI,
            IncomingCallActivity.EXTRA_CALLER_AVATAR_EMOJI
        );
        final String callerAvatarUrlExtra = CaduxCallCoordinator.sanitizeCallerAvatarUrl(
            firstNonEmptyExtra(
                intent,
                CaduxCallCoordinator.EXTRA_CALLER_AVATAR_URL,
                IncomingCallActivity.EXTRA_CALLER_AVATAR_URL
            )
        );

        Runnable dispatch = () -> dispatchCallActionToWebView(
            callId,
            safeConvId,
            decision.action,
            callerNameExtra,
            callerEmojiExtra,
            callerAvatarUrlExtra
        );
        if ("message".equals(decision.action)) {
            // A message action is private. Do not navigate or dispatch its conversation until
            // Keyguard confirms that the user authenticated successfully.
            requestDismissKeyguardIfLocked(dispatch);
        } else {
            dispatch.run();
        }
    }

    private static String firstNonEmptyExtra(Intent intent, String primaryKey, String secondaryKey) {
        if (intent == null) return "";
        String primary = intent.getStringExtra(primaryKey);
        if (primary != null && !primary.trim().isEmpty()) {
            return primary.trim();
        }
        String secondary = intent.getStringExtra(secondaryKey);
        return secondary != null ? secondary.trim() : "";
    }

    private void dispatchCallActionToWebView(
        String callId,
        String conversationId,
        String action,
        String callerName,
        String callerAvatarEmoji,
        String callerAvatarUrl
    ) {
        if ("accept".equals(action) || "message".equals(action)) {
            ensureMessagingAppRouteLoaded();
        }
        if ("message".equals(action) && !conversationId.isEmpty()) {
            queueAndDispatchOpenChat(conversationId, true);
        }
        try {
            JSONObject payload = new JSONObject();
            payload.put("callId", callId);
            payload.put("action", action);
            payload.put("conversationId", conversationId);
            payload.put("lockScreenOnly", callOnlyLockScreen && isKeyguardLockedCompat());
            if (callerName != null && !callerName.isEmpty()) {
                payload.put("callerName", callerName);
            }
            if (callerAvatarEmoji != null && !callerAvatarEmoji.isEmpty()) {
                payload.put("callerAvatarEmoji", callerAvatarEmoji);
            }
            if (callerAvatarUrl != null && !callerAvatarUrl.isEmpty()) {
                payload.put("callerAvatarUrl", callerAvatarUrl);
            }
            String serialized = payload.toString();
            synchronized (this) {
                pendingOpenCallPayloadJson = serialized;
            }
            dispatchOpenCallToWebView(serialized);
        } catch (Exception error) {
            Log.e(TAG, "Could not serialize the incoming-call handoff.", error);
        }
    }

    private void queueAndDispatchOpenChat(String conversationId, boolean focusComposer) {
        ensureMessagingAppRouteLoaded();
        synchronized (this) {
            pendingOpenChatId = conversationId;
            pendingOpenChatFocusComposer = focusComposer;
        }
        dispatchOpenChatToWebView(conversationId, focusComposer);
    }

    synchronized JSONObject consumePendingCallActionPayload() {
        String raw = pendingOpenCallPayloadJson;
        pendingOpenCallPayloadJson = null;
        if (raw == null || raw.isEmpty()) {
            return null;
        }
        try {
            JSONObject obj = new JSONObject(raw);
            if ("message".equals(obj.optString("action", ""))) {
                String convId = obj.optString("conversationId", "");
                if (convId.equals(pendingOpenChatId)) {
                    pendingOpenChatId = null;
                    pendingOpenChatFocusComposer = false;
                }
            }
            return obj;
        } catch (Exception ignored) {
            return null;
        }
    }

    private void requestDismissKeyguardIfLocked(Runnable afterAuthentication) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && isKeyguardLockedCompat()) {
            try {
                KeyguardManager manager = getSystemService(KeyguardManager.class);
                if (manager == null) return;
                manager.requestDismissKeyguard(this, new KeyguardManager.KeyguardDismissCallback() {
                    @Override
                    public void onDismissSucceeded() {
                        if (afterAuthentication != null && !isFinishing() && !isDestroyed()) afterAuthentication.run();
                    }

                    @Override
                    public void onDismissError() {
                        Log.w(TAG, "Keyguard authentication could not be started; private message navigation was withheld.");
                    }

                    @Override
                    public void onDismissCancelled() {
                        Log.i(TAG, "Keyguard authentication was cancelled; private message navigation was withheld.");
                    }
                });
                return;
            } catch (Exception error) {
                Log.w(TAG, "Could not request Keyguard authentication; private message navigation was withheld.", error);
                return;
            }
        }
        if (afterAuthentication != null) afterAuthentication.run();
    }

    private void dispatchOpenChatToWebView(String conversationId, boolean focusComposer) {
        if (!webViewPageReady || bridge == null || bridge.getWebView() == null
            || !isMessagingAppCurrentPage()
            || conversationId == null || conversationId.isEmpty()) return;
        String safeId = org.json.JSONObject.quote(conversationId);
        WebView webView = bridge.getWebView();
        webView.post(() -> {
            if (bridge == null || bridge.getWebView() == null || isFinishing() || isDestroyed()) return;
            String script = "window.__caduxPendingChatId=" + safeId + ";"
                + (focusComposer ? "window.__caduxFocusComposerChatId=" + safeId + ";" : "")
                + "window.dispatchEvent(new CustomEvent('cadux:open-chat',{detail:{conversationId:" + safeId + ",focusComposer:" + focusComposer + "}}));";
            bridge.getWebView().evaluateJavascript(script, null);
        });
    }

    private void dispatchOpenCallToWebView(String payloadJson) {
        if (!webViewPageReady || bridge == null || bridge.getWebView() == null
            || !isMessagingAppCurrentPage()
            || payloadJson == null || payloadJson.isEmpty()) return;
        WebView webView = bridge.getWebView();
        webView.post(() -> {
            if (bridge == null || bridge.getWebView() == null || isFinishing() || isDestroyed()) return;
            String callMode = callOnlyLockScreen && isKeyguardLockedCompat() ? "true" : "false";
            String className = JSONObject.quote(LOCK_CALL_ONLY_CLASS);
            bridge.getWebView().evaluateJavascript(
                "window.__caduxCallLockScreenOnly=" + callMode + ";"
                    + "if(document.body)document.body.classList.toggle(" + className + "," + callMode + ");"
                    + "window.__caduxPendingCallIntent=" + payloadJson + ";"
                    + "window.dispatchEvent(new CustomEvent('cadux:lock-call-mode',{detail:{active:" + callMode + "}}));"
                    + "window.dispatchEvent(new CustomEvent('cadux:open-call',{detail:" + payloadJson + "}));",
                null
            );
        });
    }

    private void resolvePendingWebRtcPermissionRequest() {
        PermissionRequest request = pendingWebRtcPermissionRequest;
        pendingWebRtcPermissionRequest = null;
        if (request == null) return;
        List<String> granted = new ArrayList<>();
        for (String resource : request.getResources()) {
            if (
                PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)
                && ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
            ) {
                granted.add(resource);
            } else if (
                PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)
                && ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
            ) {
                granted.add(resource);
            }
        }
        if (granted.isEmpty()) {
            request.deny();
        } else {
            request.grant(granted.toArray(new String[0]));
        }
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
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            webView.setDefaultFocusHighlightEnabled(false);
        }
        if (isDebuggableApp()) {
            settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        }

        bridge.setWebViewClient(new CaduxWebViewClient(bridge));
        webView.setWebChromeClient(new CaduxWebChromeClient(bridge));
    }

    private void configureBackHandler() {
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (isCallOnlyLockScreen()) {
                    // Back must not reveal the authenticated app while the device is locked.
                    return;
                }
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

    private boolean isDebuggableApp() {
        return (getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    private boolean isCapacitorAssetOrigin(Uri uri) {
        if (uri == null) return false;
        String host = uri.getHost();
        return "https".equalsIgnoreCase(uri.getScheme())
            && ("localhost".equalsIgnoreCase(host) || "127.0.0.1".equals(host))
            && uri.getPort() == -1;
    }

    private static boolean isPrivateLanIpv4(String host) {
        if (host == null || !host.matches("^\\d{1,3}(?:\\.\\d{1,3}){3}$")) return false;
        String[] parts = host.split("\\.");
        if (parts.length != 4) return false;
        try {
            int first = Integer.parseInt(parts[0]);
            int second = Integer.parseInt(parts[1]);
            for (String part : parts) {
                int octet = Integer.parseInt(part);
                if (octet < 0 || octet > 255) return false;
            }
            return first == 10
                || (first == 192 && second == 168)
                || (first == 172 && second >= 16 && second <= 31);
        } catch (NumberFormatException ignored) {
            return false;
        }
    }

    private boolean isAppOrigin(Uri uri) {
        if (isCapacitorAssetOrigin(uri)) return true;
        if (!isDebuggableApp() || uri == null) return false;
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) return false;
        return "localhost".equalsIgnoreCase(host)
            || "127.0.0.1".equals(host)
            || isPrivateLanIpv4(host);
    }

    private boolean isMessagingAppUrl(Uri uri) {
        if (!isCapacitorAssetOrigin(uri)) return false;
        String path = uri.getPath();
        return path != null && ("/app".equals(path) || path.startsWith("/app/"));
    }

    private boolean isRecoveryPageUrl(Uri uri) {
        return isCapacitorAssetOrigin(uri) && "/call-recovery.html".equals(uri.getPath());
    }

    private boolean isMessagingAppCurrentPage() {
        if (bridge == null || bridge.getWebView() == null) return false;
        String currentUrl = bridge.getWebView().getUrl();
        return currentUrl != null && isMessagingAppUrl(Uri.parse(currentUrl));
    }

    private void ensureMessagingAppRouteLoaded() {
        if (bridge == null || bridge.getWebView() == null || isFinishing() || isDestroyed()) return;
        WebView webView = bridge.getWebView();
        Uri current = null;
        try {
            if (webView.getUrl() != null) current = Uri.parse(webView.getUrl());
        } catch (Exception ignored) {
        }
        if (isMessagingAppUrl(current)) return;
        webViewPageReady = false;
        String localUrl = bridge.getLocalUrl();
        String baseUrl = localUrl.endsWith("/") ? localUrl : localUrl + "/";
        Log.i(TAG, "Loading packaged Cadux app route for call handling: " + baseUrl + "app/chat");
        webView.loadUrl(baseUrl + "app/chat");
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
        popupSettings.setJavaScriptCanOpenWindowsAutomatically(true);
        if (isDebuggableApp()) {
            popupSettings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        }
        popupWebView.setBackgroundColor(bgColor);
        popupWebView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onCloseWindow(WebView window) {
                dialog.dismiss();
            }
        });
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
            if (isCapacitorAssetOrigin(url) && request.isForMainFrame()) {
                String path = url.getPath();
                if (path != null && !path.isEmpty() && !"/".equals(path) && !"/index.html".equals(path)) {
                    String lastSegment = url.getLastPathSegment();
                    if (lastSegment == null || !lastSegment.contains(".")) {
                        Uri appIndexUri = url.buildUpon().path("/index.html").build();
                        return super.shouldInterceptRequest(view, new RewrittenWebResourceRequest(request, appIndexUri));
                    }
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
            Uri finishedUri = url != null ? Uri.parse(url) : null;
            if (bridge != null && view == bridge.getWebView() && url != null && isAppOrigin(Uri.parse(url))) {
                hideWebViewRecovery();
            }
            if (
                bridge != null
                && !isFinishing()
                && !isDestroyed()
                && view == bridge.getWebView()
                && url != null
                && isAppOrigin(Uri.parse(url))
            ) {
                webViewPageReady = true;
                boolean messagingPage = isMessagingAppUrl(finishedUri);
                boolean recoveryPage = isRecoveryPageUrl(finishedUri);
                if (callOnlyLockScreen && isKeyguardLockedCompat() && messagingPage) {
                    applyCallOnlyMask(view, true);
                } else if (callOnlyLockScreen && isKeyguardLockedCompat() && !recoveryPage) {
                    // Never show the marketing website over Keyguard while redirecting a cold
                    // call launch into the messaging route.
                    view.setVisibility(View.INVISIBLE);
                } else {
                    view.setVisibility(View.VISIBLE);
                }
                if (messagingPage && pendingOpenChatId != null) {
                    String chatId = pendingOpenChatId;
                    boolean focusComposer = pendingOpenChatFocusComposer;
                    pendingOpenChatId = null;
                    pendingOpenChatFocusComposer = false;
                    dispatchOpenChatToWebView(chatId, focusComposer);
                }
                String pendingCallPayload;
                synchronized (MainActivity.this) {
                    pendingCallPayload = pendingOpenCallPayloadJson;
                }
                if (messagingPage && pendingCallPayload != null) {
                    dispatchOpenCallToWebView(pendingCallPayload);
                }
                if (messagingPage && pendingActiveCallActionJson != null) {
                    String activeJson = pendingActiveCallActionJson;
                    pendingActiveCallActionJson = null;
                    try {
                        JSONObject obj = new JSONObject(activeJson);
                        CaduxCallsPlugin.notifyActiveCallActionIfLoaded(
                            obj.optString("callId", ""),
                            obj.optString("action", "focus"),
                            obj.optString("conversationId", "")
                        );
                    } catch (Exception ignored) {
                    }
                }
            }
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            super.onReceivedError(view, request, error);
            boolean mainFrame = request != null && request.isForMainFrame();
            int errorCode = error == null ? 0 : error.getErrorCode();
            String description = error == null ? "Unknown WebView load error" : String.valueOf(error.getDescription());
            String failingUrl = request == null ? "" : request.getUrl().toString();
            logWebViewFailure("load", errorCode, description, failingUrl, mainFrame);
            if (mainFrame && bridge != null && view == bridge.getWebView()) {
                showWebViewRecovery(errorCode, description, failingUrl, true);
            }
        }

        @SuppressWarnings("deprecation")
        @Override
        public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
            super.onReceivedError(view, errorCode, description, failingUrl);
            logWebViewFailure("load", errorCode, description, failingUrl, true);
            if (bridge != null && view == bridge.getWebView()) {
                showWebViewRecovery(errorCode, description, failingUrl, true);
            }
        }

        @Override
        public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
            super.onReceivedHttpError(view, request, response);
            boolean mainFrame = request != null && request.isForMainFrame();
            int statusCode = response == null ? 0 : response.getStatusCode();
            String description = response == null ? "HTTP response error" : response.getReasonPhrase();
            String failingUrl = request == null ? "" : request.getUrl().toString();
            logWebViewFailure("HTTP", statusCode, description, failingUrl, mainFrame);
            if (mainFrame && bridge != null && view == bridge.getWebView()) {
                showWebViewRecovery(statusCode, "HTTP " + statusCode + " " + description, failingUrl, true);
            }
        }

        @Override
        public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
            boolean handledByPlugins = super.onRenderProcessGone(view, detail);
            if (bridge == null || view != bridge.getWebView()) return handledByPlugins;
            boolean crashed = detail != null && detail.didCrash();
            int priority = detail == null ? -1 : detail.rendererPriorityAtExit();
            String description = "WebView renderer " + (crashed ? "crashed" : "was terminated by the system")
                + " (priority at exit: " + priority + ").";
            Log.e("CaduxWebView", description + " url=" + view.getUrl());
            showWebViewRecovery(0, description, view.getUrl(), true);
            webRendererGone = true;
            return true;
        }
    }

    private void logWebViewFailure(String kind, int code, String description, String url, boolean mainFrame) {
        String details = kind + " failure code=" + code
            + " description=" + String.valueOf(description)
            + " mainFrame=" + mainFrame
            + " url=" + String.valueOf(url);
        if (isDebuggableApp() || mainFrame) {
            Log.e("CaduxWebView", details);
        }
    }

    private void showWebViewRecovery(int code, String description, String url, boolean mainFrame) {
        runOnUiThread(() -> {
            if (isFinishing() || isDestroyed()) return;
            ViewGroup content = findViewById(android.R.id.content);
            if (content == null) return;
            if (webRecoveryOverlay == null) {
                webRecoveryOverlay = new FrameLayout(this);
                webRecoveryOverlay.setBackgroundColor(isLightTheme ? LIGHT_BG : DARK_BG);
                ScrollView recoveryScroll = new ScrollView(this);
                recoveryScroll.setFillViewport(true);
                LinearLayout panel = new LinearLayout(this);
                panel.setOrientation(LinearLayout.VERTICAL);
                panel.setGravity(Gravity.CENTER_HORIZONTAL);
                int horizontalPadding = Math.round(24 * getResources().getDisplayMetrics().density);
                int verticalPadding = Math.round(28 * getResources().getDisplayMetrics().density);
                panel.setPadding(horizontalPadding, verticalPadding, horizontalPadding, verticalPadding);

                TextView title = new TextView(this);
                title.setText("Cadux could not open");
                title.setTextColor(isLightTheme ? LIGHT_TEXT : DARK_TEXT);
                title.setTextSize(24);
                title.setGravity(Gravity.CENTER);
                panel.addView(title, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ));

                TextView message = new TextView(this);
                message.setText("Your installed app is still available. Retry the packaged app or view the load diagnostics below.");
                message.setTextColor(isLightTheme ? LIGHT_TEXT : DARK_TEXT);
                message.setTextSize(15);
                message.setGravity(Gravity.CENTER);
                LinearLayout.LayoutParams messageParams = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                );
                messageParams.topMargin = Math.round(12 * getResources().getDisplayMetrics().density);
                panel.addView(message, messageParams);

                Button retry = new Button(this);
                retry.setText("Retry loading");
                retry.setOnClickListener(v -> retryWebView());
                LinearLayout.LayoutParams buttonParams = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                );
                buttonParams.topMargin = Math.round(24 * getResources().getDisplayMetrics().density);
                panel.addView(retry, buttonParams);

                Button recover = new Button(this);
                recover.setText("Reload packaged CADUX");
                recover.setOnClickListener(v -> recoverPackagedWebApp());
                panel.addView(recover, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ));

                Button toggleDetails = new Button(this);
                toggleDetails.setText("Show error details");
                panel.addView(toggleDetails, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ));

                ScrollView detailsScroll = new ScrollView(this);
                webRecoveryDetails = new TextView(this);
                webRecoveryDetails.setTextColor(isLightTheme ? LIGHT_TEXT : DARK_TEXT);
                webRecoveryDetails.setTextSize(12);
                webRecoveryDetails.setTextIsSelectable(true);
                int detailsPadding = Math.round(12 * getResources().getDisplayMetrics().density);
                webRecoveryDetails.setPadding(detailsPadding, detailsPadding, detailsPadding, detailsPadding);
                detailsScroll.addView(webRecoveryDetails);
                detailsScroll.setVisibility(View.GONE);
                toggleDetails.setOnClickListener(v -> {
                    boolean show = detailsScroll.getVisibility() != View.VISIBLE;
                    detailsScroll.setVisibility(show ? View.VISIBLE : View.GONE);
                    toggleDetails.setText(show ? "Hide error details" : "Show error details");
                });
                LinearLayout.LayoutParams detailsParams = new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    Math.round(140 * getResources().getDisplayMetrics().density)
                );
                panel.addView(detailsScroll, detailsParams);

                recoveryScroll.addView(panel);
                FrameLayout.LayoutParams panelParams = new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
                );
                webRecoveryOverlay.addView(recoveryScroll, panelParams);
                content.addView(webRecoveryOverlay, new ViewGroup.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT
                ));
            }
            String safeUrl = url == null ? "(unavailable)" : url;
            webRecoveryDetails.setText(
                "Error code: " + code
                    + "\nDescription: " + String.valueOf(description)
                    + "\nFailing URL: " + safeUrl
                    + "\nMain document: " + (mainFrame ? "yes" : "no")
            );
            webRecoveryOverlay.setVisibility(View.VISIBLE);
            webRecoveryOverlay.bringToFront();
        });
    }

    private void retryWebView() {
        if (webRendererGone) {
            recreate();
            return;
        }
        if (bridge != null) bridge.reload();
    }

    private void recoverPackagedWebApp() {
        if (webRendererGone) {
            recreate();
            return;
        }
        if (bridge != null) {
            bridge.setServerAssetPath("public");
        }
    }

    private void hideWebViewRecovery() {
        webRendererGone = false;
        if (webRecoveryOverlay != null) {
            webRecoveryOverlay.setVisibility(View.GONE);
        }
    }

    private class CaduxWebChromeClient extends BridgeWebChromeClient {

        CaduxWebChromeClient(Bridge bridge) {
            super(bridge);
        }

        @Override
        public void onPermissionRequest(PermissionRequest request) {
            if (request == null || !isCapacitorAssetOrigin(request.getOrigin())) {
                if (request != null) request.deny();
                return;
            }
            List<String> missingAndroidPermissions = new ArrayList<>();
            List<String> requestedResources = new ArrayList<>();
            for (String resource : request.getResources()) {
                if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource)) {
                    requestedResources.add(resource);
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                        missingAndroidPermissions.add(Manifest.permission.RECORD_AUDIO);
                    }
                } else if (PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(resource)) {
                    requestedResources.add(resource);
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                        missingAndroidPermissions.add(Manifest.permission.CAMERA);
                    }
                }
            }
            if (requestedResources.isEmpty()) {
                request.deny();
                return;
            }
            if (missingAndroidPermissions.isEmpty()) {
                runOnUiThread(() -> request.grant(requestedResources.toArray(new String[0])));
                return;
            }
            runOnUiThread(() -> {
                if (pendingWebRtcPermissionRequest != null) {
                    pendingWebRtcPermissionRequest.deny();
                }
                pendingWebRtcPermissionRequest = request;
                if (webRtcPermissionLauncher != null) {
                    webRtcPermissionLauncher.launch(missingAndroidPermissions.toArray(new String[0]));
                } else {
                    pendingWebRtcPermissionRequest = null;
                    request.deny();
                }
            });
        }

        @Override
        public void onPermissionRequestCanceled(PermissionRequest request) {
            super.onPermissionRequestCanceled(request);
            if (pendingWebRtcPermissionRequest == request) {
                pendingWebRtcPermissionRequest = null;
            }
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
