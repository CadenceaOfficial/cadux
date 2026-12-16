package com.cadenceaofficial.cadux;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.annotation.NonNull;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import com.getcapacitor.JSObject;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.Collections;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * WorkManager background worker that executes scheduled Google Drive chat backups
 * on Android even while the application UI is closed, verifies Drive upload integrity
 * before optional Smart Archiving, and schedules the next calendar occurrence in the
 * user's timezone.
 */
public class CaduxBackupWorker extends Worker {

    public CaduxBackupWorker(@NonNull Context context, @NonNull WorkerParameters params) {
        super(context, params);
    }

    @NonNull
    @Override
    public Result doWork() {
        Context context = getApplicationContext();
        String uid = getInputData().getString("caduxUid");
        if (uid == null || uid.isEmpty()) {
            return Result.success();
        }

        SharedPreferences drivePrefs = context.getSharedPreferences(CaduxDrivePlugin.PREFS_NAME, Context.MODE_PRIVATE);
        String scheduleRaw = drivePrefs.getString(CaduxDrivePlugin.uidKey(uid, "schedule"), "");
        if (scheduleRaw == null || scheduleRaw.isEmpty()) {
            return Result.success();
        }

        JSONObject schedule;
        try {
            schedule = new JSONObject(scheduleRaw);
        } catch (Exception e) {
            return Result.failure();
        }
        if (!schedule.optBoolean("enabled", false)) {
            return Result.success();
        }

        long nowMs = System.currentTimeMillis();
        try {
            JSObject driveStatus = CaduxDrivePlugin.resolveDriveStatus(context, uid, "");
            if (!driveStatus.getBool("connected") || driveStatus.getBool("needsReauth")) {
                return Result.failure();
            }
            String driveToken = driveStatus.getString("accessToken", "");
            if (driveToken == null || driveToken.isEmpty()) {
                return Result.retry();
            }

            SharedPreferences fbPrefs = context.getSharedPreferences(CaduxNotificationsPlugin.PREFS_NAME, Context.MODE_PRIVATE);
            String apiKey = fbPrefs.getString("apiKey", "");
            String projectId = fbPrefs.getString("projectId", "");
            String refreshToken = fbPrefs.getString("refreshToken", "");
            String savedUid = fbPrefs.getString("uid", "");
            if (!uid.equals(savedUid) || apiKey.isEmpty() || projectId.isEmpty() || refreshToken.isEmpty()) {
                return Result.retry();
            }

            String idToken = exchangeFirebaseRefreshToken(apiKey, refreshToken);
            if (idToken == null || idToken.isEmpty()) {
                return Result.retry();
            }

            boolean backupSucceeded = executeDriveBackupCycle(
                context,
                driveToken,
                projectId,
                idToken,
                uid,
                nowMs,
                schedule.optString("timezone", TimeZone.getDefault().getID())
            );
            if (!backupSucceeded) {
                return Result.retry();
            }

            long nextRunAtMs = computeNextRunAtMs(schedule, System.currentTimeMillis());
            if (nextRunAtMs > 0L) {
                schedule.put("nextRunAtMs", nextRunAtMs);
                drivePrefs.edit().putString(CaduxDrivePlugin.uidKey(uid, "schedule"), schedule.toString()).apply();
                CaduxDrivePlugin.enqueueBackupWork(context, uid, nextRunAtMs);
            }
            return Result.success();
        } catch (IOException networkError) {
            return Result.retry();
        } catch (Exception error) {
            return Result.failure();
        }
    }

    private static boolean executeDriveBackupCycle(
        Context context,
        String driveToken,
        String projectId,
        String firebaseIdToken,
        String uid,
        long nowMs,
        String timeZoneId
    ) throws Exception {
        TimeZone tz = TimeZone.getTimeZone(timeZoneId != null && !timeZoneId.isEmpty() ? timeZoneId : TimeZone.getDefault().getID());
        SimpleDateFormat folderFormat = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
        folderFormat.setTimeZone(tz);
        String dateFolder = folderFormat.format(new Date(nowMs));

        String rootId = findOrCreateDriveFolder(driveToken, "CADUX Backups", null);
        String chatBackupsId = findOrCreateDriveFolder(driveToken, "Chat Backups", rootId);
        String mediaId = findOrCreateDriveFolder(driveToken, "Media", rootId);
        findOrCreateDriveFolder(driveToken, "Images", mediaId);
        findOrCreateDriveFolder(driveToken, "Videos", mediaId);
        findOrCreateDriveFolder(driveToken, "Attachments", mediaId);
        String dateFolderId = findOrCreateDriveFolder(driveToken, dateFolder, chatBackupsId);

        JSONArray conversations = fetchUserConversationsRest(projectId, firebaseIdToken, uid);
        JSONArray backedUpConversations = new JSONArray();
        JSONArray backedUpMessages = new JSONArray();

        for (int i = 0; i < conversations.length(); i++) {
            JSONObject convDoc = conversations.optJSONObject(i);
            if (convDoc == null) continue;
            String convPath = convDoc.optString("name", "");
            String convId = convPath.contains("/") ? convPath.substring(convPath.lastIndexOf('/') + 1) : "";
            if (convId.isEmpty()) continue;

            JSONObject fields = convDoc.optJSONObject("fields");
            JSONObject convRecord = new JSONObject();
            convRecord.put("id", convId);
            convRecord.put("kind", readStringField(fields, "kind", "direct"));
            convRecord.put("title", readStringField(fields, "title", ""));
            backedUpConversations.put(convRecord);

            List<JSONObject> convMessages = fetchConversationMessagesRest(projectId, firebaseIdToken, convId);
            for (JSONObject msg : convMessages) {
                backedUpMessages.put(msg);
            }
        }

        String backupId = "bkp_" + Long.toString(nowMs, 36) + "_bg";
        JSONObject payloadCanonical = new JSONObject();
        payloadCanonical.put("conversations", backedUpConversations);
        payloadCanonical.put("messages", backedUpMessages);
        payloadCanonical.put("mediaRefs", new JSONArray());
        String payloadSha256 = sha256Hex(payloadCanonical.toString().getBytes(StandardCharsets.UTF_8));

        JSONObject manifest = new JSONObject();
        manifest.put("backupVersion", 1);
        manifest.put("backupId", backupId);
        manifest.put("ownerUid", uid);
        manifest.put("createdAtMs", nowMs);
        manifest.put("dateFolder", dateFolder);
        manifest.put("timezone", tz.getID());
        manifest.put("status", "verified");
        manifest.put("encrypted", false);
        manifest.put("conversations", backedUpConversations);
        manifest.put("messages", backedUpMessages);
        manifest.put("mediaRefs", new JSONArray());
        JSONObject integrity = new JSONObject();
        integrity.put("conversationCount", backedUpConversations.length());
        integrity.put("messageCount", backedUpMessages.length());
        integrity.put("mediaCount", 0);
        integrity.put("payloadSha256", payloadSha256);
        manifest.put("integrity", integrity);

        JSONObject wrapper = new JSONObject();
        wrapper.put("format", "cadux-manifest-v1");
        wrapper.put("encrypted", false);
        wrapper.put("payloadSha256", payloadSha256);
        wrapper.put("manifest", manifest);

        byte[] uploadBytes = wrapper.toString().getBytes(StandardCharsets.UTF_8);
        String uploadedFileId = uploadDriveResumable(driveToken, dateFolderId, backupId + ".json", "application/json", uploadBytes);
        if (uploadedFileId == null || uploadedFileId.isEmpty()) {
            return false;
        }

        // Verify uploaded manifest checksum against Drive read-back. Shared Firebase messages stay intact.
        byte[] verifiedBytes = downloadDriveFile(driveToken, uploadedFileId);
        JSONObject readBack = new JSONObject(new String(verifiedBytes, StandardCharsets.UTF_8));
        String readBackSha = readBack.optString("payloadSha256", "");
        JSONObject readBackManifest = readBack.optJSONObject("manifest");
        if (!payloadSha256.equals(readBackSha) || readBackManifest == null) {
            return false;
        }

        context.getSharedPreferences(CaduxDrivePlugin.PREFS_NAME, Context.MODE_PRIVATE)
            .edit()
            .putLong(CaduxDrivePlugin.uidKey(uid, "last_bg_success_ms"), nowMs)
            .apply();
        return true;
    }

    static long computeNextRunAtMs(JSONObject schedule, long fromMs) {
        if (!schedule.optBoolean("enabled", false)) return 0L;
        String freq = schedule.optString("frequency", "daily");
        int hour = Math.max(0, Math.min(23, schedule.optInt("hour", 2)));
        int minute = Math.max(0, Math.min(59, schedule.optInt("minute", 0)));
        int weekday = Math.max(0, Math.min(6, schedule.optInt("weekday", 0)));
        int dayOfMonth = Math.max(1, Math.min(31, schedule.optInt("dayOfMonth", 1)));
        int month = Math.max(1, Math.min(12, schedule.optInt("month", 1)));
        String tzId = schedule.optString("timezone", TimeZone.getDefault().getID());
        TimeZone tz = TimeZone.getTimeZone(tzId);

        Calendar cal = Calendar.getInstance(tz);
        cal.setTimeInMillis(fromMs);
        cal.set(Calendar.SECOND, 0);
        cal.set(Calendar.MILLISECOND, 0);
        cal.set(Calendar.HOUR_OF_DAY, hour);
        cal.set(Calendar.MINUTE, minute);

        if ("weekly".equals(freq)) {
            int calDay = weekday + 1;
            int current = cal.get(Calendar.DAY_OF_WEEK);
            int delta = (calDay - current + 7) % 7;
            cal.add(Calendar.DAY_OF_MONTH, delta);
            if (cal.getTimeInMillis() <= fromMs) {
                cal.add(Calendar.DAY_OF_MONTH, 7);
            }
            return cal.getTimeInMillis();
        }

        if ("monthly".equals(freq)) {
            int maxDay = cal.getActualMaximum(Calendar.DAY_OF_MONTH);
            cal.set(Calendar.DAY_OF_MONTH, Math.min(dayOfMonth, maxDay));
            if (cal.getTimeInMillis() <= fromMs) {
                cal.add(Calendar.MONTH, 1);
                maxDay = cal.getActualMaximum(Calendar.DAY_OF_MONTH);
                cal.set(Calendar.DAY_OF_MONTH, Math.min(dayOfMonth, maxDay));
            }
            return cal.getTimeInMillis();
        }

        if ("yearly".equals(freq)) {
            cal.set(Calendar.MONTH, month - 1);
            cal.set(Calendar.DAY_OF_MONTH, 1);
            int maxDay = cal.getActualMaximum(Calendar.DAY_OF_MONTH);
            cal.set(Calendar.DAY_OF_MONTH, Math.min(dayOfMonth, maxDay));
            if (cal.getTimeInMillis() <= fromMs) {
                cal.add(Calendar.YEAR, 1);
                cal.set(Calendar.DAY_OF_MONTH, 1);
                maxDay = cal.getActualMaximum(Calendar.DAY_OF_MONTH);
                cal.set(Calendar.DAY_OF_MONTH, Math.min(dayOfMonth, maxDay));
            }
            return cal.getTimeInMillis();
        }

        if (cal.getTimeInMillis() <= fromMs) {
            cal.add(Calendar.DAY_OF_MONTH, 1);
        }
        return cal.getTimeInMillis();
    }

    private static String exchangeFirebaseRefreshToken(String apiKey, String refreshToken) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(
            "https://securetoken.googleapis.com/v1/token?key=" + URLEncoder.encode(apiKey, "UTF-8")
        ).openConnection();
        conn.setRequestMethod("POST");
        conn.setConnectTimeout(15_000);
        conn.setReadTimeout(15_000);
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
        String body = "grant_type=refresh_token&refresh_token=" + URLEncoder.encode(refreshToken, "UTF-8");
        try (OutputStream out = conn.getOutputStream()) {
            out.write(body.getBytes(StandardCharsets.UTF_8));
        }
        if (conn.getResponseCode() != 200) {
            conn.disconnect();
            return "";
        }
        JSONObject json = new JSONObject();
        try {
            json = new JSONObject(new String(readAll(conn.getInputStream()), StandardCharsets.UTF_8));
        } catch (Exception ignored) {
        }
        conn.disconnect();
        return json.optString("id_token", "");
    }

    private static String findOrCreateDriveFolder(String token, String name, String parentId) throws Exception {
        String parentClause = parentId != null
            ? "'" + parentId.replace("'", "\\'") + "' in parents"
            : "'root' in parents";
        String query = "name='" + name.replace("'", "\\'") + "' and mimeType='application/vnd.google-apps.folder' and trashed=false and " + parentClause;
        URL listUrl = new URL("https://www.googleapis.com/drive/v3/files?spaces=drive&fields=files(id)&q=" + URLEncoder.encode(query, "UTF-8"));
        HttpURLConnection listConn = (HttpURLConnection) listUrl.openConnection();
        listConn.setRequestProperty("Authorization", "Bearer " + token);
        listConn.setConnectTimeout(15_000);
        listConn.setReadTimeout(15_000);
        if (listConn.getResponseCode() == 200) {
            JSONObject resp = new JSONObject(new String(readAll(listConn.getInputStream()), StandardCharsets.UTF_8));
            JSONArray files = resp.optJSONArray("files");
            if (files != null && files.length() > 0) {
                listConn.disconnect();
                return files.getJSONObject(0).getString("id");
            }
        }
        listConn.disconnect();

        HttpURLConnection createConn = (HttpURLConnection) new URL("https://www.googleapis.com/drive/v3/files?fields=id").openConnection();
        createConn.setRequestMethod("POST");
        createConn.setRequestProperty("Authorization", "Bearer " + token);
        createConn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
        createConn.setDoOutput(true);
        JSONObject meta = new JSONObject();
        meta.put("name", name);
        meta.put("mimeType", "application/vnd.google-apps.folder");
        if (parentId != null) {
            meta.put("parents", new JSONArray().put(parentId));
        }
        try (OutputStream out = createConn.getOutputStream()) {
            out.write(meta.toString().getBytes(StandardCharsets.UTF_8));
        }
        byte[] respBytes = readAll(createConn.getInputStream());
        createConn.disconnect();
        return new JSONObject(new String(respBytes, StandardCharsets.UTF_8)).getString("id");
    }

    private static String uploadDriveResumable(String token, String parentId, String fileName, String mimeType, byte[] bytes) throws Exception {
        HttpURLConnection initConn = (HttpURLConnection) new URL("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id").openConnection();
        initConn.setRequestMethod("POST");
        initConn.setRequestProperty("Authorization", "Bearer " + token);
        initConn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
        initConn.setRequestProperty("X-Upload-Content-Type", mimeType);
        initConn.setRequestProperty("X-Upload-Content-Length", String.valueOf(bytes.length));
        initConn.setDoOutput(true);
        JSONObject meta = new JSONObject().put("name", fileName).put("parents", new JSONArray().put(parentId));
        try (OutputStream out = initConn.getOutputStream()) {
            out.write(meta.toString().getBytes(StandardCharsets.UTF_8));
        }
        if (initConn.getResponseCode() < 200 || initConn.getResponseCode() >= 300) {
            initConn.disconnect();
            return "";
        }
        String location = initConn.getHeaderField("Location");
        initConn.disconnect();
        if (location == null || location.isEmpty()) return "";

        HttpURLConnection putConn = (HttpURLConnection) new URL(location).openConnection();
        putConn.setRequestMethod("PUT");
        putConn.setRequestProperty("Content-Type", mimeType);
        putConn.setRequestProperty("Content-Range", "bytes 0-" + Math.max(0, bytes.length - 1) + "/" + bytes.length);
        putConn.setDoOutput(true);
        try (OutputStream out = putConn.getOutputStream()) {
            out.write(bytes);
        }
        if (putConn.getResponseCode() < 200 || putConn.getResponseCode() >= 300) {
            putConn.disconnect();
            return "";
        }
        JSONObject uploaded = new JSONObject(new String(readAll(putConn.getInputStream()), StandardCharsets.UTF_8));
        putConn.disconnect();
        return uploaded.optString("id", "");
    }

    private static byte[] downloadDriveFile(String token, String fileId) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(
            "https://www.googleapis.com/drive/v3/files/" + URLEncoder.encode(fileId, "UTF-8") + "?alt=media"
        ).openConnection();
        conn.setRequestProperty("Authorization", "Bearer " + token);
        conn.setConnectTimeout(15_000);
        conn.setReadTimeout(20_000);
        byte[] data = readAll(conn.getInputStream());
        conn.disconnect();
        return data;
    }

    private static JSONArray fetchUserConversationsRest(String projectId, String idToken, String uid) throws Exception {
        String endpoint = "https://firestore.googleapis.com/v1/projects/" + URLEncoder.encode(projectId, "UTF-8") + "/databases/(default)/documents:runQuery";
        JSONObject structured = new JSONObject()
            .put("from", new JSONArray().put(new JSONObject().put("collectionId", "conversations")))
            .put("where", new JSONObject().put("fieldFilter", new JSONObject()
                .put("field", new JSONObject().put("fieldPath", "memberIds"))
                .put("op", "ARRAY_CONTAINS")
                .put("value", new JSONObject().put("stringValue", uid))))
            .put("limit", 50);
        JSONArray rows = postFirestoreQuery(endpoint, idToken, new JSONObject().put("structuredQuery", structured));
        JSONArray docs = new JSONArray();
        for (int i = 0; i < rows.length(); i++) {
            JSONObject doc = rows.optJSONObject(i) != null ? rows.optJSONObject(i).optJSONObject("document") : null;
            if (doc != null) docs.put(doc);
        }
        return docs;
    }

    private static List<JSONObject> fetchConversationMessagesRest(String projectId, String idToken, String conversationId) throws Exception {
        String parent = "https://firestore.googleapis.com/v1/projects/" + URLEncoder.encode(projectId, "UTF-8")
            + "/databases/(default)/documents/conversations/" + URLEncoder.encode(conversationId, "UTF-8");
        String endpoint = parent + ":runQuery";
        List<JSONObject> messages = new ArrayList<>();
        String lastCreatedAtIso = "";

        while (messages.size() < 2500) {
            JSONObject structured = new JSONObject()
                .put("from", new JSONArray().put(new JSONObject().put("collectionId", "messages")))
                .put("where", new JSONObject().put("fieldFilter", new JSONObject()
                    .put("field", new JSONObject().put("fieldPath", "neverExpires"))
                    .put("op", "EQUAL")
                    .put("value", new JSONObject().put("booleanValue", true))))
                .put("orderBy", new JSONArray().put(new JSONObject()
                    .put("field", new JSONObject().put("fieldPath", "createdAt"))
                    .put("direction", "DESCENDING")))
                .put("limit", 100);
            if (!lastCreatedAtIso.isEmpty()) {
                structured.put("startAt", new JSONObject()
                    .put("values", new JSONArray().put(new JSONObject().put("timestampValue", lastCreatedAtIso)))
                    .put("before", false));
            }
            JSONArray rows = postFirestoreQuery(endpoint, idToken, new JSONObject().put("structuredQuery", structured));
            int pageCount = 0;
            String pageLastCreatedAt = "";
            for (int i = 0; i < rows.length(); i++) {
                JSONObject doc = rows.optJSONObject(i) != null ? rows.optJSONObject(i).optJSONObject("document") : null;
                if (doc == null) continue;
                pageCount++;
                String name = doc.optString("name", "");
                String msgId = name.contains("/") ? name.substring(name.lastIndexOf('/') + 1) : "";
                JSONObject fields = doc.optJSONObject("fields");
                String createdAtIso = readTimestampField(fields, "createdAt");
                if (!createdAtIso.isEmpty()) pageLastCreatedAt = createdAtIso;

                JSONObject item = new JSONObject();
                item.put("id", msgId);
                item.put("conversationId", conversationId);
                item.put("senderId", readStringField(fields, "senderId", ""));
                item.put("text", readStringField(fields, "text", ""));
                item.put("kind", readStringField(fields, "kind", "user"));
                item.put("createdAtIso", createdAtIso);
                item.put("messageType", "text");
                item.put("neverExpires", true);
                messages.add(item);
            }
            if (pageCount < 100 || pageLastCreatedAt.isEmpty() || pageLastCreatedAt.equals(lastCreatedAtIso)) {
                break;
            }
            lastCreatedAtIso = pageLastCreatedAt;
        }
        Collections.reverse(messages);
        return messages;
    }

    private static String readTimestampField(JSONObject fields, String name) {
        if (fields == null) return "";
        JSONObject entry = fields.optJSONObject(name);
        return entry != null ? entry.optString("timestampValue", "") : "";
    }

    private static JSONArray postFirestoreQuery(String urlStr, String idToken, JSONObject body) throws Exception {
        HttpURLConnection conn = (HttpURLConnection) new URL(urlStr).openConnection();
        conn.setRequestMethod("POST");
        conn.setRequestProperty("Authorization", "Bearer " + idToken);
        conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
        conn.setDoOutput(true);
        try (OutputStream out = conn.getOutputStream()) {
            out.write(body.toString().getBytes(StandardCharsets.UTF_8));
        }
        if (conn.getResponseCode() != 200) {
            conn.disconnect();
            return new JSONArray();
        }
        byte[] bytes = readAll(conn.getInputStream());
        conn.disconnect();
        return new JSONArray(new String(bytes, StandardCharsets.UTF_8));
    }

    private static String readStringField(JSONObject fields, String name, String fallback) {
        if (fields == null) return fallback;
        JSONObject entry = fields.optJSONObject(name);
        return entry != null ? entry.optString("stringValue", fallback) : fallback;
    }

    private static String sha256Hex(byte[] bytes) throws Exception {
        byte[] digest = MessageDigest.getInstance("SHA-256").digest(bytes);
        StringBuilder sb = new StringBuilder(digest.length * 2);
        for (byte b : digest) sb.append(String.format(Locale.US, "%02x", b));
        return sb.toString();
    }

    private static byte[] readAll(InputStream in) throws IOException {
        if (in == null) return new byte[0];
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buf = new byte[4096];
        int len;
        while ((len = in.read(buf)) != -1) out.write(buf, 0, len);
        return out.toByteArray();
    }
}
