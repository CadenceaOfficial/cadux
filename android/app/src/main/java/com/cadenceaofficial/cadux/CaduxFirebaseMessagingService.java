package com.cadenceaofficial.cadux;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;
import com.google.firebase.messaging.FirebaseMessagingService;
import com.google.firebase.messaging.RemoteMessage;
import java.util.Map;
import org.json.JSONArray;

/**
 * Handles high-priority data-only FCM notifications for incoming calls,
 * terminal call-state cancellations, background messages, and FCM token refresh.
 */
public class CaduxFirebaseMessagingService extends FirebaseMessagingService {

    private static final String TAG = "CaduxFcmService";

    @Override
    public void onNewToken(String token) {
        super.onNewToken(token);
        if (token == null || token.isEmpty()) {
            return;
        }
        Context context = getApplicationContext();
        SharedPreferences prefs = context.getSharedPreferences(CaduxNotificationsPlugin.PREFS_NAME, Context.MODE_PRIVATE);
        String previousToken = prefs.getString("fcmToken", "");
        prefs.edit()
            .putString("fcmToken", token)
            .apply();
        Log.d(TAG, "FCM registration token rotated=" + (!previousToken.isEmpty() && !previousToken.equals(token)));
        CaduxCallCoordinator.syncFcmTokenInBackground(context, token, previousToken);
        CaduxNotificationsPlugin.notifyTokenRefreshedIfLoaded(token, previousToken);
    }

    @Override
    public void onMessageReceived(RemoteMessage remoteMessage) {
        super.onMessageReceived(remoteMessage);
        if (remoteMessage == null) {
            return;
        }
        Map<String, String> data = remoteMessage.getData();
        if (data == null || data.isEmpty()) {
            Log.d(TAG, "Ignoring empty FCM remoteMessage");
            return;
        }

        String type = safe(data.get("type"));
        String traceCallId = safe(data.get("callId"));
        long receivedWallMs = System.currentTimeMillis();
        long receivedElapsedMs = SystemClock.elapsedRealtime();
        if ("incoming_call".equals(type)) {
            long fcmSentWallMs = remoteMessage.getSentTime();
            Log.i(TAG, "call_delivery_stage stage=android_received callId=" + traceCallId
                + " wallMs=" + receivedWallMs + " elapsedMs=" + receivedElapsedMs
                + " fcmSentWallMs=" + fcmSentWallMs
                + " sinceFcmSentMs=" + (fcmSentWallMs > 0L ? Math.max(0L, receivedWallMs - fcmSentWallMs) : -1L)
                + " originalPriority=" + remoteMessage.getOriginalPriority()
                + " deliveredPriority=" + remoteMessage.getPriority());
        }
        Context context = getApplicationContext();
        if ("call_state".equals(type)) {
            String callId = safe(data.get("callId"));
            String status = safe(data.get("status"));
            if (!callId.isEmpty() && !"ringing".equals(status)) {
                Log.d(TAG, "Dismissing incoming call UI from call_state push callId=" + callId + " status=" + status);
                CaduxCallCoordinator.dismissIncomingCallUi(context, callId);
            }
            return;
        }

        SharedPreferences prefs = context.getSharedPreferences(CaduxNotificationsPlugin.PREFS_NAME, Context.MODE_PRIVATE);
        if (!prefs.getBoolean("notificationsEnabled", true)) {
            Log.d(TAG, "Suppressed push type=" + type + " because notificationsEnabled=false");
            return;
        }

        if ("incoming_call".equals(type)) {
            handleIncomingCallPush(context, prefs, data, receivedElapsedMs);
            return;
        }

        if ("media_available".equals(type)) {
            handleMediaAvailablePush(context, prefs, data);
            return;
        }

        handleMessagePush(context, prefs, data);
    }

    private static void handleIncomingCallPush(Context context, SharedPreferences prefs, Map<String, String> data, long receivedElapsedMs) {
        String callId = safe(data.get("callId"));
        String conversationId = safe(data.get("conversationId"));
        String callerId = safe(data.get("callerId"));
        String calleeId = safe(data.get("calleeId"));
        if (callId.isEmpty() || calleeId.isEmpty() || conversationId.isEmpty()) {
            Log.w(TAG, "Ignoring malformed incoming_call push callId=" + callId);
            return;
        }
        if (!CaduxCallCoordinator.isSignedInUser(context, calleeId)) {
            Log.d(TAG, "Ignoring incoming_call push callId=" + callId + " reason=wrong_or_signed_out_account");
            return;
        }
        if (isConversationMuted(prefs, conversationId)) {
            Log.d(TAG, "Ignoring incoming_call push callId=" + callId + " reason=muted");
            return;
        }
        if (CaduxCallCoordinator.wasCallHandled(context, callId)) {
            Log.d(TAG, "Ignoring incoming_call push callId=" + callId + " reason=already_handled");
            return;
        }
        if (CaduxCallCoordinator.hasOngoingCall() && !callId.equals(CaduxCallCoordinator.getOngoingCallId())) {
            Log.d(TAG, "Ignoring incoming_call push callId=" + callId + " reason=ongoing_call");
            return;
        }
        if (!callerId.isEmpty() && CaduxCallCoordinator.isSignedInUser(context, callerId)) {
            Log.d(TAG, "Ignoring incoming_call push callId=" + callId + " reason=self_caller");
            return;
        }

        long now = System.currentTimeMillis();
        long expiresAtMs = parseLong(data.get("expiresAtMs"), 0L);
        if (expiresAtMs <= 0L) {
            long createdAtMs = parseLong(data.get("createdAtMs"), now);
            expiresAtMs = createdAtMs + CaduxCallCoordinator.DEFAULT_CALL_RING_TTL_MS;
        }
        if (CaduxCallCoordinator.isCallExpired(expiresAtMs, now)) {
            Log.d(TAG, "Ignoring expired incoming_call push callId=" + callId);
            return;
        }

        // Keep CPU awake briefly while posting the native notification and waking call UI.
        PowerManager.WakeLock wakeLock = null;
        try {
            PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "cadux:incoming_call_wake");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire(10_000L);
            }
        } catch (Exception wakeErr) {
            Log.w(TAG, "Could not acquire incoming call wake lock", wakeErr);
        }

        try {
            // Display first. Never block FCM's short delivery callback on token refresh or a
            // Firestore round trip; those can take longer than the remaining ring window.
            String callerName = safe(data.get("callerName"));
            String callerAvatarEmoji = safe(data.get("callerAvatarEmoji"));
            String callerAvatarUrl = safe(data.get("callerAvatarUrl"));
            String callType = "video".equals(data.get("callType")) ? "video" : "audio";

            Log.d(TAG, "Dispatching incoming_call push callId=" + callId + " type=" + callType);
            CaduxCallsPlugin.postIncomingCallNotification(
                context,
                callId,
                conversationId,
                callerName.isEmpty() ? "Cadux member" : callerName,
                callerAvatarEmoji.isEmpty() ? "🙂" : callerAvatarEmoji,
                callerAvatarUrl,
                callType,
                expiresAtMs
            );
            Log.i(TAG, "call_delivery_stage stage=android_notification_requested callId=" + callId
                + " wallMs=" + System.currentTimeMillis() + " elapsedMs=" + SystemClock.elapsedRealtime()
                + " sinceReceiveMs=" + (SystemClock.elapsedRealtime() - receivedElapsedMs));

            // Reconcile stale/cancelled records asynchronously. A call_state push and expiry
            // remain the fast path; this read can dismiss a stale notification but never delays it.
            CALL_VERIFY_EXECUTOR.execute(() -> {
                long verifyStarted = SystemClock.elapsedRealtime();
                CaduxCallCoordinator.CallVerificationResult verification =
                    CaduxCallCoordinator.verifyIncomingCallInBackground(context, callId, calleeId);
                Log.i(TAG, "call_delivery_stage stage=async_call_verification callId=" + callId
                    + " outcome=" + verification.outcome + " elapsedMs="
                    + (SystemClock.elapsedRealtime() - verifyStarted));
                if (verification.shouldDismissUi()) {
                    CaduxCallCoordinator.dismissIncomingCallUi(context, callId);
                }
            });
        } finally {
            if (wakeLock != null && wakeLock.isHeld()) {
                try {
                    wakeLock.release();
                } catch (Exception ignored) {
                }
            }
        }
    }

    private static final java.util.concurrent.ExecutorService CALL_VERIFY_EXECUTOR =
        java.util.concurrent.Executors.newSingleThreadExecutor();

    private static void handleMessagePush(Context context, SharedPreferences prefs, Map<String, String> data) {
        String conversationId = safe(data.get("conversationId"));
        String messageId = safe(data.get("messageId"));
        String senderName = safe(data.get("senderName"));
        String conversationTitle = safe(data.get("conversationTitle"));
        String previewText = safe(data.get("previewText"));
        boolean isGroup = "true".equals(data.get("isGroup"));
        if (conversationId.isEmpty() || previewText.isEmpty() || isConversationMuted(prefs, conversationId)) {
            return;
        }
        if (!messageId.isEmpty()) {
            String prev = prefs.getString("notified_" + conversationId, "");
            if (messageId.equals(prev)) {
                return;
            }
            prefs.edit().putString("notified_" + conversationId, messageId).apply();
        }
        boolean showPreview = prefs.getBoolean("showMessagePreview", true);
        String body = showPreview ? previewText : "New message";
        CaduxNotificationsPlugin.postMessageNotification(
            context,
            conversationId,
            senderName.isEmpty() ? "Cadux" : senderName,
            conversationTitle.isEmpty() ? senderName : conversationTitle,
            body,
            isGroup
        );
    }

    private static void handleMediaAvailablePush(Context context, SharedPreferences prefs, Map<String, String> data) {
        String recipientUid = safe(data.get("recipientUid"));
        String signedInUid = safe(prefs.getString("uid", ""));
        if (signedInUid.isEmpty() || (!recipientUid.isEmpty() && !signedInUid.equals(recipientUid))) {
            return;
        }

        String conversationId = safe(data.get("conversationId"));
        String mediaId = safe(data.get("mediaId"));
        String senderId = safe(data.get("senderId"));
        String mediaCategory = safe(data.get("mediaCategory"));
        String conversationTitle = safe(data.get("conversationTitle"));
        boolean isGroup = "true".equals(data.get("isGroup"));

        if (!conversationId.isEmpty() && isConversationMuted(prefs, conversationId)) {
            return;
        }

        // Always wake WorkManager to reconcile pending media deliveries even when push metadata is redacted.
        CaduxMediaPlugin.scheduleBackgroundSync(context, conversationId, mediaId);

        if (conversationId.isEmpty() || (!senderId.isEmpty() && signedInUid.equals(senderId))) {
            return;
        }
        if (!mediaId.isEmpty()) {
            String prev = prefs.getString("notified_media_" + conversationId, "");
            if (mediaId.equals(prev)) {
                return;
            }
            prefs.edit().putString("notified_media_" + conversationId, mediaId).apply();
        }

        boolean allowPreview = prefs.getBoolean("showMessagePreview", true)
            && !"false".equals(data.get("showPreview"));
        String body = CaduxMediaStore.formatMediaNotificationBody("", mediaCategory, allowPreview);
        String senderLabel = !conversationTitle.isEmpty() ? conversationTitle : "Cadux";
        CaduxNotificationsPlugin.postMessageNotification(
            context,
            conversationId,
            senderLabel,
            conversationTitle.isEmpty() ? senderLabel : conversationTitle,
            body,
            isGroup
        );
    }

    private static boolean isConversationMuted(SharedPreferences prefs, String conversationId) {
        if (conversationId == null || conversationId.isEmpty()) {
            return false;
        }
        try {
            JSONArray muted = new JSONArray(prefs.getString("mutedConversationIds", "[]"));
            for (int i = 0; i < muted.length(); i++) {
                if (conversationId.equals(muted.optString(i, ""))) {
                    return true;
                }
            }
        } catch (Exception ignored) {
        }
        return false;
    }

    private static String safe(String value) {
        return value != null ? value.trim() : "";
    }

    private static long parseLong(String value, long fallback) {
        if (value == null || value.isEmpty()) {
            return fallback;
        }
        try {
            return Long.parseLong(value.trim());
        } catch (NumberFormatException ignored) {
            return fallback;
        }
    }
}
