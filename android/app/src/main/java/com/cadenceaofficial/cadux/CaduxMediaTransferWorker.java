package com.cadenceaofficial.cadux;

import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.ApplicationInfo;
import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONObject;

public class CaduxMediaTransferWorker extends Worker {

    private static final int MAX_SYNC_ITEMS = 12;

    public CaduxMediaTransferWorker(@NonNull Context context, @NonNull WorkerParameters workerParams) {
        super(context, workerParams);
    }

    @NonNull
    @Override
    public Result doWork() {
        Context context = getApplicationContext();
        SharedPreferences mediaPrefs = context.getSharedPreferences(CaduxMediaStore.PREFS_NAME, Context.MODE_PRIVATE);
        SharedPreferences bgPrefs = context.getSharedPreferences(CaduxNotificationsPlugin.PREFS_NAME, Context.MODE_PRIVATE);

        String mediaWorkerUrl = mediaPrefs.getString("mediaWorkerUrl", "").trim();
        String uid = mediaPrefs.getString("uid", "").trim();
        String deviceId = mediaPrefs.getString("deviceId", "").trim();
        String projectId = mediaPrefs.getString("firebaseProjectId", "").trim();
        if (projectId.isEmpty()) {
            projectId = bgPrefs.getString("projectId", "").trim();
        }
        String bgUid = bgPrefs.getString("uid", "").trim();
        String apiKey = bgPrefs.getString("apiKey", "").trim();
        String refreshToken = bgPrefs.getString("refreshToken", "").trim();

        if (mediaWorkerUrl.isEmpty() || uid.isEmpty() || deviceId.isEmpty() || projectId.isEmpty() || !uid.equals(bgUid)) {
            return Result.success();
        }

        while (mediaWorkerUrl.endsWith("/")) {
            mediaWorkerUrl = mediaWorkerUrl.substring(0, mediaWorkerUrl.length() - 1);
        }

        try {
            boolean isDebuggable = (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
            String idToken = null;
            if (!apiKey.isEmpty() && !refreshToken.isEmpty()) {
                idToken = exchangeRefreshToken(apiKey, refreshToken, bgPrefs);
            } else if (isDebuggable) {
                idToken = bgPrefs.getString("idToken", "").trim();
            }
            if (idToken == null || idToken.isEmpty()) {
                return Result.success();
            }

            Map<String, String[]> targets = new LinkedHashMap<>();
            String pushedConversationId = getInputData().getString("conversationId");
            String pushedMediaId = getInputData().getString("mediaId");
            if (pushedConversationId != null && !pushedConversationId.isEmpty()
                && pushedMediaId != null && !pushedMediaId.isEmpty()) {
                targets.put(pushedConversationId + ":" + pushedMediaId, new String[] { pushedConversationId, pushedMediaId });
            }

            List<String[]> queried = queryPendingDeliveries(projectId, uid, idToken);
            for (String[] pair : queried) {
                String key = pair[0] + ":" + pair[1];
                if (!targets.containsKey(key) && targets.size() < MAX_SYNC_ITEMS) {
                    targets.put(key, pair);
                }
            }

            CaduxMediaStore store = CaduxMediaStore.getInstance(context);
            boolean shouldRetry = false;

            for (String[] pair : targets.values()) {
                if (isStopped()) break;
                String conversationId = pair[0];
                String mediaId = pair[1];
                try {
                    if (store.getEntry(uid, conversationId, mediaId) != null) {
                        continue;
                    }
                    syncSingleMediaItem(context, store, mediaWorkerUrl, uid, deviceId, conversationId, mediaId, idToken);
                } catch (TransientSyncException transientErr) {
                    shouldRetry = true;
                } catch (Exception ignored) {
                }
            }

            return shouldRetry ? Result.retry() : Result.success();
        } catch (Exception error) {
            return Result.retry();
        }
    }

    private static final class TransientSyncException extends Exception {
        TransientSyncException(String message) {
            super(message);
        }
    }

    private void syncSingleMediaItem(
        Context context,
        CaduxMediaStore store,
        String mediaWorkerUrl,
        String uid,
        String deviceId,
        String conversationId,
        String mediaId,
        String idToken
    ) throws Exception {
        JSONObject downloadReq = new JSONObject()
            .put("conversationId", conversationId)
            .put("mediaId", mediaId)
            .put("deviceId", deviceId);

        HttpResponse dlRes = postJson(mediaWorkerUrl + "/api/media/download/url", downloadReq.toString(), idToken);
        if (dlRes.status == 403 || dlRes.status == 404) {
            HttpResponse claimRes = postJson(
                mediaWorkerUrl + "/api/media/claim-device",
                new JSONObject()
                    .put("conversationId", conversationId)
                    .put("mediaId", mediaId)
                    .put("deviceId", deviceId)
                    .toString(),
                idToken
            );
            if (claimRes.status >= 200 && claimRes.status < 300) {
                dlRes = postJson(mediaWorkerUrl + "/api/media/download/url", downloadReq.toString(), idToken);
            }
        }

        if (dlRes.status >= 500 || dlRes.status == 429) {
            throw new TransientSyncException("Media worker temporarily unavailable: " + dlRes.status);
        }
        if (dlRes.status < 200 || dlRes.status >= 300) {
            return;
        }

        JSONObject dlJson = new JSONObject(dlRes.body);
        String downloadUrl = dlJson.optString("downloadUrl", "");
        String expectedSha = dlJson.optString("plaintextSha256", "");
        long expectedSize = dlJson.optLong("encryptedSizeBytes", 0L);
        String mediaCategory = dlJson.optString("mediaCategory", "document");
        String mimeType = dlJson.optString("mimeType", "application/octet-stream");
        String fileName = "media-" + mediaId;
        JSONObject meta = dlJson.optJSONObject("mediaMetadata");
        if (meta != null) {
            String metaName = meta.optString("fileName", "");
            if (!metaName.isEmpty()) fileName = metaName;
            String metaMime = meta.optString("mimeType", "");
            if (!metaMime.isEmpty()) mimeType = metaMime;
        }

        if (downloadUrl.isEmpty() || expectedSize > CaduxMediaStore.MAX_MEDIA_BYTES) {
            return;
        }

        File targetFile = CaduxMediaStore.resolveTargetFile(context.getFilesDir(), uid, conversationId, mediaId);
        HttpURLConnection conn = (HttpURLConnection) new URL(downloadUrl).openConnection();
        conn.setRequestMethod("GET");
        conn.setConnectTimeout(20_000);
        conn.setReadTimeout(90_000);
        try {
            int code = conn.getResponseCode();
            if (code >= 500 || code == 429) {
                throw new TransientSyncException("Storage download returned HTTP " + code);
            }
            if (code < 200 || code >= 300) {
                return;
            }
            CaduxMediaStore.SavedFileResult saved;
            try (InputStream in = new BufferedInputStream(conn.getInputStream())) {
                saved = CaduxMediaStore.saveStreamWithIntegrity(
                    in,
                    targetFile,
                    CaduxMediaStore.MAX_MEDIA_BYTES,
                    expectedSize,
                    expectedSha,
                    expectedSize,
                    null
                );
            }
            store.upsertEntry(
                uid,
                conversationId,
                mediaId,
                saved.file.getAbsolutePath(),
                fileName,
                mimeType,
                mediaCategory,
                saved.sizeBytes,
                saved.sha256
            );

            postJson(
                mediaWorkerUrl + "/api/media/ack",
                new JSONObject()
                    .put("conversationId", conversationId)
                    .put("mediaId", mediaId)
                    .put("deviceId", deviceId)
                    .put("sha256Verified", saved.sha256)
                    .toString(),
                idToken
            );
        } finally {
            conn.disconnect();
        }
    }

    private static List<String[]> queryPendingDeliveries(String projectId, String uid, String idToken) throws Exception {
        JSONObject queryBody = new JSONObject()
            .put("structuredQuery", new JSONObject()
                .put("from", new JSONArray().put(
                    new JSONObject()
                        .put("collectionId", "deviceDeliveries")
                        .put("allDescendants", true)
                ))
                .put("where", new JSONObject().put("compositeFilter", new JSONObject()
                    .put("op", "AND")
                    .put("filters", new JSONArray()
                        .put(new JSONObject().put("fieldFilter", new JSONObject()
                            .put("field", new JSONObject().put("fieldPath", "uid"))
                            .put("op", "EQUAL")
                            .put("value", new JSONObject().put("stringValue", uid))))
                        .put(new JSONObject().put("fieldFilter", new JSONObject()
                            .put("field", new JSONObject().put("fieldPath", "status"))
                            .put("op", "IN")
                            .put("value", new JSONObject().put("arrayValue", new JSONObject()
                                .put("values", new JSONArray()
                                    .put(new JSONObject().put("stringValue", "pending"))
                                    .put(new JSONObject().put("stringValue", "pending_key"))))))))))
                .put("orderBy", new JSONArray().put(new JSONObject()
                    .put("field", new JSONObject().put("fieldPath", "createdAt"))
                    .put("direction", "ASCENDING")))
                .put("limit", MAX_SYNC_ITEMS));

        String endpoint = "https://firestore.googleapis.com/v1/projects/"
            + URLEncoder.encode(projectId, "UTF-8")
            + "/databases/(default)/documents:runQuery";
        HttpResponse res = postJson(endpoint, queryBody.toString(), idToken);
        List<String[]> pairs = new ArrayList<>();
        if (res.status < 200 || res.status >= 300) {
            return pairs;
        }
        JSONArray rows = new JSONArray(res.body);
        for (int i = 0; i < rows.length(); i++) {
            JSONObject row = rows.optJSONObject(i);
            if (row == null) continue;
            JSONObject doc = row.optJSONObject("document");
            if (doc == null) continue;
            String docName = doc.optString("name", "");
            // Expected suffix: /conversations/{conversationId}/mediaMessages/{mediaId}/deviceDeliveries/{deviceId}
            String[] segments = docName.split("/");
            if (segments.length >= 6
                && "conversations".equals(segments[segments.length - 6])
                && "mediaMessages".equals(segments[segments.length - 4])
                && "deviceDeliveries".equals(segments[segments.length - 2])) {
                pairs.add(new String[] { segments[segments.length - 5], segments[segments.length - 3] });
            }
        }
        return pairs;
    }

    private static final class HttpResponse {
        final int status;
        final String body;

        HttpResponse(int status, String body) {
            this.status = status;
            this.body = body;
        }
    }

    private static HttpResponse postJson(String url, String body, String idToken) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setRequestMethod("POST");
        conn.setDoOutput(true);
        conn.setConnectTimeout(15_000);
        conn.setReadTimeout(20_000);
        conn.setRequestProperty("Authorization", "Bearer " + idToken);
        conn.setRequestProperty("Content-Type", "application/json");
        try {
            try (OutputStream out = conn.getOutputStream()) {
                out.write(body.getBytes(StandardCharsets.UTF_8));
            }
            int status = conn.getResponseCode();
            InputStream stream = status >= 200 && status < 300 ? conn.getInputStream() : conn.getErrorStream();
            String resp = stream != null ? readAll(stream) : "";
            return new HttpResponse(status, resp);
        } finally {
            conn.disconnect();
        }
    }

    private static String exchangeRefreshToken(String apiKey, String refreshToken, SharedPreferences prefs) throws Exception {
        String url = "https://securetoken.googleapis.com/v1/token?key=" + URLEncoder.encode(apiKey, "UTF-8");
        String body = "grant_type=refresh_token&refresh_token=" + URLEncoder.encode(refreshToken, "UTF-8");
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setRequestMethod("POST");
        conn.setDoOutput(true);
        conn.setConnectTimeout(10_000);
        conn.setReadTimeout(10_000);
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
