package com.cadenceaofficial.cadux;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import androidx.browser.customtabs.CustomTabColorSchemeParams;
import androidx.browser.customtabs.CustomTabsClient;
import androidx.browser.customtabs.CustomTabsIntent;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONObject;

@CapacitorPlugin(name = "CaduxDrive")
public class CaduxDrivePlugin extends Plugin {

    static final String PREFS_NAME = "cadux_drive_backup_v1";
    private static final String KEYSTORE_ALIAS = "cadux_drive_oauth_aes";
    private static final String WORK_PREFIX = "cadux_drive_backup_";

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService executor = Executors.newCachedThreadPool();

    private ServerSocket activeSocket;
    private PluginCall pendingConnectCall;
    private String pendingUid = "";
    private String pendingClientId = "";
    private String pendingState = "";
    private String pendingVerifier = "";
    private String pendingRedirectUri = "";
    private Runnable pendingResumeCheck;
    private volatile boolean oauthCompleted = false;

    @PluginMethod
    public void connectGoogleDrive(PluginCall call) {
        String clientId = call.getString("clientId", "").trim();
        String scope = call.getString("scope", "https://www.googleapis.com/auth/drive.file openid email profile");
        String theme = "light".equals(call.getString("theme", "dark")) ? "light" : "dark";
        String uid = call.getString("caduxUid", "").trim();

        if (clientId.isEmpty() || uid.isEmpty()) {
            call.reject("Missing Google Drive OAuth client ID or Cadux user ID.");
            return;
        }

        cancelPendingConnect("Google Drive authorization was superseded.");

        try {
            byte[] stateBytes = new byte[24];
            byte[] verifierBytes = new byte[32];
            SecureRandom rng = new SecureRandom();
            rng.nextBytes(stateBytes);
            rng.nextBytes(verifierBytes);

            pendingState = toHex(stateBytes);
            pendingVerifier = base64Url(verifierBytes);
            String challenge = base64Url(MessageDigest.getInstance("SHA-256").digest(pendingVerifier.getBytes(StandardCharsets.US_ASCII)));
            pendingUid = uid;
            pendingClientId = clientId;
            pendingConnectCall = call;
            oauthCompleted = false;

            ServerSocket server = new ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"));
            activeSocket = server;
            pendingRedirectUri = "http://127.0.0.1:" + server.getLocalPort() + "/oauth-callback";
            startLoopbackListener(server);

            Uri authUri = Uri.parse("https://accounts.google.com/o/oauth2/v2/auth")
                .buildUpon()
                .appendQueryParameter("client_id", clientId)
                .appendQueryParameter("redirect_uri", pendingRedirectUri)
                .appendQueryParameter("response_type", "code")
                .appendQueryParameter("scope", scope)
                .appendQueryParameter("state", pendingState)
                .appendQueryParameter("code_challenge", challenge)
                .appendQueryParameter("code_challenge_method", "S256")
                .appendQueryParameter("access_type", "offline")
                .appendQueryParameter("prompt", "consent select_account")
                .appendQueryParameter("include_granted_scopes", "false")
                .build();

            openCustomTab(authUri, "light".equals(theme));
        } catch (Exception error) {
            closeSocket();
            pendingConnectCall = null;
            call.reject("Could not start Google Drive authorization.", error);
        }
    }

    @PluginMethod
    public void getGoogleDriveStatus(PluginCall call) {
        String uid = call.getString("caduxUid", "").trim();
        String clientIdOverride = call.getString("clientId", "").trim();
        Context context = getContext();
        if (context == null || uid.isEmpty()) {
            JSObject empty = new JSObject();
            empty.put("connected", false);
            call.resolve(empty);
            return;
        }
        executor.execute(() -> {
            JSObject status = resolveDriveStatus(context.getApplicationContext(), uid, clientIdOverride);
            call.resolve(status);
        });
    }

    @PluginMethod
    public void disconnectGoogleDrive(PluginCall call) {
        String uid = call.getString("caduxUid", "").trim();
        Context context = getContext();
        if (context != null && !uid.isEmpty()) {
            cancelScheduleForUid(context.getApplicationContext(), uid);
            SharedPreferences prefs = context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            String tokenToRevoke = readDecrypted(prefs, uidKey(uid, "refresh_token"));
            if (tokenToRevoke.isEmpty()) {
                tokenToRevoke = readDecrypted(prefs, uidKey(uid, "access_token"));
            }
            clearDriveCredsForUid(prefs, uid);
            final String revokeValue = tokenToRevoke;
            if (!revokeValue.isEmpty()) {
                executor.execute(() -> revokeTokenBestEffort(revokeValue));
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void syncBackupSchedule(PluginCall call) {
        String uid = call.getString("caduxUid", "").trim();
        Context context = getContext();
        if (context == null || uid.isEmpty()) {
            call.resolve();
            return;
        }
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        long nextRunAtMs = call.getLong("nextRunAtMs", 0L);
        String frequency = call.getString("frequency", "daily");
        int hour = call.getInt("hour", 2);
        int minute = call.getInt("minute", 0);
        int weekday = call.getInt("weekday", 0);
        int dayOfMonth = call.getInt("dayOfMonth", 1);
        int month = call.getInt("month", 1);
        String timezone = call.getString("timezone", "UTC");
        boolean autoArchive = Boolean.TRUE.equals(call.getBoolean("autoArchiveEnabled", false));

        SharedPreferences prefs = context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        try {
            JSONObject cfg = new JSONObject();
            cfg.put("enabled", enabled);
            cfg.put("nextRunAtMs", nextRunAtMs);
            cfg.put("frequency", frequency);
            cfg.put("hour", hour);
            cfg.put("minute", minute);
            cfg.put("weekday", weekday);
            cfg.put("dayOfMonth", dayOfMonth);
            cfg.put("month", month);
            cfg.put("timezone", timezone);
            cfg.put("autoArchiveEnabled", autoArchive);
            prefs.edit().putString(uidKey(uid, "schedule"), cfg.toString()).apply();
        } catch (Exception ignored) {
        }

        if (!enabled || nextRunAtMs <= 0L) {
            cancelScheduleForUid(context.getApplicationContext(), uid);
        } else {
            enqueueBackupWork(context.getApplicationContext(), uid, nextRunAtMs);
        }
        call.resolve();
    }

    public void handleAuthDeepLink(Uri data) {
        if (data == null || !"cadux".equals(data.getScheme())) return;
        if ("drive-auth-cancel".equals(data.getHost())) {
            cancelPendingConnect("Google Drive authorization was cancelled.");
        }
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (pendingConnectCall == null) return;
        if (pendingResumeCheck != null) {
            mainHandler.removeCallbacks(pendingResumeCheck);
        }
        pendingResumeCheck = () -> {
            if (pendingConnectCall != null && !oauthCompleted) {
                cancelPendingConnect("Google Drive authorization window closed before completing.");
            }
        };
        mainHandler.postDelayed(pendingResumeCheck, 1200);
    }

    @Override
    protected void handleOnDestroy() {
        if (pendingResumeCheck != null) {
            mainHandler.removeCallbacks(pendingResumeCheck);
        }
        cancelPendingConnect("Activity closed.");
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    private void startLoopbackListener(ServerSocket server) {
        executor.execute(() -> {
            try (Socket client = server.accept()) {
                client.setSoTimeout(10_000);
                BufferedReader reader = new BufferedReader(new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
                String requestLine = reader.readLine();
                if (requestLine == null) return;
                String[] parts = requestLine.split(" ");
                String target = parts.length > 1 ? parts[1] : "/";
                Uri uri = Uri.parse("http://127.0.0.1" + target);

                String code = uri.getQueryParameter("code");
                String returnedState = uri.getQueryParameter("state");
                String oauthError = uri.getQueryParameter("error");

                boolean stateMatches = returnedState != null && MessageDigest.isEqual(
                    pendingState.getBytes(StandardCharsets.UTF_8),
                    returnedState.getBytes(StandardCharsets.UTF_8)
                );

                String html = (!stateMatches || (oauthError != null && !oauthError.isEmpty()) || code == null || code.isEmpty())
                    ? "<!doctype html><html><body style='font-family:sans-serif;padding:24px;background:#0c0c0c;color:#f5f0ec'><h2>Authorization not completed</h2><p>Return to Cadux.</p><script>location.href='cadux://drive-auth-cancel';</script></body></html>"
                    : "<!doctype html><html><body style='font-family:sans-serif;padding:24px;background:#0c0c0c;color:#f5f0ec'><h2>Google Drive connected</h2><p>Returning to Cadux…</p><script>location.href='cadux://drive-auth-complete';</script></body></html>";
                byte[] body = html.getBytes(StandardCharsets.UTF_8);
                OutputStream out = client.getOutputStream();
                String headers = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: "
                    + body.length + "\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n";
                out.write(headers.getBytes(StandardCharsets.UTF_8));
                out.write(body);
                out.flush();

                closeSocket();
                if (!stateMatches) {
                    mainHandler.post(() -> cancelPendingConnect("State mismatch during Google Drive authorization."));
                    return;
                }
                if (oauthError != null && !oauthError.isEmpty()) {
                    mainHandler.post(() -> cancelPendingConnect("Google Drive permission denied."));
                    return;
                }
                if (code == null || code.isEmpty()) {
                    mainHandler.post(() -> cancelPendingConnect("No authorization code returned."));
                    return;
                }
                oauthCompleted = true;
                exchangeCodeForTokens(code);
            } catch (Exception error) {
                closeSocket();
            }
        });
    }

    private void exchangeCodeForTokens(String code) {
        Context context = getContext();
        String uid = pendingUid;
        String clientId = pendingClientId;
        String verifier = pendingVerifier;
        String redirectUri = pendingRedirectUri;
        if (context == null) return;

        try {
            String form = "grant_type=authorization_code"
                + "&code=" + URLEncoder.encode(code, "UTF-8")
                + "&client_id=" + URLEncoder.encode(clientId, "UTF-8")
                + "&code_verifier=" + URLEncoder.encode(verifier, "UTF-8")
                + "&redirect_uri=" + URLEncoder.encode(redirectUri, "UTF-8");

            JSONObject tokenJson = postFormJson("https://oauth2.googleapis.com/token", form);
            String accessToken = tokenJson.optString("access_token", "");
            String refreshToken = tokenJson.optString("refresh_token", "");
            long expiresIn = Math.max(60L, tokenJson.optLong("expires_in", 3600L));
            long expiresAtMs = System.currentTimeMillis() + expiresIn * 1000L;
            if (accessToken.isEmpty()) {
                mainHandler.post(() -> cancelPendingConnect("Google OAuth did not issue a Drive access token."));
                return;
            }

            JSONObject userInfo = fetchUserInfo(accessToken);
            String email = userInfo.optString("email", "");
            String name = userInfo.optString("name", "");

            SharedPreferences prefs = context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            SharedPreferences.Editor editor = prefs.edit();
            editor.putString(uidKey(uid, "client_id"), clientId);
            editor.putString(uidKey(uid, "email"), email);
            editor.putString(uidKey(uid, "name"), name);
            editor.putLong(uidKey(uid, "expires_at"), expiresAtMs);
            editor.putBoolean(uidKey(uid, "needs_reauth"), false);
            writeEncrypted(editor, uidKey(uid, "access_token"), accessToken);
            if (!refreshToken.isEmpty()) {
                writeEncrypted(editor, uidKey(uid, "refresh_token"), refreshToken);
            }
            editor.apply();

            JSObject result = new JSObject();
            result.put("connected", true);
            result.put("accessToken", accessToken);
            result.put("expiresAtMs", expiresAtMs);
            result.put("accountEmail", email);
            result.put("accountName", name);
            result.put("needsReauth", false);

            mainHandler.post(() -> {
                PluginCall call = pendingConnectCall;
                pendingConnectCall = null;
                if (call != null) {
                    call.resolve(result);
                }
            });
        } catch (Exception error) {
            mainHandler.post(() -> cancelPendingConnect("Could not exchange Google Drive authorization code."));
        }
    }

    static JSObject resolveDriveStatus(Context context, String uid, String clientIdOverride) {
        SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        String email = prefs.getString(uidKey(uid, "email"), "");
        String name = prefs.getString(uidKey(uid, "name"), "");
        String savedClientId = prefs.getString(uidKey(uid, "client_id"), "");
        String clientId = !savedClientId.isEmpty() ? savedClientId : clientIdOverride;
        long expiresAt = prefs.getLong(uidKey(uid, "expires_at"), 0L);
        String accessToken = readDecrypted(prefs, uidKey(uid, "access_token"));
        String refreshToken = readDecrypted(prefs, uidKey(uid, "refresh_token"));
        boolean needsReauth = prefs.getBoolean(uidKey(uid, "needs_reauth"), false);

        if (accessToken.isEmpty() && refreshToken.isEmpty()) {
            JSObject out = new JSObject();
            out.put("connected", false);
            return out;
        }

        if (!accessToken.isEmpty() && expiresAt > System.currentTimeMillis() + 60_000L) {
            JSObject out = new JSObject();
            out.put("connected", true);
            out.put("accessToken", accessToken);
            out.put("expiresAtMs", expiresAt);
            out.put("accountEmail", email);
            out.put("accountName", name);
            out.put("needsReauth", needsReauth);
            return out;
        }

        if (!refreshToken.isEmpty() && !clientId.isEmpty()) {
            try {
                String form = "grant_type=refresh_token"
                    + "&client_id=" + URLEncoder.encode(clientId, "UTF-8")
                    + "&refresh_token=" + URLEncoder.encode(refreshToken, "UTF-8");
                JSONObject refreshed = postFormJson("https://oauth2.googleapis.com/token", form);
                String nextAccess = refreshed.optString("access_token", "");
                if (!nextAccess.isEmpty()) {
                    long nextExpires = System.currentTimeMillis() + Math.max(60L, refreshed.optLong("expires_in", 3600L)) * 1000L;
                    SharedPreferences.Editor editor = prefs.edit();
                    writeEncrypted(editor, uidKey(uid, "access_token"), nextAccess);
                    editor.putLong(uidKey(uid, "expires_at"), nextExpires);
                    editor.putBoolean(uidKey(uid, "needs_reauth"), false);
                    editor.apply();

                    JSObject out = new JSObject();
                    out.put("connected", true);
                    out.put("accessToken", nextAccess);
                    out.put("expiresAtMs", nextExpires);
                    out.put("accountEmail", email);
                    out.put("accountName", name);
                    out.put("needsReauth", false);
                    return out;
                }
            } catch (Exception error) {
                prefs.edit().putBoolean(uidKey(uid, "needs_reauth"), true).apply();
            }
        }

        JSObject out = new JSObject();
        out.put("connected", true);
        out.put("accountEmail", email);
        out.put("accountName", name);
        out.put("needsReauth", true);
        return out;
    }

    static void enqueueBackupWork(Context context, String uid, long nextRunAtMs) {
        long delayMs = Math.max(0L, nextRunAtMs - System.currentTimeMillis());
        Constraints constraints = new Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build();
        Data input = new Data.Builder()
            .putString("caduxUid", uid)
            .build();
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(CaduxBackupWorker.class)
            .setInitialDelay(delayMs, TimeUnit.MILLISECONDS)
            .setConstraints(constraints)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.MINUTES)
            .setInputData(input)
            .build();
        WorkManager.getInstance(context).enqueueUniqueWork(
            WORK_PREFIX + uid,
            ExistingWorkPolicy.REPLACE,
            request
        );
    }

    static void cancelScheduleForUid(Context context, String uid) {
        try {
            WorkManager.getInstance(context).cancelUniqueWork(WORK_PREFIX + uid);
        } catch (Exception ignored) {
        }
    }

    private void cancelPendingConnect(String message) {
        oauthCompleted = false;
        closeSocket();
        PluginCall call = pendingConnectCall;
        pendingConnectCall = null;
        if (call != null) {
            call.reject(message);
        }
    }

    private void closeSocket() {
        if (activeSocket != null) {
            try {
                activeSocket.close();
            } catch (IOException ignored) {
            }
            activeSocket = null;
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
        String pkg = CustomTabsClient.getPackageName(getContext(), null);
        if (pkg != null) {
            customTabsIntent.intent.setPackage(pkg);
            customTabsIntent.launchUrl(getActivity(), uri);
            return;
        }
        Intent browser = new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE);
        getActivity().startActivity(browser);
    }

    private static JSONObject postFormJson(String urlStr, String formBody) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setRequestMethod("POST");
        conn.setConnectTimeout(15_000);
        conn.setReadTimeout(15_000);
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
        byte[] bytes = formBody.getBytes(StandardCharsets.UTF_8);
        try (OutputStream out = conn.getOutputStream()) {
            out.write(bytes);
        }
        int code = conn.getResponseCode();
        InputStream stream = code >= 200 && code < 300 ? conn.getInputStream() : conn.getErrorStream();
        byte[] respBytes = readAll(stream);
        conn.disconnect();
        if (code < 200 || code >= 300) {
            throw new IOException("HTTP " + code);
        }
        try {
            return new JSONObject(new String(respBytes, StandardCharsets.UTF_8));
        } catch (Exception e) {
            throw new IOException("Invalid JSON");
        }
    }

    private static JSONObject fetchUserInfo(String accessToken) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL("https://www.googleapis.com/oauth2/v3/userinfo").openConnection();
            conn.setRequestProperty("Authorization", "Bearer " + accessToken);
            conn.setConnectTimeout(10_000);
            conn.setReadTimeout(10_000);
            if (conn.getResponseCode() == 200) {
                return new JSONObject(new String(readAll(conn.getInputStream()), StandardCharsets.UTF_8));
            }
        } catch (Exception ignored) {
        } finally {
            if (conn != null) conn.disconnect();
        }
        return new JSONObject();
    }

    private static void revokeTokenBestEffort(String token) {
        try {
            postFormJson("https://oauth2.googleapis.com/revoke", "token=" + URLEncoder.encode(token, "UTF-8"));
        } catch (Exception ignored) {
        }
    }

    private static byte[] readAll(InputStream in) throws IOException {
        if (in == null) return new byte[0];
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int len;
        while ((len = in.read(buf)) != -1) out.write(buf, 0, len);
        return out.toByteArray();
    }

    static String uidKey(String uid, String suffix) {
        return uid + "_" + suffix;
    }

    private static void clearDriveCredsForUid(SharedPreferences prefs, String uid) {
        prefs.edit()
            .remove(uidKey(uid, "client_id"))
            .remove(uidKey(uid, "email"))
            .remove(uidKey(uid, "name"))
            .remove(uidKey(uid, "expires_at"))
            .remove(uidKey(uid, "needs_reauth"))
            .remove(uidKey(uid, "access_token"))
            .remove(uidKey(uid, "refresh_token"))
            .remove(uidKey(uid, "schedule"))
            .apply();
    }

    private static SecretKey getOrCreateKeystoreKey() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        KeyStore.Entry entry = ks.getEntry(KEYSTORE_ALIAS, null);
        if (entry instanceof KeyStore.SecretKeyEntry secretEntry) {
            return secretEntry.getSecretKey();
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
            KEYSTORE_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build();
        generator.init(spec);
        return generator.generateKey();
    }

    static void writeEncrypted(SharedPreferences.Editor editor, String key, String value) {
        if (value == null || value.isEmpty()) return;
        try {
            SecretKey secretKey = getOrCreateKeystoreKey();
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, secretKey);
            byte[] iv = cipher.getIV();
            byte[] cipherBytes = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
            byte[] combined = new byte[1 + iv.length + cipherBytes.length];
            combined[0] = (byte) iv.length;
            System.arraycopy(iv, 0, combined, 1, iv.length);
            System.arraycopy(cipherBytes, 0, combined, 1 + iv.length, cipherBytes.length);
            editor.putString(key, "ks1:" + Base64.encodeToString(combined, Base64.NO_WRAP));
        } catch (Exception ignored) {
        }
    }

    static String readDecrypted(SharedPreferences prefs, String key) {
        String stored = prefs.getString(key, "");
        if (stored == null || !stored.startsWith("ks1:")) return "";
        try {
            byte[] combined = Base64.decode(stored.substring(4), Base64.NO_WRAP);
            int ivLen = combined[0] & 0xFF;
            byte[] iv = new byte[ivLen];
            byte[] cipherBytes = new byte[combined.length - 1 - ivLen];
            System.arraycopy(combined, 1, iv, 0, ivLen);
            System.arraycopy(combined, 1 + ivLen, cipherBytes, 0, cipherBytes.length);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKeystoreKey(), new GCMParameterSpec(128, iv));
            return new String(cipher.doFinal(cipherBytes), StandardCharsets.UTF_8);
        } catch (Exception ignored) {
            return "";
        }
    }

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) sb.append(String.format(Locale.US, "%02x", b));
        return sb.toString();
    }

    private static String base64Url(byte[] bytes) {
        return Base64.encodeToString(bytes, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }
}
