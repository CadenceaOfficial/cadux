package com.cadenceaofficial.cadux;

import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import androidx.browser.customtabs.CustomTabColorSchemeParams;
import androidx.browser.customtabs.CustomTabsClient;
import androidx.browser.customtabs.CustomTabsIntent;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import org.json.JSONObject;

@CapacitorPlugin(name = "CaduxAuth")
public class CaduxAuthPlugin extends Plugin {

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private LoopbackAuthServer activeServer;
    private PluginCall pendingCall;
    private Runnable pendingResumeCheck;

    @PluginMethod
    public void signInWithGoogle(PluginCall call) {
        String apiKey = call.getString("apiKey", "");
        String authDomain = call.getString("authDomain", "");
        String projectId = call.getString("projectId", "");
        String appId = call.getString("appId", "");
        String messagingSenderId = call.getString("messagingSenderId", "");
        String theme = "light".equals(call.getString("theme", "dark")) ? "light" : "dark";

        if (apiKey.isEmpty() || authDomain.isEmpty() || projectId.isEmpty() || appId.isEmpty() || messagingSenderId.isEmpty()) {
            call.reject("Missing Firebase configuration for Android Google sign-in.");
            return;
        }

        cancelPendingCall("auth/popup-closed-by-user");

        try {
            JSONObject config = new JSONObject();
            config.put("apiKey", apiKey);
            config.put("authDomain", authDomain);
            config.put("projectId", projectId);
            config.put("appId", appId);
            config.put("messagingSenderId", messagingSenderId);
            config.put("theme", theme);

            LoopbackAuthServer server = new LoopbackAuthServer(
                getContext(),
                config.toString(),
                (idToken, accessToken) -> mainHandler.post(() -> {
                    // Wait for deep link or resume to bring MainActivity back, or keep stored result ready.
                })
            );
            activeServer = server;
            pendingCall = call;

            Uri launchUri = Uri.parse("http://localhost:" + server.getPort() + "/auth-bridge.html")
                .buildUpon()
                .appendQueryParameter("state", server.getState())
                .appendQueryParameter("theme", theme)
                .build();

            openCustomTab(launchUri, "light".equals(theme));
        } catch (Exception error) {
            stopServer();
            pendingCall = null;
            call.reject("Could not open Google sign-in in browser.", error);
        }
    }

    public void handleAuthDeepLink(Uri data) {
        if (data == null || !"cadux".equals(data.getScheme())) return;
        String host = data.getHost();
        String state = data.getQueryParameter("state");

        if ("auth-complete".equals(host)) {
            if (activeServer != null && activeServer.matchesState(state) && activeServer.hasResult()) {
                resolvePendingWithTokens(activeServer.getIdToken(), activeServer.getAccessToken());
            }
        } else if ("auth-cancel".equals(host)) {
            if (activeServer == null || activeServer.matchesState(state)) {
                cancelPendingCall("auth/popup-closed-by-user");
            }
        }
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (pendingCall == null) return;

        cancelPendingResumeCheck();
        pendingResumeCheck = () -> {
            if (pendingCall == null) return;
            if (activeServer != null && activeServer.hasResult()) {
                resolvePendingWithTokens(activeServer.getIdToken(), activeServer.getAccessToken());
            } else {
                cancelPendingCall("auth/popup-closed-by-user");
            }
        };
        mainHandler.postDelayed(pendingResumeCheck, 400);
    }

    @Override
    protected void handleOnDestroy() {
        cancelPendingResumeCheck();
        cancelPendingCall("auth/popup-closed-by-user");
        super.handleOnDestroy();
    }

    private void resolvePendingWithTokens(String idToken, String accessToken) {
        cancelPendingResumeCheck();
        PluginCall call = pendingCall;
        pendingCall = null;
        stopServer();
        if (call == null) return;

        JSObject result = new JSObject();
        if (idToken != null && !idToken.isEmpty()) result.put("idToken", idToken);
        if (accessToken != null && !accessToken.isEmpty()) result.put("accessToken", accessToken);
        call.resolve(result);
    }

    private void cancelPendingCall(String code) {
        cancelPendingResumeCheck();
        PluginCall call = pendingCall;
        pendingCall = null;
        stopServer();
        if (call != null) {
            call.reject("The Google sign-in window was closed before sign-in finished.", code);
        }
    }

    private void cancelPendingResumeCheck() {
        if (pendingResumeCheck != null) {
            mainHandler.removeCallbacks(pendingResumeCheck);
            pendingResumeCheck = null;
        }
    }

    private void stopServer() {
        if (activeServer != null) {
            activeServer.stop();
            activeServer = null;
        }
    }

    private void openCustomTab(Uri uri, boolean isLightTheme) {
        int toolbarColor = Color.parseColor(isLightTheme ? "#FBF8F6" : "#0C0C0C");
        CustomTabColorSchemeParams colorParams = new CustomTabColorSchemeParams.Builder()
            .setToolbarColor(toolbarColor)
            .build();

        CustomTabsIntent customTabsIntent = new CustomTabsIntent.Builder()
            .setDefaultColorSchemeParams(colorParams)
            .setShowTitle(true)
            .build();

        String customTabPackage = CustomTabsClient.getPackageName(getContext(), null);
        if (customTabPackage != null) {
            customTabsIntent.intent.setPackage(customTabPackage);
            customTabsIntent.launchUrl(getActivity(), uri);
            return;
        }

        Intent browserIntent = new Intent(Intent.ACTION_VIEW, uri);
        browserIntent.addCategory(Intent.CATEGORY_BROWSABLE);
        getActivity().startActivity(browserIntent);
    }
}
