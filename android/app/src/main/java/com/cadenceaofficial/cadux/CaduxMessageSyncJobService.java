package com.cadenceaofficial.cadux;

import android.app.job.JobParameters;
import android.app.job.JobService;
import android.content.SharedPreferences;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

public class CaduxMessageSyncJobService extends JobService {

    private final ExecutorService executor = Executors.newSingleThreadExecutor();

    @Override
    public boolean onStartJob(JobParameters params) {
        try {
            if (executor.isShutdown()) {
                safeJobFinished(params);
                return false;
            }
            executor.execute(() -> {
                try {
                    checkNewMessages();
                } catch (Exception ignored) {
                } finally {
                    safeJobFinished(params);
                }
            });
            return true;
        } catch (Exception ignored) {
            safeJobFinished(params);
            return false;
        }
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return false;
    }

    @Override
    public void onDestroy() {
        executor.shutdownNow();
        super.onDestroy();
    }

    private void safeJobFinished(JobParameters params) {
        try {
            jobFinished(params, false);
        } catch (Exception ignored) {
        }
    }

    private void checkNewMessages() throws Exception {
        SharedPreferences prefs = getSharedPreferences(CaduxNotificationsPlugin.PREFS_NAME, MODE_PRIVATE);
        if (!prefs.getBoolean("notificationsEnabled", true)) {
            return;
        }
        boolean showPreview = prefs.getBoolean("showMessagePreview", true);
        java.util.Set<String> mutedIds = new java.util.HashSet<>();
        try {
            JSONArray mutedArray = new JSONArray(prefs.getString("mutedConversationIds", "[]"));
            for (int m = 0; m < mutedArray.length(); m++) {
                String mutedId = mutedArray.optString(m, "");
                if (!mutedId.isEmpty()) mutedIds.add(mutedId);
            }
        } catch (Exception ignored) {
        }

        String apiKey = prefs.getString("apiKey", "");
        String projectId = prefs.getString("projectId", "");
        String uid = prefs.getString("uid", "");
        String refreshToken = prefs.getString("refreshToken", "");
        if (apiKey.isEmpty() || projectId.isEmpty() || uid.isEmpty() || refreshToken.isEmpty()) {
            return;
        }

        String idToken = exchangeRefreshToken(apiKey, refreshToken, prefs);
        if (idToken == null || idToken.isEmpty()) return;

        JSONObject queryBody = new JSONObject()
            .put("structuredQuery", new JSONObject()
                .put("from", new JSONArray().put(new JSONObject().put("collectionId", "conversations")))
                .put("where", new JSONObject().put("fieldFilter", new JSONObject()
                    .put("field", new JSONObject().put("fieldPath", "memberIds"))
                    .put("op", "ARRAY_CONTAINS")
                    .put("value", new JSONObject().put("stringValue", uid))))
                .put("limit", 50));

        String endpoint = "https://firestore.googleapis.com/v1/projects/"
            + URLEncoder.encode(projectId, "UTF-8")
            + "/databases/(default)/documents:runQuery";
        String response = postJson(endpoint, queryBody.toString(), idToken);
        JSONArray rows = new JSONArray(response);

        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row == null) continue;
            JSONObject doc = row.optJSONObject("document");
            if (doc == null) continue;
            String docName = doc.optString("name", "");
            int slash = docName.lastIndexOf('/');
            if (slash < 0) continue;
            String conversationId = docName.substring(slash + 1);
            if (mutedIds.contains(conversationId)) continue;
            JSONObject fields = doc.optJSONObject("fields");
            if (fields == null) continue;

            String lastMessageId = stringField(fields, "lastMessageId");
            String lastMessageText = stringField(fields, "lastMessageText");
            String lastMessageSenderId = stringField(fields, "lastMessageSenderId");
            String kind = stringField(fields, "kind");
            String convTitle = stringField(fields, "title");

            if (
                lastMessageId.isEmpty()
                || lastMessageText.isEmpty()
                || "Message deleted".equals(lastMessageText)
                || lastMessageSenderId.isEmpty()
                || uid.equals(lastMessageSenderId)
                || "system".equals(lastMessageSenderId)
                || "deleted-account".equals(lastMessageSenderId)
            ) {
                continue;
            }

            String prevNotified = prefs.getString("notified_" + conversationId, "");
            if (lastMessageId.equals(prevNotified)) {
                continue;
            }

            String senderName = fetchProfileName(projectId, lastMessageSenderId, idToken);
            boolean isGroup = "group".equals(kind);
            String body = showPreview ? lastMessageText : "New message";
            CaduxNotificationsPlugin.postMessageNotification(
                getApplicationContext(),
                conversationId,
                senderName,
                convTitle.isEmpty() ? senderName : convTitle,
                body,
                isGroup
            );
            prefs.edit().putString("notified_" + conversationId, lastMessageId).apply();
        }
    }

    private String fetchProfileName(String projectId, String targetUid, String idToken) {
        try {
            String url = "https://firestore.googleapis.com/v1/projects/"
                + URLEncoder.encode(projectId, "UTF-8")
                + "/databases/(default)/documents/profiles/"
                + URLEncoder.encode(targetUid, "UTF-8");
            HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(10000);
            conn.setReadTimeout(10000);
            conn.setRequestProperty("Authorization", "Bearer " + idToken);
            try {
                if (conn.getResponseCode() == 200) {
                    JSONObject doc = new JSONObject(readAll(conn.getInputStream()));
                    JSONObject fields = doc.optJSONObject("fields");
                    if (fields != null) {
                        String username = stringField(fields, "username");
                        String displayName = stringField(fields, "displayName");
                        if (!username.isEmpty()) return "@" + username;
                        if (!displayName.isEmpty()) return displayName;
                    }
                }
            } finally {
                conn.disconnect();
            }
        } catch (Exception ignored) {
        }
        return "Cadux";
    }

    private static String exchangeRefreshToken(String apiKey, String refreshToken, SharedPreferences prefs) throws Exception {
        String url = "https://securetoken.googleapis.com/v1/token?key=" + URLEncoder.encode(apiKey, "UTF-8");
        String body = "grant_type=refresh_token&refresh_token=" + URLEncoder.encode(refreshToken, "UTF-8");
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setRequestMethod("POST");
        conn.setDoOutput(true);
        conn.setConnectTimeout(10000);
        conn.setReadTimeout(10000);
        conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
        try {
            try (OutputStream out = conn.getOutputStream()) {
                out.write(body.getBytes(StandardCharsets.UTF_8));
            }
            if (conn.getResponseCode() != 200) return null;
            JSONObject json = new JSONObject(readAll(conn.getInputStream()));
            String nextRefresh = json.optString("refresh_token", "");
            if (!nextRefresh.isEmpty() && prefs != null && !nextRefresh.equals(refreshToken)) {
                prefs.edit().putString("refreshToken", nextRefresh).apply();
            }
            return json.optString("id_token", "");
        } finally {
            conn.disconnect();
        }
    }

    private static String postJson(String url, String body, String idToken) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setRequestMethod("POST");
        conn.setDoOutput(true);
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(15000);
        conn.setRequestProperty("Authorization", "Bearer " + idToken);
        conn.setRequestProperty("Content-Type", "application/json");
        try {
            try (OutputStream out = conn.getOutputStream()) {
                out.write(body.getBytes(StandardCharsets.UTF_8));
            }
            if (conn.getResponseCode() < 200 || conn.getResponseCode() >= 300) {
                throw new IOException("Firestore returned HTTP " + conn.getResponseCode());
            }
            return readAll(conn.getInputStream());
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

    private static String stringField(JSONObject fields, String key) {
        JSONObject obj = fields.optJSONObject(key);
        return obj != null ? obj.optString("stringValue", "") : "";
    }
}
