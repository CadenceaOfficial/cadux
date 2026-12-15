package com.cadenceaofficial.cadux;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import org.json.JSONArray;

@CapacitorPlugin(
    name = "CaduxNotifications",
    permissions = {
        @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications")
    }
)
public class CaduxNotificationsPlugin extends Plugin {

    static final String CHANNEL_ID = "cadux_messages";
    static final String PREFS_NAME = "cadux_bg_sync";
    private static final int SYNC_JOB_ID = 4102;

    @Override
    public void load() {
        super.load();
        try {
            Context context = getContext();
            if (context != null) {
                ensureChannel(context);
            }
        } catch (Exception ignored) {
        }
    }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                resolvePermission(call, true);
                return;
            }
            Context context = getContext();
            if (context == null) {
                resolvePermission(call, false);
                return;
            }
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
                resolvePermission(call, true);
                return;
            }
            Bridge bridge = getBridge();
            if (bridge == null) {
                resolvePermission(call, false);
                return;
            }
            bridge.executeOnMainThread(() -> {
                try {
                    Activity activity = getActivity();
                    if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
                        resolvePermission(call, false);
                        return;
                    }
                    requestPermissionForAlias("notifications", call, "notificationsPermissionCallback");
                } catch (Exception error) {
                    resolvePermission(call, false);
                }
            });
        } catch (Exception error) {
            resolvePermission(call, false);
        }
    }

    @PermissionCallback
    private void notificationsPermissionCallback(PluginCall call) {
        if (call == null) return;
        try {
            Context context = getContext();
            boolean granted = (context != null
                && Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)
                || getPermissionState("notifications") == PermissionState.GRANTED;
            resolvePermission(call, granted);
        } catch (Exception error) {
            resolvePermission(call, false);
        }
    }

    private static void resolvePermission(PluginCall call, boolean granted) {
        if (call == null) return;
        JSObject result = new JSObject();
        result.put("granted", granted);
        call.resolve(result);
    }

    @PluginMethod
    public void showMessageNotification(PluginCall call) {
        try {
            String conversationId = call.getString("conversationId", "");
            String senderName = call.getString("senderName", "Cadux");
            String conversationTitle = call.getString("conversationTitle", senderName);
            String messageText = call.getString("messageText", "");
            String messageId = call.getString("messageId", "");
            boolean isGroup = Boolean.TRUE.equals(call.getBoolean("isGroup", false));

            Context context = getContext();
            if (context == null || conversationId.isEmpty() || messageText.isEmpty()) {
                call.resolve();
                return;
            }

            if (!messageId.isEmpty()) {
                context
                    .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString("notified_" + conversationId, messageId)
                    .apply();
            }

            postMessageNotification(context, conversationId, senderName, conversationTitle, messageText, isGroup);
        } catch (Exception ignored) {
        }
        call.resolve();
    }

    @PluginMethod
    public void markLastNotifiedMessage(PluginCall call) {
        try {
            Context context = getContext();
            String conversationId = call.getString("conversationId", "");
            String messageId = call.getString("messageId", "");
            if (context != null && !conversationId.isEmpty() && !messageId.isEmpty()) {
                context
                    .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString("notified_" + conversationId, messageId)
                    .apply();
            }
        } catch (Exception ignored) {
        }
        call.resolve();
    }

    @PluginMethod
    public void clearConversationNotification(PluginCall call) {
        try {
            Context context = getContext();
            String conversationId = call.getString("conversationId", "");
            if (context != null && !conversationId.isEmpty()) {
                NotificationManagerCompat.from(context).cancel(notificationIdFor(conversationId));
            }
        } catch (Exception ignored) {
        }
        call.resolve();
    }

    @PluginMethod
    public void syncBackgroundCredentials(PluginCall call) {
        try {
            Context context = getContext();
            String apiKey = call.getString("apiKey", "");
            String projectId = call.getString("projectId", "");
            String uid = call.getString("uid", "");
            String refreshToken = call.getString("refreshToken", "");

            if (context == null || apiKey.isEmpty() || projectId.isEmpty() || uid.isEmpty() || refreshToken.isEmpty()) {
                call.resolve();
                return;
            }

            SharedPreferences prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            prefs
                .edit()
                .putString("apiKey", apiKey)
                .putString("projectId", projectId)
                .putString("uid", uid)
                .putString("refreshToken", refreshToken)
                .apply();

            scheduleSyncJob(context);
        } catch (Exception ignored) {
        }
        call.resolve();
    }

    @PluginMethod
    public void syncNotificationPreferences(PluginCall call) {
        try {
            Context context = getContext();
            if (context != null) {
                boolean enabled = Boolean.TRUE.equals(call.getBoolean("notificationsEnabled", true));
                boolean showPreview = Boolean.TRUE.equals(call.getBoolean("showMessagePreview", true));
                JSArray muted = call.getArray("mutedConversationIds", new JSArray());
                JSONArray mutedJson = muted != null ? muted : new JSONArray();
                context
                    .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putBoolean("notificationsEnabled", enabled)
                    .putBoolean("showMessagePreview", showPreview)
                    .putString("mutedConversationIds", mutedJson.toString())
                    .apply();
            }
        } catch (Exception ignored) {
        }
        call.resolve();
    }

    @PluginMethod
    public void clearBackgroundCredentials(PluginCall call) {
        try {
            Context context = getContext();
            if (context != null) {
                context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().clear().apply();
                JobScheduler scheduler = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
                if (scheduler != null) {
                    scheduler.cancel(SYNC_JOB_ID);
                }
                NotificationManagerCompat.from(context).cancelAll();
            }
        } catch (Exception ignored) {
        }
        call.resolve();
    }

    static void ensureChannel(Context context) {
        if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        try {
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager == null) return;
            NotificationChannel existing = manager.getNotificationChannel(CHANNEL_ID);
            if (existing == null) {
                NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    "Messages",
                    NotificationManager.IMPORTANCE_HIGH
                );
                channel.setDescription("Incoming Cadux message notifications");
                channel.enableVibration(true);
                channel.setShowBadge(true);
                manager.createNotificationChannel(channel);
            }
        } catch (Exception ignored) {
        }
    }

    static void postMessageNotification(
        Context context,
        String conversationId,
        String senderName,
        String conversationTitle,
        String messageText,
        boolean isGroup
    ) {
        if (context == null || conversationId == null || conversationId.isEmpty() || messageText == null || messageText.isEmpty()) {
            return;
        }
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return;
        }

        try {
            ensureChannel(context);

            Intent openIntent = new Intent(
                Intent.ACTION_VIEW,
                Uri.parse("cadux://open-chat/" + Uri.encode(conversationId)),
                context,
                MainActivity.class
            );
            openIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            int notifId = notificationIdFor(conversationId);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
            PendingIntent contentIntent = PendingIntent.getActivity(context, notifId, openIntent, flags);

            String safeSender = senderName != null && !senderName.isEmpty() ? senderName : "Cadux";
            String safeTitle = conversationTitle != null ? conversationTitle : "";
            String title = isGroup && !safeTitle.isEmpty() ? safeTitle : safeSender;
            String body = isGroup && !safeSender.equals(safeTitle)
                ? safeSender + ": " + messageText
                : messageText;

            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_cadux)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setAutoCancel(true)
                .setDefaults(NotificationCompat.DEFAULT_ALL)
                .setContentIntent(contentIntent);

            NotificationManagerCompat.from(context).notify(notifId, builder.build());
        } catch (Exception ignored) {
        }
    }

    private static void scheduleSyncJob(Context context) {
        if (context == null) return;
        try {
            JobScheduler scheduler = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (scheduler == null || scheduler.getPendingJob(SYNC_JOB_ID) != null) return;
            boolean hasNetworkState = ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.ACCESS_NETWORK_STATE
            ) == PackageManager.PERMISSION_GRANTED;
            JobInfo job = new JobInfo.Builder(SYNC_JOB_ID, new ComponentName(context, CaduxMessageSyncJobService.class))
                .setRequiredNetworkType(hasNetworkState ? JobInfo.NETWORK_TYPE_ANY : JobInfo.NETWORK_TYPE_NONE)
                .setPeriodic(15 * 60 * 1000L)
                .setPersisted(false)
                .build();
            scheduler.schedule(job);
        } catch (Exception ignored) {
        }
    }

    static int notificationIdFor(String conversationId) {
        String key = conversationId != null ? conversationId : "";
        return 10000 + (int) (Math.abs((long) key.hashCode()) % 100000L);
    }
}
