package com.cadenceaofficial.cadux;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.SystemClock;
import android.util.Log;
import androidx.core.app.NotificationManagerCompat;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Coordinates call notification lifecycle, single-execution button claims,
 * safe URL/avatar sanitization, and background Firestore REST signaling when
 * declining a call without launching MainActivity.
 */
public final class CaduxCallCoordinator {

    private static final String TAG = "CaduxCallCoordinator";

    static final String CALL_PREFS_NAME = "cadux_calls_state";
    static final long DEFAULT_CALL_RING_TTL_MS = 45_000L;
    static final String EXTRA_HANDOFF_TOKEN = "caduxCallHandoffToken";
    static final String EXTRA_INTERNAL_INTENT_SECRET = "caduxInternalCallSecret";
    static final String ACTION_OPEN_CALL = "com.cadenceaofficial.cadux.ACTION_OPEN_CALL";
    static final String EXTRA_CALL_ID = "caduxCallId";
    static final String EXTRA_CONVERSATION_ID = "caduxConversationId";
    static final String EXTRA_CALL_ACTION = "caduxCallAction";
    static final String EXTRA_CALLER_NAME = "caduxCallerName";
    static final String EXTRA_CALLER_AVATAR_EMOJI = "caduxCallerAvatarEmoji";
    static final String EXTRA_CALLER_AVATAR_URL = "caduxCallerAvatarUrl";
    private static final String ACTION_CLAIMS_KEY = "claimed_call_ids";
    private static final String ONGOING_MUTE_CLAIMS_KEY = "ongoing_mute_claims";
    private static final String ONGOING_END_CLAIMS_KEY = "ongoing_end_claims";
    private static final String INTERNAL_SECRET_KEY = "internal_call_intent_secret";
    private static final Object CLAIM_LOCK = new Object();
    private static final SecureRandom SECURE_RANDOM = new SecureRandom();
    private static final ExecutorService BG_EXECUTOR = Executors.newSingleThreadExecutor();
    private static volatile String ongoingCallId = "";

    static final class ClaimMutationResult {
        final boolean claimed;
        final String handoffToken;
        final String nextJson;

        ClaimMutationResult(boolean claimed, String handoffToken, String nextJson) {
            this.claimed = claimed;
            this.handoffToken = handoffToken;
            this.nextJson = nextJson;
        }
    }

    static final class HandoffConsumeResult {
        final boolean accepted;
        final String nextJson;

        HandoffConsumeResult(boolean accepted, String nextJson) {
            this.accepted = accepted;
            this.nextJson = nextJson;
        }
    }

    static final class MainCallDispatchDecision {
        final boolean shouldDispatch;
        final String action;
        final boolean shouldDismissIncomingUi;
        final boolean shouldRejectInBackground;

        MainCallDispatchDecision(
            boolean shouldDispatch,
            String action,
            boolean shouldDismissIncomingUi,
            boolean shouldRejectInBackground
        ) {
            this.shouldDispatch = shouldDispatch;
            this.action = action;
            this.shouldDismissIncomingUi = shouldDismissIncomingUi;
            this.shouldRejectInBackground = shouldRejectInBackground;
        }
    }

    private CaduxCallCoordinator() {
    }

    public static boolean isCallExpired(long expiresAtMs, long nowMs) {
        return expiresAtMs > 0L && nowMs >= expiresAtMs;
    }

    public static String sanitizeCallerAvatarUrl(String rawUrl) {
        if (rawUrl == null) {
            return "";
        }
        String trimmed = rawUrl.trim();
        if (trimmed.isEmpty() || trimmed.length() > 512) {
            return "";
        }
        if (trimmed.matches("^https://[A-Za-z0-9-]+\\.googleusercontent\\.com/[^\\s\"<>]+$")) {
            return trimmed;
        }
        return "";
    }

    public static Uri buildOpenCallUri(String callId, String conversationId, String action) {
        return Uri.parse("cadux://open-call/" + Uri.encode(callId != null ? callId : ""))
            .buildUpon()
            .appendQueryParameter("action", action != null && !action.isEmpty() ? action : "view")
            .appendQueryParameter("conversationId", conversationId != null ? conversationId : "")
            .build();
    }

    public static Uri buildOpenChatUri(String conversationId, boolean focusComposer) {
        Uri.Builder builder = Uri.parse("cadux://open-chat/" + Uri.encode(conversationId != null ? conversationId : ""))
            .buildUpon();
        if (focusComposer) {
            builder.appendQueryParameter("focusComposer", "1");
        }
        return builder.build();
    }

    static String generateRandomHexToken() {
        byte[] bytes = new byte[24];
        SECURE_RANDOM.nextBytes(bytes);
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format("%02x", b));
        }
        return sb.toString();
    }

    private static boolean constantTimeEquals(String a, String b) {
        if (a == null || b == null || a.isEmpty() || b.isEmpty()) {
            return false;
        }
        return MessageDigest.isEqual(
            a.getBytes(StandardCharsets.UTF_8),
            b.getBytes(StandardCharsets.UTF_8)
        );
    }

    static String getOrCreateInternalIntentSecret(Context context) {
        if (context == null) {
            return "";
        }
        synchronized (CLAIM_LOCK) {
            SharedPreferences prefs = context.getApplicationContext()
                .getSharedPreferences(CALL_PREFS_NAME, Context.MODE_PRIVATE);
            String existing = prefs.getString(INTERNAL_SECRET_KEY, "");
            if (existing != null && !existing.isEmpty()) {
                return existing;
            }
            String generated = generateRandomHexToken();
            prefs.edit().putString(INTERNAL_SECRET_KEY, generated).apply();
            return generated;
        }
    }

    static boolean isValidInternalIntentSecret(Context context, String provided) {
        if (context == null || provided == null || provided.isEmpty()) {
            return false;
        }
        synchronized (CLAIM_LOCK) {
            SharedPreferences prefs = context.getApplicationContext()
                .getSharedPreferences(CALL_PREFS_NAME, Context.MODE_PRIVATE);
            String expected = prefs.getString(INTERNAL_SECRET_KEY, "");
            return constantTimeEquals(expected, provided);
        }
    }

    private static final class ClaimEntry {
        final String callId;
        final String action;
        final long at;
        final String handoffToken;
        boolean handoffConsumed;

        ClaimEntry(String callId, String action, long at, String handoffToken, boolean handoffConsumed) {
            this.callId = callId;
            this.action = action;
            this.at = at;
            this.handoffToken = handoffToken;
            this.handoffConsumed = handoffConsumed;
        }
    }

    private static List<ClaimEntry> parseClaimEntries(String existingRaw) {
        List<ClaimEntry> entries = new ArrayList<>();
        if (existingRaw == null || existingRaw.isEmpty()) {
            return entries;
        }
        String trimmed = existingRaw.trim();
        if (trimmed.startsWith("[")) {
            try {
                JSONArray list = new JSONArray(trimmed);
                for (int i = 0; i < list.length(); i++) {
                    JSONObject item = list.optJSONObject(i);
                    if (item == null) continue;
                    String cid = item.optString("callId", "");
                    if (cid.isEmpty()) continue;
                    entries.add(new ClaimEntry(
                        cid,
                        item.optString("action", ""),
                        item.optLong("at", 0L),
                        item.optString("handoffToken", ""),
                        item.optBoolean("handoffConsumed", false)
                    ));
                }
            } catch (Throwable ignored) {
            }
            return entries;
        }
        String[] lines = existingRaw.split("\n");
        for (String line : lines) {
            if (line.isEmpty()) continue;
            String[] parts = line.split("\\|", -1);
            if (parts.length < 5) continue;
            try {
                String cid = URLDecoder.decode(parts[0], "UTF-8");
                String act = URLDecoder.decode(parts[1], "UTF-8");
                long at = Long.parseLong(parts[2]);
                String token = URLDecoder.decode(parts[3], "UTF-8");
                boolean consumed = "1".equals(parts[4]);
                if (!cid.isEmpty()) {
                    entries.add(new ClaimEntry(cid, act, at, token, consumed));
                }
            } catch (Exception ignored) {
            }
        }
        return entries;
    }

    private static String serializeClaimEntries(List<ClaimEntry> entries) {
        StringBuilder sb = new StringBuilder();
        for (ClaimEntry entry : entries) {
            try {
                if (sb.length() > 0) sb.append('\n');
                sb.append(URLEncoder.encode(entry.callId, "UTF-8"))
                    .append('|')
                    .append(URLEncoder.encode(entry.action, "UTF-8"))
                    .append('|')
                    .append(entry.at)
                    .append('|')
                    .append(URLEncoder.encode(entry.handoffToken, "UTF-8"))
                    .append('|')
                    .append(entry.handoffConsumed ? '1' : '0');
            } catch (Exception ignored) {
            }
        }
        return sb.toString();
    }

    static ClaimMutationResult applyClaimToStateString(
        String existingRaw,
        String callId,
        String action,
        String newHandoffToken,
        long nowMs
    ) {
        if (callId == null || callId.isEmpty() || action == null || action.isEmpty()) {
            return new ClaimMutationResult(false, "", existingRaw != null ? existingRaw : "");
        }
        List<ClaimEntry> existing = parseClaimEntries(existingRaw);
        for (ClaimEntry item : existing) {
            if (callId.equals(item.callId)) {
                return new ClaimMutationResult(false, "", existingRaw != null ? existingRaw : "");
            }
        }
        List<ClaimEntry> next = new ArrayList<>();
        int start = Math.max(0, existing.size() - 24);
        for (int i = start; i < existing.size(); i++) {
            next.add(existing.get(i));
        }
        String safeToken = newHandoffToken != null ? newHandoffToken : "";
        next.add(new ClaimEntry(callId, action, nowMs, safeToken, false));
        return new ClaimMutationResult(true, safeToken, serializeClaimEntries(next));
    }

    static HandoffConsumeResult consumeIncomingUiHandoffInState(
        String existingRaw,
        String callId,
        String action,
        String providedToken
    ) {
        if (
            existingRaw == null || existingRaw.isEmpty()
            || callId == null || callId.isEmpty()
            || action == null || action.isEmpty()
            || providedToken == null || providedToken.isEmpty()
        ) {
            return new HandoffConsumeResult(false, existingRaw != null ? existingRaw : "");
        }
        List<ClaimEntry> entries = parseClaimEntries(existingRaw);
        for (ClaimEntry entry : entries) {
            if (callId.equals(entry.callId)) {
                if (!action.equals(entry.action) || entry.handoffConsumed || !constantTimeEquals(entry.handoffToken, providedToken)) {
                    return new HandoffConsumeResult(false, existingRaw);
                }
                entry.handoffConsumed = true;
                return new HandoffConsumeResult(true, serializeClaimEntries(entries));
            }
        }
        return new HandoffConsumeResult(false, existingRaw);
    }

    static MainCallDispatchDecision resolveMainCallDispatch(
        String callId,
        String rawAction,
        boolean fromIncomingUi,
        boolean handoffValid,
        boolean internalSecretValid,
        boolean claimAcquired
    ) {
        if (callId == null || callId.isEmpty()) {
            return new MainCallDispatchDecision(false, "view", false, false);
        }
        String action = (
            "accept".equals(rawAction)
            || "message".equals(rawAction)
            || "reject".equals(rawAction)
            || "focus".equals(rawAction)
        ) ? rawAction : "view";
        if ("view".equals(action)) {
            return new MainCallDispatchDecision(true, "view", false, false);
        }
        if ("focus".equals(action)) {
            return new MainCallDispatchDecision(internalSecretValid, "focus", false, false);
        }
        if (fromIncomingUi) {
            if (!handoffValid) {
                return new MainCallDispatchDecision(false, action, false, false);
            }
            // IncomingCallActivity already dismissed UI and kicked off background rejection for message/reject.
            return new MainCallDispatchDecision(true, action, true, false);
        }
        if (!internalSecretValid || !claimAcquired) {
            return new MainCallDispatchDecision(false, action, false, false);
        }
        boolean rejectBg = "message".equals(action) || "reject".equals(action);
        return new MainCallDispatchDecision(true, action, true, rejectBg);
    }

    /**
     * Atomically claims a user response ("accept", "message", or "reject") for a
     * callId so accidental double-taps or simultaneous notification/screen taps
     * never fire an action twice, and returns a single-use handoff token for
     * forwarding Accepted/Message actions from IncomingCallActivity to MainActivity.
     */
    public static String tryClaimCallActionForHandoff(Context context, String callId, String action) {
        if (context == null || callId == null || callId.isEmpty()) {
            return null;
        }
        String safeAction = (action != null && !action.isEmpty()) ? action : "accept";
        synchronized (CLAIM_LOCK) {
            SharedPreferences prefs = context.getApplicationContext()
                .getSharedPreferences(CALL_PREFS_NAME, Context.MODE_PRIVATE);
            String raw = prefs.getString(ACTION_CLAIMS_KEY, "");
            String newToken = generateRandomHexToken();
            ClaimMutationResult result = applyClaimToStateString(
                raw,
                callId,
                safeAction,
                newToken,
                System.currentTimeMillis()
            );
            if (!result.claimed) {
                return null;
            }
            prefs.edit().putString(ACTION_CLAIMS_KEY, result.nextJson).apply();
            return result.handoffToken;
        }
    }

    /**
     * Atomically claims a user response ("accept", "message", or "reject") for a
     * callId so accidental double-taps or simultaneous notification/screen taps
     * never fire an action twice.
     */
    public static boolean tryClaimCallAction(Context context, String callId, String action) {
        return tryClaimCallActionForHandoff(context, callId, action) != null;
    }

    static boolean consumeIncomingUiHandoff(Context context, String callId, String action, String providedToken) {
        if (context == null || callId == null || callId.isEmpty()) {
            return false;
        }
        synchronized (CLAIM_LOCK) {
            SharedPreferences prefs = context.getApplicationContext()
                .getSharedPreferences(CALL_PREFS_NAME, Context.MODE_PRIVATE);
            String raw = prefs.getString(ACTION_CLAIMS_KEY, "");
            HandoffConsumeResult result = consumeIncomingUiHandoffInState(raw, callId, action, providedToken);
            if (!result.accepted) {
                return false;
            }
            prefs.edit().putString(ACTION_CLAIMS_KEY, result.nextJson).apply();
            return true;
        }
    }

    public static boolean wasCallHandled(Context context, String callId) {
        if (context == null || callId == null || callId.isEmpty()) {
            return false;
        }
        synchronized (CLAIM_LOCK) {
            SharedPreferences prefs = context.getApplicationContext()
                .getSharedPreferences(CALL_PREFS_NAME, Context.MODE_PRIVATE);
            String raw = prefs.getString(ACTION_CLAIMS_KEY, "");
            if (raw == null || raw.isEmpty()) {
                return false;
            }
            List<ClaimEntry> entries = parseClaimEntries(raw);
            for (ClaimEntry item : entries) {
                if (callId.equals(item.callId)) {
                    return true;
                }
            }
            return false;
        }
    }

    public static void dismissIncomingCallUi(Context context, String callId) {
        if (callId != null && !callId.isEmpty()) {
            CaduxRingtonePlayer.stopIfCallMatches(callId);
            CaduxCallsPlugin.clearPostedIncomingCall(callId);
            if (context != null) {
                try {
                    NotificationManagerCompat.from(context.getApplicationContext())
                        .cancel(CaduxCallsPlugin.callNotificationIdFor(callId));
                } catch (Exception ignored) {
                }
            }
            IncomingCallActivity.finishIfCallMatches(callId);
        } else {
            CaduxRingtonePlayer.stopAll();
            CaduxCallsPlugin.clearPostedIncomingCall("");
        }
    }

    public static Intent buildLaunchMainIntent(
        Context context,
        String callId,
        String conversationId,
        String action,
        String handoffToken
    ) {
        return buildLaunchMainIntent(context, callId, conversationId, action, handoffToken, "", "", "");
    }

    public static Intent buildLaunchMainIntent(
        Context context,
        String callId,
        String conversationId,
        String action,
        String handoffToken,
        String callerName,
        String callerAvatarEmoji,
        String callerAvatarUrl
    ) {
        // Keep call identifiers in explicit, package-scoped extras. A custom URI in Intent data
        // is interpreted as a launch URL by several WebView/Capacitor integrations and can make
        // the WebView try to load `cadux://open-call/...` as a page on cold start.
        Intent intent = new Intent(context.getApplicationContext(), MainActivity.class);
        intent.setAction(ACTION_OPEN_CALL);
        intent.putExtra(EXTRA_CALL_ID, callId != null ? callId : "");
        intent.putExtra(EXTRA_CONVERSATION_ID, conversationId != null ? conversationId : "");
        intent.putExtra(EXTRA_CALL_ACTION, action != null ? action : "view");
        intent.putExtra(CaduxCallsPlugin.EXTRA_FROM_INCOMING_UI, true);
        if (callerName != null && !callerName.trim().isEmpty()) {
            intent.putExtra(EXTRA_CALLER_NAME, callerName.trim());
        }
        if (callerAvatarEmoji != null && !callerAvatarEmoji.trim().isEmpty()) {
            intent.putExtra(EXTRA_CALLER_AVATAR_EMOJI, callerAvatarEmoji.trim());
        }
        String cleanUrl = sanitizeCallerAvatarUrl(callerAvatarUrl);
        if (!cleanUrl.isEmpty()) {
            intent.putExtra(EXTRA_CALLER_AVATAR_URL, cleanUrl);
        }
        if (handoffToken != null && !handoffToken.isEmpty()) {
            intent.putExtra(EXTRA_HANDOFF_TOKEN, handoffToken);
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return intent;
    }

    public static void launchMainWithCallAction(Context context, String callId, String conversationId, String action) {
        launchMainWithCallAction(context, callId, conversationId, action, "");
    }

    public static void launchMainWithCallAction(
        Context context,
        String callId,
        String conversationId,
        String action,
        String handoffToken
    ) {
        launchMainWithCallAction(context, callId, conversationId, action, handoffToken, "", "", "");
    }

    public static void launchMainWithCallAction(
        Context context,
        String callId,
        String conversationId,
        String action,
        String handoffToken,
        String callerName,
        String callerAvatarEmoji,
        String callerAvatarUrl
    ) {
        if (context == null || callId == null || callId.isEmpty()) {
            return;
        }
        Intent intent = buildLaunchMainIntent(
            context,
            callId,
            conversationId,
            action,
            handoffToken,
            callerName,
            callerAvatarEmoji,
            callerAvatarUrl
        );
        context.getApplicationContext().startActivity(intent);
    }

    public static void setOngoingCallId(String callId) {
        ongoingCallId = callId != null ? callId.trim() : "";
    }

    public static String getOngoingCallId() {
        return ongoingCallId;
    }

    public static boolean hasOngoingCall() {
        return ongoingCallId != null && !ongoingCallId.isEmpty();
    }

    static ClaimMutationResult applyOngoingMuteClaimToStateString(
        String existingRaw,
        String callId,
        int generation,
        long nowMs
    ) {
        if (callId == null || callId.isEmpty() || generation < 1) {
            return new ClaimMutationResult(false, "", existingRaw != null ? existingRaw : "");
        }
        String claimKey = callId + "#mute#" + generation;
        return applyClaimToStateString(existingRaw, claimKey, "toggleMute", "", nowMs);
    }

    public static boolean tryClaimOngoingMuteAction(Context context, String callId, int generation) {
        if (context == null || callId == null || callId.isEmpty() || generation < 1) {
            return false;
        }
        synchronized (CLAIM_LOCK) {
            SharedPreferences prefs = context.getApplicationContext()
                .getSharedPreferences(CALL_PREFS_NAME, Context.MODE_PRIVATE);
            String raw = prefs.getString(ONGOING_MUTE_CLAIMS_KEY, "");
            ClaimMutationResult result = applyOngoingMuteClaimToStateString(
                raw,
                callId,
                generation,
                System.currentTimeMillis()
            );
            if (!result.claimed) {
                return false;
            }
            prefs.edit().putString(ONGOING_MUTE_CLAIMS_KEY, result.nextJson).apply();
            return true;
        }
    }

    public static boolean tryClaimOngoingEndAction(Context context, String callId) {
        if (context == null || callId == null || callId.isEmpty()) {
            return false;
        }
        synchronized (CLAIM_LOCK) {
            SharedPreferences prefs = context.getApplicationContext()
                .getSharedPreferences(CALL_PREFS_NAME, Context.MODE_PRIVATE);
            String raw = prefs.getString(ONGOING_END_CLAIMS_KEY, "");
            ClaimMutationResult result = applyClaimToStateString(
                raw,
                callId,
                "end",
                "",
                System.currentTimeMillis()
            );
            if (!result.claimed) {
                return false;
            }
            prefs.edit().putString(ONGOING_END_CLAIMS_KEY, result.nextJson).apply();
            return true;
        }
    }

    public static void endCallSynchronously(Context context, String callId) {
        if (context == null || callId == null || callId.isEmpty()) {
            return;
        }
        try {
            SharedPreferences prefs = context.getApplicationContext()
                .getSharedPreferences(CaduxNotificationsPlugin.PREFS_NAME, Context.MODE_PRIVATE);
            String apiKey = prefs.getString("apiKey", "");
            String projectId = prefs.getString("projectId", "");
            String uid = prefs.getString("uid", "");
            String refreshToken = prefs.getString("refreshToken", "");
            String emulatorOrigin = prefs.getString("emulatorFirestoreOrigin", "");
            if (projectId.isEmpty() || uid.isEmpty()) {
                return;
            }
            boolean useEmulator = isDebuggableBuild(context) && !emulatorOrigin.isEmpty();
            String idToken;
            if (useEmulator && !prefs.getString("idToken", "").isEmpty()) {
                idToken = prefs.getString("idToken", "");
            } else if (!apiKey.isEmpty() && !refreshToken.isEmpty()) {
                String authHost = isDebuggableBuild(context) ? prefs.getString("emulatorAuthOrigin", "") : "";
                idToken = exchangeRefreshToken(apiKey, refreshToken, authHost, prefs);
            } else {
                return;
            }
            if (idToken == null || idToken.isEmpty()) {
                return;
            }

            String base = useEmulator
                ? emulatorOrigin.replaceAll("/$", "")
                : "https://firestore.googleapis.com";
            String docPath = "projects/" + projectId + "/databases/(default)/documents/calls/" + callId;
            JSONObject write = new JSONObject()
                .put("update", new JSONObject()
                    .put("name", docPath)
                    .put("fields", new JSONObject()
                        .put("status", new JSONObject().put("stringValue", "ended"))
                        .put("durationSec", new JSONObject().put("integerValue", "0"))
                        .put("endReason", new JSONObject().put("stringValue", "hangup"))))
                .put("updateMask", new JSONObject()
                    .put("fieldPaths", new JSONArray()
                        .put("status")
                        .put("durationSec")
                        .put("endReason")))
                .put("updateTransforms", new JSONArray()
                    .put(new JSONObject().put("fieldPath", "endedAt").put("setToServerValue", "REQUEST_TIME"))
                    .put(new JSONObject().put("fieldPath", "updatedAt").put("setToServerValue", "REQUEST_TIME")))
                .put("currentDocument", new JSONObject().put("exists", true));

            JSONObject body = new JSONObject().put("writes", new JSONArray().put(write));
            String commitUrl = base + "/v1/projects/" + URLEncoder.encode(projectId, "UTF-8") + "/databases/(default)/documents:commit";
            httpJson("POST", commitUrl, body.toString(), idToken);
            notifyPushWorkerStatus(prefs, callId, idToken, isDebuggableBuild(context));
        } catch (Exception ignored) {
        }
    }

    public static void rejectCallInBackground(Context context, String callId) {
        if (context == null || callId == null || callId.isEmpty()) {
            return;
        }
        Context appContext = context.getApplicationContext();
        BG_EXECUTOR.execute(() -> rejectCallSynchronously(appContext, callId));
    }

    public static void rejectCallSynchronously(Context context, String callId) {
        if (context == null || callId == null || callId.isEmpty()) {
            return;
        }
        try {
            SharedPreferences prefs = context.getApplicationContext()
                .getSharedPreferences(CaduxNotificationsPlugin.PREFS_NAME, Context.MODE_PRIVATE);
            String apiKey = prefs.getString("apiKey", "");
            String projectId = prefs.getString("projectId", "");
            String uid = prefs.getString("uid", "");
            String refreshToken = prefs.getString("refreshToken", "");
            String emulatorOrigin = prefs.getString("emulatorFirestoreOrigin", "");
            if (projectId.isEmpty() || uid.isEmpty()) {
                return;
            }
            boolean useEmulator = isDebuggableBuild(context) && !emulatorOrigin.isEmpty();
            String idToken;
            if (useEmulator && !prefs.getString("idToken", "").isEmpty()) {
                idToken = prefs.getString("idToken", "");
            } else if (!apiKey.isEmpty() && !refreshToken.isEmpty()) {
                String authHost = isDebuggableBuild(context) ? prefs.getString("emulatorAuthOrigin", "") : "";
                idToken = exchangeRefreshToken(apiKey, refreshToken, authHost, prefs);
            } else {
                return;
            }
            if (idToken == null || idToken.isEmpty()) {
                return;
            }

            String base = useEmulator
                ? emulatorOrigin.replaceAll("/$", "")
                : "https://firestore.googleapis.com";
            String docPath = "projects/" + projectId + "/databases/(default)/documents/calls/" + callId;
            JSONObject write = new JSONObject()
                .put("update", new JSONObject()
                    .put("name", docPath)
                    .put("fields", new JSONObject()
                        .put("status", new JSONObject().put("stringValue", "rejected"))
                        .put("durationSec", new JSONObject().put("integerValue", "0"))
                        .put("endReason", new JSONObject().put("stringValue", "rejected"))))
                .put("updateMask", new JSONObject()
                    .put("fieldPaths", new JSONArray()
                        .put("status")
                        .put("durationSec")
                        .put("endReason")))
                .put("updateTransforms", new JSONArray()
                    .put(new JSONObject().put("fieldPath", "endedAt").put("setToServerValue", "REQUEST_TIME"))
                    .put(new JSONObject().put("fieldPath", "updatedAt").put("setToServerValue", "REQUEST_TIME")))
                .put("currentDocument", new JSONObject().put("exists", true));

            JSONObject body = new JSONObject().put("writes", new JSONArray().put(write));
            String commitUrl = base + "/v1/projects/" + URLEncoder.encode(projectId, "UTF-8") + "/databases/(default)/documents:commit";
            httpJson("POST", commitUrl, body.toString(), idToken);
            notifyPushWorkerStatus(prefs, callId, idToken, isDebuggableBuild(context));
        } catch (Exception ignored) {
        }
    }

    private static void notifyPushWorkerStatus(
        SharedPreferences prefs,
        String callId,
        String idToken,
        boolean debuggable
    ) {
        if (prefs == null || callId == null || callId.isEmpty() || idToken == null || idToken.isEmpty()) {
            return;
        }
        try {
            String baseUrl = prefs.getString("pushWorkerUrl", "").trim();
            if (baseUrl.isEmpty()) {
                return;
            }
            boolean allowed = baseUrl.startsWith("https://")
                || (debuggable && (
                    baseUrl.startsWith("http://127.0.0.1")
                        || baseUrl.startsWith("http://localhost")
                        || baseUrl.startsWith("http://10.0.2.2")
                ));
            if (!allowed) {
                return;
            }
            String cleanBase = baseUrl.replaceAll("/+$", "");
            String payload = new JSONObject().put("callId", callId).toString();
            httpJson("POST", cleanBase + "/api/calls/status", payload, idToken);
        } catch (Exception ignored) {
        }
    }

    enum CallVerificationOutcome {
        RINGING,
        TERMINAL,
        NOT_FOUND,
        UNAUTHORIZED,
        WRONG_ACCOUNT,
        SIGNED_OUT,
        NETWORK_UNAVAILABLE
    }

    static final class CallVerificationResult {
        final CallVerificationOutcome outcome;
        final String status;

        CallVerificationResult(CallVerificationOutcome outcome, String status) {
            this.outcome = outcome;
            this.status = status != null ? status : "";
        }

        boolean shouldSuppressNotification() {
            return outcome != CallVerificationOutcome.RINGING
                && outcome != CallVerificationOutcome.NETWORK_UNAVAILABLE;
        }

        boolean shouldDismissUi() {
            return outcome == CallVerificationOutcome.TERMINAL
                || outcome == CallVerificationOutcome.NOT_FOUND;
        }
    }

    private static final class HttpResult {
        final int statusCode;
        final String body;

        HttpResult(int statusCode, String body) {
            this.statusCode = statusCode;
            this.body = body;
        }
    }

    private static final class AuthTokenResult {
        final String idToken;
        final boolean unauthorized;
        final boolean transientFailure;

        AuthTokenResult(String idToken, boolean unauthorized, boolean transientFailure) {
            this.idToken = idToken;
            this.unauthorized = unauthorized;
            this.transientFailure = transientFailure;
        }
    }

    static CallVerificationResult verifyCallDocumentFields(
        String docCalleeId,
        String status,
        String signedInUid,
        String expectedCalleeId
    ) {
        String cleanDocCallee = docCalleeId != null ? docCalleeId.trim() : "";
        String cleanUid = signedInUid != null ? signedInUid.trim() : "";
        String cleanExpectedCallee = expectedCalleeId != null ? expectedCalleeId.trim() : "";

        if (!cleanUid.isEmpty()) {
            if (!cleanDocCallee.isEmpty() && !cleanUid.equals(cleanDocCallee)) {
                return new CallVerificationResult(CallVerificationOutcome.WRONG_ACCOUNT, "");
            }
            if (!cleanExpectedCallee.isEmpty() && !cleanUid.equals(cleanExpectedCallee)) {
                return new CallVerificationResult(CallVerificationOutcome.WRONG_ACCOUNT, "");
            }
        }

        String cleanStatus = status != null ? status.trim() : "";
        if ("ringing".equals(cleanStatus)) {
            return new CallVerificationResult(CallVerificationOutcome.RINGING, "ringing");
        }
        return new CallVerificationResult(CallVerificationOutcome.TERMINAL, cleanStatus);
    }

    /**
     * Parses a Firestore REST document payload for {@code calls/{callId}} and verifies
     * ownership and live ringing status without performing network I/O.
     */
    static CallVerificationResult verifyCallDocumentPayload(
        String rawDocJson,
        String signedInUid,
        String expectedCalleeId
    ) {
        if (rawDocJson == null || rawDocJson.isEmpty()) {
            return new CallVerificationResult(CallVerificationOutcome.NETWORK_UNAVAILABLE, "");
        }
        try {
            JSONObject doc = new JSONObject(rawDocJson);
            JSONObject fields = doc.optJSONObject("fields");
            if (fields == null) {
                return new CallVerificationResult(CallVerificationOutcome.TERMINAL, "");
            }
            JSONObject calleeObj = fields.optJSONObject("calleeId");
            String docCalleeId = calleeObj != null ? calleeObj.optString("stringValue", "").trim() : "";
            JSONObject statusObj = fields.optJSONObject("status");
            String status = statusObj != null ? statusObj.optString("stringValue", "").trim() : "";
            return verifyCallDocumentFields(docCalleeId, status, signedInUid, expectedCalleeId);
        } catch (Exception ignored) {
            return new CallVerificationResult(CallVerificationOutcome.NETWORK_UNAVAILABLE, "");
        }
    }

    /**
     * Verifies live incoming call ownership and ringing status against Firestore REST
     * so cancelled, already-answered, signed-out, or cross-account pushes never ring.
     */
    public static CallVerificationResult verifyIncomingCallInBackground(
        Context context,
        String callId,
        String expectedCalleeId
    ) {
        if (context == null || callId == null || callId.isEmpty()) {
            return new CallVerificationResult(CallVerificationOutcome.NOT_FOUND, "");
        }
        Context appContext = context.getApplicationContext();
        SharedPreferences prefs = appContext.getSharedPreferences(CaduxNotificationsPlugin.PREFS_NAME, Context.MODE_PRIVATE);
        String signedInUid = prefs.getString("uid", "").trim();
        String apiKey = prefs.getString("apiKey", "").trim();
        String projectId = prefs.getString("projectId", "").trim();
        String refreshToken = prefs.getString("refreshToken", "").trim();
        String emulatorOrigin = prefs.getString("emulatorFirestoreOrigin", "").trim();
        String cleanExpectedCallee = expectedCalleeId != null ? expectedCalleeId.trim() : "";

        if (signedInUid.isEmpty() || projectId.isEmpty()) {
            return new CallVerificationResult(CallVerificationOutcome.SIGNED_OUT, "");
        }
        if (!cleanExpectedCallee.isEmpty() && !signedInUid.equals(cleanExpectedCallee)) {
            return new CallVerificationResult(CallVerificationOutcome.WRONG_ACCOUNT, "");
        }

        boolean useEmulator = isDebuggableBuild(appContext) && !emulatorOrigin.isEmpty();
        String authHost = isDebuggableBuild(appContext) ? prefs.getString("emulatorAuthOrigin", "") : "";
        String idToken;
        if (useEmulator && !prefs.getString("idToken", "").isEmpty()) {
            idToken = prefs.getString("idToken", "");
        } else if (!apiKey.isEmpty() && !refreshToken.isEmpty()) {
            AuthTokenResult tokenResult = exchangeRefreshTokenWithStatus(apiKey, refreshToken, authHost, prefs);
            if (tokenResult.unauthorized) {
                return new CallVerificationResult(CallVerificationOutcome.UNAUTHORIZED, "");
            }
            if (tokenResult.transientFailure || tokenResult.idToken == null || tokenResult.idToken.isEmpty()) {
                return new CallVerificationResult(CallVerificationOutcome.NETWORK_UNAVAILABLE, "");
            }
            idToken = tokenResult.idToken;
        } else {
            return new CallVerificationResult(CallVerificationOutcome.SIGNED_OUT, "");
        }

        try {
            String base = useEmulator
                ? emulatorOrigin.replaceAll("/$", "")
                : "https://firestore.googleapis.com";
            String docUrl = base + "/v1/projects/" + URLEncoder.encode(projectId, "UTF-8")
                + "/databases/(default)/documents/calls/" + URLEncoder.encode(callId, "UTF-8");

            HttpResult resp = httpGetWithStatusAndRetry(docUrl, idToken, 4000);
            if (resp != null && (resp.statusCode == 401 || resp.statusCode == 403)
                && useEmulator && !apiKey.isEmpty() && !refreshToken.isEmpty()) {
                AuthTokenResult refreshed = exchangeRefreshTokenWithStatus(apiKey, refreshToken, authHost, prefs);
                if (refreshed.idToken != null && !refreshed.idToken.isEmpty()) {
                    resp = httpGetWithStatusAndRetry(docUrl, refreshed.idToken, 4000);
                }
            }
            if (resp == null) {
                return new CallVerificationResult(CallVerificationOutcome.NETWORK_UNAVAILABLE, "");
            }
            if (resp.statusCode == 404) {
                return new CallVerificationResult(CallVerificationOutcome.NOT_FOUND, "");
            }
            if (resp.statusCode == 401 || resp.statusCode == 403) {
                return new CallVerificationResult(CallVerificationOutcome.UNAUTHORIZED, "");
            }
            if (resp.statusCode == 200) {
                return verifyCallDocumentPayload(resp.body, signedInUid, cleanExpectedCallee);
            }
            return new CallVerificationResult(CallVerificationOutcome.NETWORK_UNAVAILABLE, "");
        } catch (Exception ignored) {
            return new CallVerificationResult(CallVerificationOutcome.NETWORK_UNAVAILABLE, "");
        }
    }

    /**
     * Checks live Firestore call status for incoming FCM payloads when background
     * credentials are present so cancelled/answered calls never ring late.
     * Returns null when verification is unavailable offline or unconfigured.
     */
    public static String fetchCallStatusInBackground(Context context, String callId) {
        CallVerificationResult result = verifyIncomingCallInBackground(context, callId, "");
        if (result.outcome == CallVerificationOutcome.RINGING
            || result.outcome == CallVerificationOutcome.TERMINAL) {
            return result.status;
        }
        return null;
    }

    static boolean isSignedInUser(Context context, String userId) {
        if (context == null || userId == null || userId.trim().isEmpty()) {
            return false;
        }
        SharedPreferences prefs = context.getApplicationContext()
            .getSharedPreferences(CaduxNotificationsPlugin.PREFS_NAME, Context.MODE_PRIVATE);
        String signedInUid = prefs.getString("uid", "").trim();
        return !signedInUid.isEmpty() && signedInUid.equals(userId.trim());
    }

    private static String sha256DocId(String value) throws Exception {
        MessageDigest digest = MessageDigest.getInstance("SHA-256");
        byte[] hash = digest.digest(value.getBytes(StandardCharsets.UTF_8));
        StringBuilder hex = new StringBuilder();
        for (byte b : hash) {
            hex.append(String.format("%02x", b));
        }
        return hex.substring(0, 40);
    }

    static final class TokenSyncPlan {
        final String upsertDocPath;
        final String deleteDocPath;

        TokenSyncPlan(String upsertDocPath, String deleteDocPath) {
            this.upsertDocPath = upsertDocPath;
            this.deleteDocPath = deleteDocPath;
        }
    }

    static TokenSyncPlan buildFcmTokenSyncPlan(
        String projectId,
        String uid,
        String fcmToken,
        String previousToken
    ) throws Exception {
        String docId = sha256DocId(fcmToken);
        String docPath = "projects/" + projectId + "/databases/(default)/documents/users/" + uid + "/notificationTokens/" + docId;
        String cleanPrev = previousToken != null ? previousToken.trim() : "";
        String deleteDocPath = null;
        if (!cleanPrev.isEmpty() && !cleanPrev.equals(fcmToken) && cleanPrev.length() <= 512) {
            String prevDocId = sha256DocId(cleanPrev);
            if (!prevDocId.equals(docId)) {
                deleteDocPath = "projects/" + projectId + "/databases/(default)/documents/users/" + uid + "/notificationTokens/" + prevDocId;
            }
        }
        return new TokenSyncPlan(docPath, deleteDocPath);
    }

    static JSONArray buildFcmTokenSyncWrites(
        String projectId,
        String uid,
        String fcmToken,
        String previousToken
    ) throws Exception {
        TokenSyncPlan plan = buildFcmTokenSyncPlan(projectId, uid, fcmToken, previousToken);
        JSONArray writes = new JSONArray();
        JSONObject write = new JSONObject()
            .put("update", new JSONObject()
                .put("name", plan.upsertDocPath)
                .put("fields", new JSONObject()
                    .put("token", new JSONObject().put("stringValue", fcmToken))
                    .put("platform", new JSONObject().put("stringValue", "android"))))
            .put("updateTransforms", new JSONArray()
                .put(new JSONObject().put("fieldPath", "updatedAt").put("setToServerValue", "REQUEST_TIME")));
        writes.put(write);

        if (plan.deleteDocPath != null && !plan.deleteDocPath.isEmpty()) {
            writes.put(new JSONObject().put("delete", plan.deleteDocPath));
        }
        return writes;
    }

    public static void syncFcmTokenInBackground(Context context, String fcmToken) {
        syncFcmTokenInBackground(context, fcmToken, "");
    }

    public static void syncFcmTokenInBackground(Context context, String fcmToken, String previousToken) {
        if (context == null || fcmToken == null || fcmToken.isEmpty() || fcmToken.length() > 512) {
            return;
        }
        Context appContext = context.getApplicationContext();
        BG_EXECUTOR.execute(() -> {
            try {
                SharedPreferences prefs = appContext.getSharedPreferences(CaduxNotificationsPlugin.PREFS_NAME, Context.MODE_PRIVATE);
                String apiKey = prefs.getString("apiKey", "");
                String projectId = prefs.getString("projectId", "");
                String uid = prefs.getString("uid", "");
                String refreshToken = prefs.getString("refreshToken", "");
                String emulatorOrigin = prefs.getString("emulatorFirestoreOrigin", "");
                if (projectId.isEmpty() || uid.isEmpty() || uid.contains("/")) {
                    return;
                }
                boolean useEmulator = isDebuggableBuild(appContext) && !emulatorOrigin.isEmpty();
                String idToken = useEmulator && !prefs.getString("idToken", "").isEmpty()
                    ? prefs.getString("idToken", "")
                    : (!apiKey.isEmpty() && !refreshToken.isEmpty()
                        ? exchangeRefreshToken(apiKey, refreshToken, isDebuggableBuild(appContext) ? prefs.getString("emulatorAuthOrigin", "") : "", prefs)
                        : null);
                if (idToken == null || idToken.isEmpty()) {
                    return;
                }
                JSONArray writes = buildFcmTokenSyncWrites(projectId, uid, fcmToken, previousToken);
                String tokenDocId = sha256DocId(fcmToken);
                String base = useEmulator
                    ? emulatorOrigin.replaceAll("/$", "")
                    : "https://firestore.googleapis.com";
                String commitUrl = base + "/v1/projects/" + URLEncoder.encode(projectId, "UTF-8") + "/databases/(default)/documents:commit";
                long syncStartedAt = SystemClock.elapsedRealtime();
                httpJson("POST", commitUrl, new JSONObject().put("writes", writes).toString(), idToken);
                Log.i(TAG, "fcm_token_sync stage=firestore_updated tokenDocId=" + tokenDocId
                    + " wallMs=" + System.currentTimeMillis()
                    + " durationMs=" + (SystemClock.elapsedRealtime() - syncStartedAt));
            } catch (Exception error) {
                Log.w(TAG, "fcm_token_sync stage=firestore_update_failed errorType="
                    + error.getClass().getSimpleName());
            }
        });
    }

    private static boolean isDebuggableBuild(Context context) {
        return (context.getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0;
    }

    private static AuthTokenResult exchangeRefreshTokenWithStatus(
        String apiKey,
        String refreshToken,
        String emulatorAuthOrigin,
        SharedPreferences prefs
    ) {
        for (int attempt = 0; attempt < 2; attempt++) {
            HttpURLConnection conn = null;
            try {
                String base = emulatorAuthOrigin != null && !emulatorAuthOrigin.isEmpty()
                    ? emulatorAuthOrigin.replaceAll("/$", "") + "/securetoken.googleapis.com"
                    : "https://securetoken.googleapis.com";
                String url = base + "/v1/token?key=" + URLEncoder.encode(apiKey, "UTF-8");
                String body = "grant_type=refresh_token&refresh_token=" + URLEncoder.encode(refreshToken, "UTF-8");
                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setRequestMethod("POST");
                conn.setDoOutput(true);
                conn.setConnectTimeout(6000);
                conn.setReadTimeout(6000);
                conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
                try (OutputStream out = conn.getOutputStream()) {
                    out.write(body.getBytes(StandardCharsets.UTF_8));
                }
                int code = conn.getResponseCode();
                if (code == 200) {
                    JSONObject json = new JSONObject(readAll(conn.getInputStream()));
                    String nextRefresh = json.optString("refresh_token", "");
                    if (!nextRefresh.isEmpty() && prefs != null && !nextRefresh.equals(refreshToken)) {
                        prefs.edit().putString("refreshToken", nextRefresh).apply();
                    }
                    String token = json.optString("id_token", "");
                    if (!token.isEmpty()) {
                        return new AuthTokenResult(token, false, false);
                    }
                    return new AuthTokenResult(null, false, true);
                }
                if (code == 400 || code == 401 || code == 403) {
                    return new AuthTokenResult(null, true, false);
                }
            } catch (Exception ignored) {
            } finally {
                if (conn != null) {
                    conn.disconnect();
                }
            }
            if (attempt == 0) {
                try {
                    Thread.sleep(350);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    break;
                }
            }
        }
        return new AuthTokenResult(null, false, true);
    }

    private static String exchangeRefreshToken(
        String apiKey,
        String refreshToken,
        String emulatorAuthOrigin,
        SharedPreferences prefs
    ) {
        return exchangeRefreshTokenWithStatus(apiKey, refreshToken, emulatorAuthOrigin, prefs).idToken;
    }

    private static HttpResult httpGetWithStatusAndRetry(String url, String idToken, int timeoutMs) {
        for (int attempt = 0; attempt < 2; attempt++) {
            HttpURLConnection conn = null;
            try {
                conn = (HttpURLConnection) new URL(url).openConnection();
                conn.setConnectTimeout(timeoutMs);
                conn.setReadTimeout(timeoutMs);
                conn.setRequestProperty("Authorization", "Bearer " + idToken);
                int code = conn.getResponseCode();
                if (code == 200) {
                    return new HttpResult(code, readAll(conn.getInputStream()));
                }
                if (code == 401 || code == 403 || code == 404) {
                    return new HttpResult(code, "");
                }
                if (attempt == 1) {
                    return new HttpResult(code, "");
                }
            } catch (IOException ignored) {
                if (attempt == 1) {
                    return null;
                }
            } finally {
                if (conn != null) {
                    conn.disconnect();
                }
            }
            try {
                Thread.sleep(350);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                return null;
            }
        }
        return null;
    }

    private static void httpJson(String method, String url, String body, String idToken) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setRequestMethod(method);
        conn.setDoOutput(true);
        conn.setConnectTimeout(8000);
        conn.setReadTimeout(8000);
        conn.setRequestProperty("Authorization", "Bearer " + idToken);
        conn.setRequestProperty("Content-Type", "application/json");
        try {
            try (OutputStream out = conn.getOutputStream()) {
                out.write(body.getBytes(StandardCharsets.UTF_8));
            }
            if (conn.getResponseCode() < 200 || conn.getResponseCode() >= 300) {
                throw new IOException("Firestore HTTP " + conn.getResponseCode());
            }
        } finally {
            conn.disconnect();
        }
    }

    private static String readAll(InputStream in) throws IOException {
        try (BufferedInputStream bis = new BufferedInputStream(in);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[4096];
            int len;
            while ((len = bis.read(buf)) != -1) {
                out.write(buf, 0, len);
            }
            return out.toString(StandardCharsets.UTF_8.name());
        }
    }
}
