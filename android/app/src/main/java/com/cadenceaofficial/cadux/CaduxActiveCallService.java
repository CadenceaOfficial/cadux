package com.cadenceaofficial.cadux;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;

/**
 * Foreground service maintaining active CADUX voice/video calls with an
 * ongoing notification, synchronized Mute / End / Return actions, and strict
 * Android 14+ microphone/camera while-in-use foreground service typing.
 */
public class CaduxActiveCallService extends Service {

    static final String ACTIVE_CALL_CHANNEL_ID = "cadux_active_calls_v1";
    static final int NOTIFICATION_ID = 220101;

    static final String ACTION_START_OR_UPDATE = "com.cadenceaofficial.cadux.ACTION_START_OR_UPDATE_ACTIVE_CALL";
    static final String ACTION_STOP = "com.cadenceaofficial.cadux.ACTION_STOP_ACTIVE_CALL";

    static final String EXTRA_CALL_ID = "callId";
    static final String EXTRA_CONVERSATION_ID = "conversationId";
    static final String EXTRA_PEER_NAME = "peerName";
    static final String EXTRA_CALL_TYPE = "callType";
    static final String EXTRA_CONNECTED = "connected";
    static final String EXTRA_CONNECTED_AT_MS = "connectedAtMs";
    static final String EXTRA_MIC_MUTED = "micMuted";
    static final String EXTRA_CAMERA_ENABLED = "cameraEnabled";
    static final String EXTRA_STATUS_LABEL = "statusLabel";

    private static volatile boolean running = false;
    private static volatile String activeCallId = "";
    private static volatile int notificationGeneration = 0;

    static boolean isRunning() {
        return running;
    }

    static String getActiveCallId() {
        return activeCallId;
    }

    /**
     * Resolves eligible Android foreground-service flags cleanly.
     * Never requests phoneCall FGS; includes camera only when actively permitted in foreground.
     */
    static int resolveForegroundServiceTypes(
        String callType,
        boolean hasMicPermission,
        boolean hasCameraPermission,
        boolean cameraEnabled,
        boolean allowCameraType
    ) {
        if (!hasMicPermission) {
            return 0;
        }
        int types = ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE;
        if ("video".equals(callType) && hasCameraPermission && cameraEnabled && allowCameraType) {
            types |= ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA;
        }
        return types;
    }

    static String formatOngoingNotificationBody(
        String callType,
        boolean connected,
        boolean micMuted,
        String statusLabel
    ) {
        String kindLabel = "video".equals(callType) ? "Video call" : "Voice call";
        String state = (statusLabel != null && !statusLabel.trim().isEmpty())
            ? statusLabel.trim()
            : (connected ? "Connected" : "Connecting…");
        if (micMuted) {
            return kindLabel + " · " + state + " · Muted";
        }
        return kindLabel + " · " + state;
    }

    static StartOutcome startOrUpdate(
        Context context,
        String callId,
        String conversationId,
        String peerName,
        String callType,
        boolean connected,
        long connectedAtMs,
        boolean micMuted,
        boolean cameraEnabled,
        String statusLabel,
        boolean appInForeground
    ) {
        if (context == null || callId == null || callId.trim().isEmpty()) {
            return new StartOutcome(false, "invalid-call");
        }
        String cleanCallId = callId.trim();
        boolean hasMic = CaduxCallsPlugin.hasPermission(context, Manifest.permission.RECORD_AUDIO);
        boolean hasCamera = CaduxCallsPlugin.hasPermission(context, Manifest.permission.CAMERA);
        int types = resolveForegroundServiceTypes(callType, hasMic, hasCamera, cameraEnabled, appInForeground);
        if (types == 0) {
            return new StartOutcome(false, "microphone-permission-missing");
        }
        if (!running && !appInForeground) {
            return new StartOutcome(false, "app-not-in-foreground");
        }

        Intent intent = new Intent(context.getApplicationContext(), CaduxActiveCallService.class);
        intent.setAction(ACTION_START_OR_UPDATE);
        intent.putExtra(EXTRA_CALL_ID, cleanCallId);
        intent.putExtra(EXTRA_CONVERSATION_ID, conversationId != null ? conversationId.trim() : "");
        intent.putExtra(EXTRA_PEER_NAME, peerName != null && !peerName.trim().isEmpty() ? peerName.trim() : "Cadux member");
        intent.putExtra(EXTRA_CALL_TYPE, "video".equals(callType) ? "video" : "audio");
        intent.putExtra(EXTRA_CONNECTED, connected);
        intent.putExtra(EXTRA_CONNECTED_AT_MS, connectedAtMs);
        intent.putExtra(EXTRA_MIC_MUTED, micMuted);
        intent.putExtra(EXTRA_CAMERA_ENABLED, cameraEnabled);
        intent.putExtra(EXTRA_STATUS_LABEL, statusLabel != null ? statusLabel : "");

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !running) {
                context.getApplicationContext().startForegroundService(intent);
            } else {
                context.getApplicationContext().startService(intent);
            }
            return new StartOutcome(true, (types & ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA) != 0 ? "microphone|camera" : "microphone");
        } catch (Exception ex) {
            return new StartOutcome(false, ex.getClass().getSimpleName());
        }
    }

    static void stopServiceCleanly(Context context, String expectedCallId) {
        if (context == null) return;
        if (expectedCallId != null && !expectedCallId.isEmpty() && !activeCallId.isEmpty() && !expectedCallId.equals(activeCallId)) {
            return;
        }
        activeCallId = "";
        running = false;
        CaduxCallCoordinator.setOngoingCallId("");
        try {
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager != null) {
                manager.cancel(NOTIFICATION_ID);
            }
        } catch (Exception ignored) {
        }
        try {
            context.getApplicationContext().stopService(new Intent(context.getApplicationContext(), CaduxActiveCallService.class));
        } catch (Exception ignored) {
        }
    }

    static final class StartOutcome {
        final boolean running;
        final String detail;

        StartOutcome(boolean running, String detail) {
            this.running = running;
            this.detail = detail;
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            stopForegroundAndSelf();
            return START_NOT_STICKY;
        }

        if (intent == null) {
            stopForegroundAndSelf();
            return START_NOT_STICKY;
        }

        String callId = safeExtra(intent, EXTRA_CALL_ID);
        if (callId.isEmpty()) {
            stopForegroundAndSelf();
            return START_NOT_STICKY;
        }

        String conversationId = safeExtra(intent, EXTRA_CONVERSATION_ID);
        String peerName = safeExtra(intent, EXTRA_PEER_NAME);
        if (peerName.isEmpty()) peerName = "Cadux member";
        String callType = "video".equals(safeExtra(intent, EXTRA_CALL_TYPE)) ? "video" : "audio";
        boolean connected = intent.getBooleanExtra(EXTRA_CONNECTED, false);
        long connectedAtMs = intent.getLongExtra(EXTRA_CONNECTED_AT_MS, 0L);
        boolean micMuted = intent.getBooleanExtra(EXTRA_MIC_MUTED, false);
        boolean cameraEnabled = intent.getBooleanExtra(EXTRA_CAMERA_ENABLED, false);
        String statusLabel = safeExtra(intent, EXTRA_STATUS_LABEL);

        boolean hasMic = CaduxCallsPlugin.hasPermission(this, Manifest.permission.RECORD_AUDIO);
        boolean hasCamera = CaduxCallsPlugin.hasPermission(this, Manifest.permission.CAMERA);
        int fgTypes = resolveForegroundServiceTypes(callType, hasMic, hasCamera, cameraEnabled, CaduxCallsPlugin.isActivityForeground());
        if (fgTypes == 0) {
            stopForegroundAndSelf();
            return START_NOT_STICKY;
        }

        ensureActiveChannel();
        int generation = ++notificationGeneration;
        Notification notification = buildOngoingNotification(
            callId,
            conversationId,
            peerName,
            callType,
            connected,
            connectedAtMs,
            micMuted,
            statusLabel,
            generation
        );

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, fgTypes);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            running = true;
            activeCallId = callId;
            CaduxCallCoordinator.setOngoingCallId(callId);
        } catch (Exception ignored) {
            running = false;
            activeCallId = "";
            CaduxCallCoordinator.setOngoingCallId("");
            stopSelf();
        }
        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        activeCallId = "";
        CaduxCallCoordinator.setOngoingCallId("");
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private void stopForegroundAndSelf() {
        running = false;
        activeCallId = "";
        CaduxCallCoordinator.setOngoingCallId("");
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
        } catch (Exception ignored) {
        }
        stopSelf();
    }

    private void ensureActiveChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        try {
            NotificationManager manager = getSystemService(NotificationManager.class);
            if (manager == null || manager.getNotificationChannel(ACTIVE_CALL_CHANNEL_ID) != null) return;
            NotificationChannel channel = new NotificationChannel(
                ACTIVE_CALL_CHANNEL_ID,
                "Ongoing Calls",
                NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Active Cadux voice and video calls");
            channel.setSound(null, null);
            channel.enableVibration(false);
            channel.setShowBadge(false);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            manager.createNotificationChannel(channel);
        } catch (Exception ignored) {
        }
    }

    private Notification buildOngoingNotification(
        String callId,
        String conversationId,
        String peerName,
        String callType,
        boolean connected,
        long connectedAtMs,
        boolean micMuted,
        String statusLabel,
        int generation
    ) {
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;

        Intent focusIntent = CaduxCallsPlugin.createMainCallActionIntent(this, callId, conversationId, "focus");
        PendingIntent returnPending = PendingIntent.getActivity(this, NOTIFICATION_ID + 1, focusIntent, piFlags);

        Intent muteIntent = new Intent(this, CaduxCallActionReceiver.class);
        muteIntent.setAction(CaduxCallActionReceiver.ACTION_TOGGLE_CALL_MUTE);
        muteIntent.putExtra(CaduxCallActionReceiver.EXTRA_CALL_ID, callId);
        muteIntent.putExtra(CaduxCallActionReceiver.EXTRA_CONVERSATION_ID, conversationId);
        muteIntent.putExtra(CaduxCallActionReceiver.EXTRA_GENERATION, generation);
        PendingIntent mutePending = PendingIntent.getBroadcast(this, NOTIFICATION_ID + 2, muteIntent, piFlags);

        Intent endIntent = new Intent(this, CaduxCallActionReceiver.class);
        endIntent.setAction(CaduxCallActionReceiver.ACTION_END_ACTIVE_CALL);
        endIntent.putExtra(CaduxCallActionReceiver.EXTRA_CALL_ID, callId);
        endIntent.putExtra(CaduxCallActionReceiver.EXTRA_CONVERSATION_ID, conversationId);
        PendingIntent endPending = PendingIntent.getBroadcast(this, NOTIFICATION_ID + 3, endIntent, piFlags);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, ACTIVE_CALL_CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_cadux)
            .setContentTitle(peerName)
            .setContentText(formatOngoingNotificationBody(callType, connected, micMuted, statusLabel))
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setAutoCancel(false)
            .setSilent(true)
            .setContentIntent(returnPending)
            .addAction(0, "Return", returnPending)
            .addAction(0, micMuted ? "Unmute" : "Mute", mutePending)
            .addAction(0, "End call", endPending);

        if (connected && connectedAtMs > 0L) {
            builder.setUsesChronometer(true)
                .setShowWhen(true)
                .setWhen(connectedAtMs);
        } else {
            builder.setUsesChronometer(false)
                .setShowWhen(false);
        }

        return builder.build();
    }

    private static String safeExtra(Intent intent, String key) {
        String value = intent.getStringExtra(key);
        return value != null ? value.trim() : "";
    }
}
