package com.cadenceaofficial.cadux;

import android.Manifest;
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
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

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
        ensureChannel(getContext());
    }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            JSObject result = new JSObject();
            result.put("granted", true);
            call.resolve(result);
            return;
        }
        if (ContextCompat.checkSelfPermission(getContext(), Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) {
            JSObject result = new JSObject();
            result.put("granted", true);
            call.resolve(result);
            return;
        }
        requestPermissionForAlias("notifications", call, "notificationsPermissionCallback");
    }

    @PermissionCallback
    private void notificationsPermissionCallback(PluginCall call) {
        JSObject result = new JSObject();
        result.put("granted", getPermissionState("notifications") == PermissionState.GRANTED);
        call.resolve(result);
    }

    @PluginMethod
    public void showMessageNotification(PluginCall call) {
        String conversationId = call.getString("conversationId", "");
        String senderName = call.getString("senderName", "Cadux");
        String conversationTitle = call.getString("conversationTitle", senderName);
        String messageText = call.getString("messageText", "");
        String messageId = call.getString("messageId", "");
        boolean isGroup = Boolean.TRUE.equals(call.getBoolean("isGroup", false));

        if (conversationId.isEmpty() || messageText.isEmpty()) {
            call.resolve();
            return;
        }

        if (!messageId.isEmpty()) {
            getContext()
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString("notified_" + conversationId, messageId)
                .apply();
        }

        postMessageNotification(getContext(), conversationId, senderName, conversationTitle, messageText, isGroup);
        call.resolve();
    }

    @PluginMethod
    public void markLastNotifiedMessage(PluginCall call) {
        String conversationId = call.getString("conversationId", "");
        String messageId = call.getString("messageId", "");
        if (!conversationId.isEmpty() && !messageId.isEmpty()) {
            getContext()
                .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString("notified_" + conversationId, messageId)
                .apply();
        }
        call.resolve();
    }

    @PluginMethod
    public void clearConversationNotification(PluginCall call) {
        String conversationId = call.getString("conversationId", "");
        if (!conversationId.isEmpty()) {
            NotificationManagerCompat.from(getContext()).cancel(notificationIdFor(conversationId));
        }
        call.resolve();
    }

    @PluginMethod
    public void syncBackgroundCredentials(PluginCall call) {
        String apiKey = call.getString("apiKey", "");
        String projectId = call.getString("projectId", "");
        String uid = call.getString("uid", "");
        String refreshToken = call.getString("refreshToken", "");

        if (apiKey.isEmpty() || projectId.isEmpty() || uid.isEmpty() || refreshToken.isEmpty()) {
            call.resolve();
            return;
        }

        SharedPreferences prefs = getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
        prefs
            .edit()
            .putString("apiKey", apiKey)
            .putString("projectId", projectId)
            .putString("uid", uid)
            .putString("refreshToken", refreshToken)
            .apply();

        scheduleSyncJob(getContext());
        call.resolve();
    }

    @PluginMethod
    public void clearBackgroundCredentials(PluginCall call) {
        getContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).edit().clear().apply();
        JobScheduler scheduler = (JobScheduler) getContext().getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (scheduler != null) {
            scheduler.cancel(SYNC_JOB_ID);
        }
        NotificationManagerCompat.from(getContext()).cancelAll();
        call.resolve();
    }

    static void ensureChannel(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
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
        if (
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
            && ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return;
        }

        ensureChannel(context);

        Intent openIntent = new Intent(
            Intent.ACTION_VIEW,
            Uri.parse("cadux://open-chat/" + Uri.encode(conversationId)),
            context,
            MainActivity.class
        );
        openIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent contentIntent = PendingIntent.getActivity(context, notificationIdFor(conversationId), openIntent, flags);

        String title = isGroup && !conversationTitle.isEmpty() ? conversationTitle : senderName;
        String body = isGroup && !senderName.isEmpty() && !senderName.equals(conversationTitle)
            ? senderName + ": " + messageText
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

        NotificationManagerCompat.from(context).notify(notificationIdFor(conversationId), builder.build());
    }

    private static void scheduleSyncJob(Context context) {
        JobScheduler scheduler = (JobScheduler) context.getSystemService(Context.JOB_SCHEDULER_SERVICE);
        if (scheduler == null) return;
        JobInfo job = new JobInfo.Builder(SYNC_JOB_ID, new ComponentName(context, CaduxMessageSyncJobService.class))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setPeriodic(15 * 60 * 1000L)
            .setPersisted(false)
            .build();
        scheduler.schedule(job);
    }

    private static int notificationIdFor(String conversationId) {
        return 10000 + Math.abs(conversationId.hashCode() % 100000);
    }
}
