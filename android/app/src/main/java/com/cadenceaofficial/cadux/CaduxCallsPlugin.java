package com.cadenceaofficial.cadux;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

@CapacitorPlugin(
    name = "CaduxCalls",
    permissions = {
        @Permission(strings = { Manifest.permission.RECORD_AUDIO }, alias = "microphone"),
        @Permission(strings = { Manifest.permission.CAMERA }, alias = "camera"),
        @Permission(strings = { Manifest.permission.RECORD_AUDIO, Manifest.permission.CAMERA }, alias = "callMedia")
    }
)
public class CaduxCallsPlugin extends Plugin {

    static final String CALL_CHANNEL_ID = "cadux_calls";
    private boolean pendingVideoRequest = false;

    @Override
    public void load() {
        super.load();
        ensureCallChannel(getContext());
    }

    @PluginMethod
    public void ensureMediaPermissions(PluginCall call) {
        boolean needsVideo = Boolean.TRUE.equals(call.getBoolean("video", false));
        Context context = getContext();
        if (context == null) {
            resolveMediaPermissions(call, false, false);
            return;
        }
        boolean hasAudio = hasPermission(context, Manifest.permission.RECORD_AUDIO);
        boolean hasCamera = !needsVideo || hasPermission(context, Manifest.permission.CAMERA);
        if (hasAudio && hasCamera) {
            resolveMediaPermissions(call, true, hasPermission(context, Manifest.permission.CAMERA));
            return;
        }

        Bridge bridge = getBridge();
        if (bridge == null) {
            resolveMediaPermissions(call, hasAudio, hasPermission(context, Manifest.permission.CAMERA));
            return;
        }
        pendingVideoRequest = needsVideo;
        bridge.executeOnMainThread(() -> {
            Activity activity = getActivity();
            if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
                resolveMediaPermissions(call, false, false);
                return;
            }
            String alias = needsVideo ? "callMedia" : "microphone";
            requestPermissionForAlias(alias, call, "mediaPermissionCallback");
        });
    }

    @PermissionCallback
    private void mediaPermissionCallback(PluginCall call) {
        if (call == null) return;
        Context context = getContext();
        boolean audioGranted = (context != null && hasPermission(context, Manifest.permission.RECORD_AUDIO))
            || getPermissionState("microphone") == PermissionState.GRANTED
            || getPermissionState("callMedia") == PermissionState.GRANTED;
        boolean cameraGranted = !pendingVideoRequest
            || (context != null && hasPermission(context, Manifest.permission.CAMERA))
            || getPermissionState("camera") == PermissionState.GRANTED
            || getPermissionState("callMedia") == PermissionState.GRANTED;
        resolveMediaPermissions(call, audioGranted, cameraGranted);
    }

    @PluginMethod
    public void setAudioRoute(PluginCall call) {
        boolean active = Boolean.TRUE.equals(call.getBoolean("active", true));
        boolean speaker = Boolean.TRUE.equals(call.getBoolean("speaker", false));
        Context context = getContext();
        if (context == null) {
            call.resolve();
            return;
        }
        try {
            AudioManager audioManager = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
            if (audioManager != null) {
                if (!active) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                        audioManager.clearCommunicationDevice();
                    }
                    audioManager.setSpeakerphoneOn(false);
                    audioManager.setMode(AudioManager.MODE_NORMAL);
                } else {
                    audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                        int desiredType = speaker ? AudioDeviceInfo.TYPE_BUILTIN_SPEAKER : AudioDeviceInfo.TYPE_BUILTIN_EARPIECE;
                        AudioDeviceInfo targetDevice = null;
                        for (AudioDeviceInfo device : audioManager.getAvailableCommunicationDevices()) {
                            if (device.getType() == desiredType) {
                                targetDevice = device;
                                break;
                            }
                        }
                        if (targetDevice != null) {
                            audioManager.setCommunicationDevice(targetDevice);
                        } else {
                            audioManager.setSpeakerphoneOn(speaker);
                        }
                    } else {
                        audioManager.setSpeakerphoneOn(speaker);
                    }
                }
            }
        } catch (Exception ignored) {
        }
        JSObject result = new JSObject();
        result.put("speaker", speaker);
        call.resolve(result);
    }

    @PluginMethod
    public void showIncomingCallNotification(PluginCall call) {
        String callId = call.getString("callId", "");
        String conversationId = call.getString("conversationId", "");
        String callerName = call.getString("callerName", "Cadux");
        String callType = "video".equals(call.getString("callType", "audio")) ? "video" : "audio";
        Context context = getContext();
        if (context == null || callId.isEmpty()) {
            call.resolve();
            return;
        }
        postIncomingCallNotification(context, callId, conversationId, callerName, callType);
        call.resolve();
    }

    @PluginMethod
    public void clearCallNotification(PluginCall call) {
        String callId = call.getString("callId", "");
        Context context = getContext();
        if (context != null && !callId.isEmpty()) {
            try {
                NotificationManagerCompat.from(context).cancel(callNotificationIdFor(callId));
            } catch (Exception ignored) {
            }
        }
        call.resolve();
    }

    static boolean hasPermission(Context context, String permission) {
        return context != null && ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED;
    }

    static void ensureCallChannel(Context context) {
        if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        try {
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager == null || manager.getNotificationChannel(CALL_CHANNEL_ID) != null) return;
            NotificationChannel channel = new NotificationChannel(
                CALL_CHANNEL_ID,
                "Calls",
                NotificationManager.IMPORTANCE_HIGH
            );
            channel.setDescription("Incoming one-to-one Cadux voice and video calls");
            channel.enableVibration(true);
            channel.setLockscreenVisibility(android.app.Notification.VISIBILITY_PUBLIC);
            Uri ringtone = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
            if (ringtone != null) {
                channel.setSound(
                    ringtone,
                    new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build()
                );
            }
            manager.createNotificationChannel(channel);
        } catch (Exception ignored) {
        }
    }

    static void postIncomingCallNotification(
        Context context,
        String callId,
        String conversationId,
        String callerName,
        String callType
    ) {
        if (context == null || callId == null || callId.isEmpty()) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && !hasPermission(context, Manifest.permission.POST_NOTIFICATIONS)) {
            return;
        }
        try {
            ensureCallChannel(context);
            int notifId = callNotificationIdFor(callId);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;

            Intent viewIntent = createCallActionIntent(context, callId, conversationId, "view");
            PendingIntent contentIntent = PendingIntent.getActivity(context, notifId, viewIntent, flags);

            Intent acceptIntent = createCallActionIntent(context, callId, conversationId, "accept");
            PendingIntent acceptPending = PendingIntent.getActivity(context, notifId + 1, acceptIntent, flags);

            Intent rejectIntent = createCallActionIntent(context, callId, conversationId, "reject");
            PendingIntent rejectPending = PendingIntent.getActivity(context, notifId + 2, rejectIntent, flags);

            String title = callerName != null && !callerName.isEmpty() ? callerName : "Cadux";
            String label = "video".equals(callType) ? "Incoming video call" : "Incoming voice call";

            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CALL_CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_cadux)
                .setContentTitle(title)
                .setContentText(label)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setAutoCancel(true)
                .setContentIntent(contentIntent)
                .setFullScreenIntent(contentIntent, true)
                .addAction(0, "Accept", acceptPending)
                .addAction(0, "Reject", rejectPending);

            NotificationManagerCompat.from(context).notify(notifId, builder.build());
        } catch (Exception ignored) {
        }
    }

    static Intent createCallActionIntent(Context context, String callId, String conversationId, String action) {
        Uri uri = Uri.parse("cadux://open-call/" + Uri.encode(callId))
            .buildUpon()
            .appendQueryParameter("action", action)
            .appendQueryParameter("conversationId", conversationId != null ? conversationId : "")
            .build();
        Intent intent = new Intent(Intent.ACTION_VIEW, uri, context, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return intent;
    }

    static int callNotificationIdFor(String callId) {
        String key = callId != null ? callId : "";
        return 210000 + (int) (Math.abs((long) key.hashCode()) % 100000L);
    }

    private static void resolveMediaPermissions(PluginCall call, boolean audioGranted, boolean cameraGranted) {
        JSObject result = new JSObject();
        result.put("audioGranted", audioGranted);
        result.put("videoGranted", cameraGranted);
        result.put("granted", audioGranted && cameraGranted);
        call.resolve(result);
    }
}
