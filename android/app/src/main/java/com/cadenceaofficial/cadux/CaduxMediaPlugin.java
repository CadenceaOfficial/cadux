package com.cadenceaofficial.cadux;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ApplicationInfo;
import android.database.Cursor;
import android.graphics.BitmapFactory;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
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
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.RandomAccessFile;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Iterator;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "CaduxMedia")
public class CaduxMediaPlugin extends Plugin {

    private static final String WORK_SYNC_NAME = "cadux_media_bg_sync";

    private static final class ActiveTransfer {
        final AtomicBoolean cancelled = new AtomicBoolean(false);
        volatile HttpURLConnection connection;
    }

    private final ExecutorService executor = Executors.newFixedThreadPool(4);
    private final Map<String, ActiveTransfer> activeTransfers = new ConcurrentHashMap<>();

    @Override
    protected void handleOnDestroy() {
        for (ActiveTransfer transfer : activeTransfers.values()) {
            transfer.cancelled.set(true);
            HttpURLConnection conn = transfer.connection;
            if (conn != null) {
                try {
                    conn.disconnect();
                } catch (Exception ignored) {
                }
            }
        }
        activeTransfers.clear();
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void pickMedia(PluginCall call) {
        String category = call.getString("category", "all");
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        if ("image".equals(category)) {
            intent.setType("image/*");
        } else if ("video".equals(category)) {
            intent.setType("video/*");
        } else if ("audio".equals(category)) {
            intent.setType("audio/*");
        } else {
            intent.setType("*/*");
        }
        startActivityForResult(call, intent, "onMediaPicked");
    }

    @ActivityCallback
    private void onMediaPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result == null || result.getResultCode() != Activity.RESULT_OK || result.getData() == null || result.getData().getData() == null) {
            JSObject cancelled = new JSObject();
            cancelled.put("cancelled", true);
            call.resolve(cancelled);
            return;
        }

        Uri uri = result.getData().getData();
        Context context = getContext();
        if (context == null || uri == null) {
            call.reject("Android context or selected file URI was unavailable.");
            return;
        }

        executor.execute(() -> {
            try {
                ContentResolver resolver = context.getContentResolver();
                String resolvedName = "attachment.bin";
                long queriedSize = 0L;
                try (Cursor cursor = resolver.query(uri, new String[] { OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE }, null, null, null)) {
                    if (cursor != null && cursor.moveToFirst()) {
                        int nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                        int sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE);
                        if (nameIdx >= 0) {
                            String candidate = cursor.getString(nameIdx);
                            if (candidate != null && !candidate.trim().isEmpty()) {
                                resolvedName = candidate.trim();
                            }
                        }
                        if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
                            queriedSize = cursor.getLong(sizeIdx);
                        }
                    }
                } catch (Exception ignored) {
                }

                if (queriedSize > CaduxMediaStore.MAX_MEDIA_BYTES) {
                    call.reject("Selected file exceeds the 50 MiB upload limit.");
                    return;
                }

                String safeName = CaduxMediaStore.sanitizeFileName(resolvedName);
                String mimeType = CaduxMediaStore.normalizeMimeType(resolver.getType(uri));
                String tempKey = "pick_" + UUID.randomUUID().toString().replace("-", "");
                File tempFile = CaduxMediaStore.resolveTempFile(context.getCacheDir(), tempKey);

                CaduxMediaStore.SavedFileResult saved;
                try (InputStream in = resolver.openInputStream(uri)) {
                    if (in == null) {
                        call.reject("Could not read selected file stream.");
                        return;
                    }
                    saved = CaduxMediaStore.saveStreamWithIntegrity(
                        in,
                        tempFile,
                        CaduxMediaStore.MAX_MEDIA_BYTES,
                        0L,
                        null,
                        queriedSize,
                        null
                    );
                }

                JSObject payload = new JSObject();
                payload.put("cancelled", false);
                payload.put("tempKey", tempKey);
                payload.put("fileName", safeName);
                payload.put("mimeType", mimeType);
                payload.put("sizeBytes", saved.sizeBytes);
                payload.put("sha256", saved.sha256);
                payload.put("filePath", saved.file.getAbsolutePath());
                probeMediaMetadata(tempFile, mimeType, payload);
                call.resolve(payload);
            } catch (Exception error) {
                call.reject(error.getMessage() != null ? error.getMessage() : "Could not stage selected file.");
            }
        });
    }

    @PluginMethod
    public void saveUploadedTempToLocalStore(PluginCall call) {
        Context context = getContext();
        String uid = call.getString("uid", "");
        String conversationId = call.getString("conversationId", "");
        String mediaId = call.getString("mediaId", "");
        String tempKey = call.getString("tempKey", "");
        String fileName = call.getString("fileName", "attachment.bin");
        String mimeType = call.getString("mimeType", "application/octet-stream");
        String mediaCategory = call.getString("mediaCategory", "");
        String sha256 = call.getString("sha256", "");
        if (context == null) {
            call.reject("Android context unavailable.");
            return;
        }
        executor.execute(() -> {
            try {
                File tempFile = CaduxMediaStore.resolveTempFile(context.getCacheDir(), tempKey);
                if (!tempFile.exists()) {
                    call.reject("Uploaded temporary file is missing.");
                    return;
                }
                File targetFile = CaduxMediaStore.resolveTargetFile(context.getFilesDir(), uid, conversationId, mediaId);
                CaduxMediaStore.SavedFileResult saved;
                try (InputStream in = new FileInputStream(tempFile)) {
                    saved = CaduxMediaStore.saveStreamWithIntegrity(
                        in,
                        targetFile,
                        CaduxMediaStore.MAX_MEDIA_BYTES,
                        tempFile.length(),
                        sha256,
                        tempFile.length(),
                        null
                    );
                }
                //noinspection ResultOfMethodCallIgnored
                tempFile.delete();

                CaduxMediaStore.getInstance(context).upsertEntry(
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

                JSObject res = new JSObject();
                res.put("filePath", saved.file.getAbsolutePath());
                res.put("sizeBytes", saved.sizeBytes);
                call.resolve(res);
            } catch (Exception error) {
                call.reject(error.getMessage() != null ? error.getMessage() : "Could not persist uploaded media.");
            }
        });
    }

    @PluginMethod
    public void saveBase64ToLocalStore(PluginCall call) {
        Context context = getContext();
        String uid = call.getString("uid", "");
        String conversationId = call.getString("conversationId", "");
        String mediaId = call.getString("mediaId", "");
        String base64Data = call.getString("base64Data", "");
        String fileName = call.getString("fileName", "attachment.bin");
        String mimeType = call.getString("mimeType", "application/octet-stream");
        String mediaCategory = call.getString("mediaCategory", "");
        String sha256 = call.getString("sha256", "");
        if (context == null || base64Data.isEmpty()) {
            call.reject("Invalid parameters for local media storage.");
            return;
        }
        executor.execute(() -> {
            try {
                byte[] decoded = Base64.decode(base64Data, Base64.DEFAULT);
                if (decoded.length <= 0 || decoded.length > CaduxMediaStore.MAX_MEDIA_BYTES) {
                    call.reject("Media size is invalid.");
                    return;
                }
                File targetFile = CaduxMediaStore.resolveTargetFile(context.getFilesDir(), uid, conversationId, mediaId);
                try (FileOutputStream out = new FileOutputStream(targetFile)) {
                    out.write(decoded);
                    out.getFD().sync();
                }
                CaduxMediaStore.getInstance(context).upsertEntry(
                    uid,
                    conversationId,
                    mediaId,
                    targetFile.getAbsolutePath(),
                    fileName,
                    mimeType,
                    mediaCategory,
                    decoded.length,
                    sha256
                );
                JSObject res = new JSObject();
                res.put("filePath", targetFile.getAbsolutePath());
                res.put("sizeBytes", decoded.length);
                call.resolve(res);
            } catch (Exception error) {
                call.reject(error.getMessage() != null ? error.getMessage() : "Could not save base64 media.");
            }
        });
    }

    @PluginMethod
    public void getLocalMediaInfo(PluginCall call) {
        Context context = getContext();
        String uid = call.getString("uid", "");
        String conversationId = call.getString("conversationId", "");
        String mediaId = call.getString("mediaId", "");
        if (context == null || uid.isEmpty() || conversationId.isEmpty() || mediaId.isEmpty()) {
            JSObject missing = new JSObject();
            missing.put("exists", false);
            call.resolve(missing);
            return;
        }
        executor.execute(() -> {
            try {
                CaduxMediaStore.MediaEntry entry = CaduxMediaStore.getInstance(context).getEntry(uid, conversationId, mediaId);
                JSObject res = new JSObject();
                if (entry == null) {
                    res.put("exists", false);
                } else {
                    res.put("exists", true);
                    res.put("filePath", entry.filePath);
                    res.put("fileName", entry.fileName);
                    res.put("mimeType", entry.mimeType);
                    res.put("sizeBytes", entry.sizeBytes);
                    res.put("mediaCategory", entry.mediaCategory);
                }
                call.resolve(res);
            } catch (Exception error) {
                JSObject missing = new JSObject();
                missing.put("exists", false);
                call.resolve(missing);
            }
        });
    }

    @PluginMethod
    public void listLocalMedia(PluginCall call) {
        Context context = getContext();
        String uid = call.getString("uid", "");
        if (context == null || uid.isEmpty()) {
            JSObject empty = new JSObject();
            empty.put("entries", new com.getcapacitor.JSArray());
            call.resolve(empty);
            return;
        }
        executor.execute(() -> {
            com.getcapacitor.JSArray items = new com.getcapacitor.JSArray();
            try {
                for (CaduxMediaStore.MediaEntry entry : CaduxMediaStore.getInstance(context).listEntriesForUser(uid)) {
                    JSObject obj = new JSObject();
                    obj.put("uid", entry.uid);
                    obj.put("conversationId", entry.conversationId);
                    obj.put("mediaId", entry.mediaId);
                    obj.put("filePath", entry.filePath);
                    obj.put("fileName", entry.fileName);
                    obj.put("mimeType", entry.mimeType);
                    obj.put("mediaCategory", entry.mediaCategory);
                    obj.put("sizeBytes", entry.sizeBytes);
                    obj.put("sha256", entry.sha256);
                    obj.put("savedAtMs", entry.updatedAtMs);
                    items.put(obj);
                }
            } catch (Exception ignored) {
            }
            JSObject res = new JSObject();
            res.put("entries", items);
            call.resolve(res);
        });
    }

    @PluginMethod
    public void uploadPresignedPart(PluginCall call) {
        Context context = getContext();
        String transferId = call.getString("transferId", "");
        String tempKey = call.getString("tempKey", "");
        String targetUrl = call.getString("url", "");
        long offset = call.getInt("offset", 0);
        long length = call.getInt("length", 0);
        JSObject headers = call.getObject("headers", new JSObject());

        if (context == null || transferId.isEmpty() || tempKey.isEmpty() || targetUrl.isEmpty() || length <= 0 || offset < 0) {
            call.reject("Invalid parameters for presigned upload part.");
            return;
        }
        if (!isSafeTransferUrl(context, targetUrl)) {
            call.reject("Refusing insecure upload transfer URL.");
            return;
        }

        executor.execute(() -> {
            ActiveTransfer transfer = new ActiveTransfer();
            activeTransfers.put(transferId, transfer);
            try {
                File tempFile = CaduxMediaStore.resolveTempFile(context.getCacheDir(), tempKey);
                if (!tempFile.exists()) {
                    call.reject("Staged upload file missing.");
                    return;
                }
                if (offset + length > tempFile.length()) {
                    call.reject("Upload chunk range exceeds file length.");
                    return;
                }

                HttpURLConnection conn = (HttpURLConnection) new URL(targetUrl).openConnection();
                transfer.connection = conn;
                conn.setRequestMethod("PUT");
                conn.setDoOutput(true);
                conn.setConnectTimeout(20_000);
                conn.setReadTimeout(90_000);
                conn.setFixedLengthStreamingMode(length);

                if (headers != null) {
                    Iterator<String> keys = headers.keys();
                    while (keys.hasNext()) {
                        String key = keys.next();
                        String value = headers.optString(key, "");
                        if (key != null && !key.isEmpty() && !value.isEmpty()) {
                            conn.setRequestProperty(key, value);
                        }
                    }
                }

                byte[] buffer = new byte[64 * 1024];
                long remaining = length;
                long sent = 0L;
                long lastEmit = 0L;
                try (RandomAccessFile raf = new RandomAccessFile(tempFile, "r");
                     OutputStream out = conn.getOutputStream()) {
                    raf.seek(offset);
                    while (remaining > 0L) {
                        if (transfer.cancelled.get()) {
                            throw new IOException("upload_cancelled");
                        }
                        int toRead = (int) Math.min(buffer.length, remaining);
                        int read = raf.read(buffer, 0, toRead);
                        if (read <= 0) break;
                        out.write(buffer, 0, read);
                        sent += read;
                        remaining -= read;
                        if (sent - lastEmit >= 65536L || remaining == 0L) {
                            lastEmit = sent;
                            emitTransferProgress(transferId, sent, length);
                        }
                    }
                    out.flush();
                }

                int status = conn.getResponseCode();
                if (status < 200 || status >= 300) {
                    String errBody = readErrorStream(conn);
                    call.reject("Storage upload failed (" + status + ")" + (errBody.isEmpty() ? "" : ": " + errBody));
                    return;
                }

                String eTag = conn.getHeaderField("ETag");
                if (eTag == null) {
                    eTag = conn.getHeaderField("etag");
                }
                JSObject res = new JSObject();
                res.put("eTag", eTag != null ? eTag : "");
                res.put("status", status);
                call.resolve(res);
            } catch (Exception error) {
                call.reject(error.getMessage() != null ? error.getMessage() : "Upload transfer failed.");
            } finally {
                activeTransfers.remove(transferId);
                if (transfer.connection != null) {
                    try {
                        transfer.connection.disconnect();
                    } catch (Exception ignored) {
                    }
                }
            }
        });
    }

    @PluginMethod
    public void downloadPresignedToLocal(PluginCall call) {
        Context context = getContext();
        String transferId = call.getString("transferId", "");
        String uid = call.getString("uid", "");
        String conversationId = call.getString("conversationId", "");
        String mediaId = call.getString("mediaId", "");
        String url = call.getString("url", "");
        String expectedSha256 = call.getString("expectedSha256", "");
        long expectedSizeBytes = call.getInt("expectedSizeBytes", 0);
        String fileName = call.getString("fileName", "attachment.bin");
        String mimeType = call.getString("mimeType", "application/octet-stream");
        String mediaCategory = call.getString("mediaCategory", "");

        if (context == null || transferId.isEmpty() || uid.isEmpty() || conversationId.isEmpty() || mediaId.isEmpty() || url.isEmpty()) {
            call.reject("Invalid download parameters.");
            return;
        }
        if (!isSafeTransferUrl(context, url)) {
            call.reject("Refusing insecure download transfer URL.");
            return;
        }

        executor.execute(() -> {
            ActiveTransfer transfer = new ActiveTransfer();
            activeTransfers.put(transferId, transfer);
            try {
                File targetFile = CaduxMediaStore.resolveTargetFile(context.getFilesDir(), uid, conversationId, mediaId);
                HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
                transfer.connection = conn;
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(20_000);
                conn.setReadTimeout(90_000);

                int status = conn.getResponseCode();
                if (status < 200 || status >= 300) {
                    call.reject("Storage download failed (" + status + ").");
                    return;
                }

                long contentLength = conn.getContentLengthLong();
                long totalHint = expectedSizeBytes > 0L ? expectedSizeBytes : Math.max(0L, contentLength);
                CaduxMediaStore.SavedFileResult saved;
                try (InputStream in = new BufferedInputStream(conn.getInputStream())) {
                    saved = CaduxMediaStore.saveStreamWithIntegrity(
                        in,
                        targetFile,
                        CaduxMediaStore.MAX_MEDIA_BYTES,
                        expectedSizeBytes,
                        expectedSha256,
                        totalHint,
                        new CaduxMediaStore.TransferProgressCallback() {
                            @Override
                            public void onProgress(long bytesTransferred, long totalBytes) {
                                emitTransferProgress(transferId, bytesTransferred, totalBytes);
                            }

                            @Override
                            public boolean isCancelled() {
                                return transfer.cancelled.get();
                            }
                        }
                    );
                }

                CaduxMediaStore.getInstance(context).upsertEntry(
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

                JSObject res = new JSObject();
                res.put("filePath", saved.file.getAbsolutePath());
                res.put("sizeBytes", saved.sizeBytes);
                call.resolve(res);
            } catch (Exception error) {
                call.reject(error.getMessage() != null ? error.getMessage() : "Media download failed.");
            } finally {
                activeTransfers.remove(transferId);
                if (transfer.connection != null) {
                    try {
                        transfer.connection.disconnect();
                    } catch (Exception ignored) {
                    }
                }
            }
        });
    }

    @PluginMethod
    public void cancelTransfer(PluginCall call) {
        String transferId = call.getString("transferId", "");
        ActiveTransfer transfer = activeTransfers.get(transferId);
        if (transfer != null) {
            transfer.cancelled.set(true);
            HttpURLConnection conn = transfer.connection;
            if (conn != null) {
                executor.execute(() -> {
                    try {
                        conn.disconnect();
                    } catch (Exception ignored) {
                    }
                });
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void openMediaExternally(PluginCall call) {
        Context context = getContext();
        String uid = call.getString("uid", "");
        String conversationId = call.getString("conversationId", "");
        String mediaId = call.getString("mediaId", "");
        String fileName = call.getString("fileName", "attachment.bin");
        String mimeType = call.getString("mimeType", "application/octet-stream");
        if (context == null) {
            call.reject("Android context unavailable.");
            return;
        }

        executor.execute(() -> {
            try {
                File source = CaduxMediaStore.resolveTargetFile(context.getFilesDir(), uid, conversationId, mediaId);
                if (!source.exists()) {
                    call.reject("Download the file first before opening it.");
                    return;
                }
                File shareFile = CaduxMediaStore.resolveShareFile(context.getCacheDir(), mediaId, fileName);
                copyFile(source, shareFile);
                Uri uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", shareFile);
                String safeMime = CaduxMediaStore.normalizeMimeType(mimeType);
                Intent viewIntent = new Intent(Intent.ACTION_VIEW);
                viewIntent.setDataAndType(uri, safeMime);
                viewIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                Intent chooser = Intent.createChooser(viewIntent, CaduxMediaStore.sanitizeFileName(fileName));
                chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(chooser);
                call.resolve();
            } catch (Exception error) {
                call.reject(error.getMessage() != null ? error.getMessage() : "No app available to open this file.");
            }
        });
    }

    @PluginMethod
    public void saveMediaToDownloads(PluginCall call) {
        Context context = getContext();
        String uid = call.getString("uid", "");
        String conversationId = call.getString("conversationId", "");
        String mediaId = call.getString("mediaId", "");
        String fileName = call.getString("fileName", "attachment.bin");
        String mimeType = call.getString("mimeType", "application/octet-stream");
        if (context == null) {
            call.reject("Android context unavailable.");
            return;
        }

        executor.execute(() -> {
            try {
                File source = CaduxMediaStore.resolveTargetFile(context.getFilesDir(), uid, conversationId, mediaId);
                if (!source.exists()) {
                    call.reject("Local media file is not downloaded yet.");
                    return;
                }
                String safeName = CaduxMediaStore.sanitizeFileName(fileName);
                String safeMime = CaduxMediaStore.normalizeMimeType(mimeType);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                    values.put(MediaStore.Downloads.MIME_TYPE, safeMime);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/Cadux");
                    values.put(MediaStore.Downloads.IS_PENDING, 1);

                    ContentResolver resolver = context.getContentResolver();
                    Uri collection = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY);
                    Uri itemUri = resolver.insert(collection, values);
                    if (itemUri == null) {
                        call.reject("Could not create entry in Downloads.");
                        return;
                    }
                    try (InputStream in = new FileInputStream(source);
                         OutputStream out = resolver.openOutputStream(itemUri)) {
                        if (out == null) {
                            resolver.delete(itemUri, null, null);
                            call.reject("Could not open Downloads output stream.");
                            return;
                        }
                        byte[] buf = new byte[64 * 1024];
                        int read;
                        while ((read = in.read(buf)) != -1) {
                            out.write(buf, 0, read);
                        }
                        out.flush();
                    }
                    ContentValues done = new ContentValues();
                    done.put(MediaStore.Downloads.IS_PENDING, 0);
                    resolver.update(itemUri, done, null, null);
                    JSObject res = new JSObject();
                    res.put("saved", true);
                    call.resolve(res);
                } else {
                    File shareFile = CaduxMediaStore.resolveShareFile(context.getCacheDir(), mediaId, safeName);
                    copyFile(source, shareFile);
                    Uri uri = FileProvider.getUriForFile(context, context.getPackageName() + ".fileprovider", shareFile);
                    Intent sendIntent = new Intent(Intent.ACTION_SEND);
                    sendIntent.setType(safeMime);
                    sendIntent.putExtra(Intent.EXTRA_STREAM, uri);
                    sendIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                    Intent chooser = Intent.createChooser(sendIntent, "Save " + safeName);
                    chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    context.startActivity(chooser);
                    JSObject res = new JSObject();
                    res.put("saved", true);
                    call.resolve(res);
                }
            } catch (Exception error) {
                call.reject(error.getMessage() != null ? error.getMessage() : "Could not save media to Downloads.");
            }
        });
    }

    @PluginMethod
    public void deleteLocalMedia(PluginCall call) {
        Context context = getContext();
        String uid = call.getString("uid", "");
        String conversationId = call.getString("conversationId", "");
        String mediaId = call.getString("mediaId", "");
        if (context == null || uid.isEmpty() || conversationId.isEmpty() || mediaId.isEmpty()) {
            call.resolve();
            return;
        }
        executor.execute(() -> {
            try {
                CaduxMediaStore.getInstance(context).deleteEntry(uid, conversationId, mediaId);
            } catch (Exception ignored) {
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void syncMediaWorkerConfig(PluginCall call) {
        Context context = getContext();
        if (context != null) {
            String mediaWorkerUrl = call.getString("mediaWorkerUrl", "").trim();
            String firebaseProjectId = call.getString("firebaseProjectId", "").trim();
            String uid = call.getString("uid", "").trim();
            String deviceId = call.getString("deviceId", "").trim();
            context.getSharedPreferences(CaduxMediaStore.PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString("mediaWorkerUrl", mediaWorkerUrl)
                .putString("firebaseProjectId", firebaseProjectId)
                .putString("uid", uid)
                .putString("deviceId", deviceId)
                .apply();
        }
        call.resolve();
    }

    @PluginMethod
    public void enqueueBackgroundMediaSync(PluginCall call) {
        Context context = getContext();
        if (context != null) {
            String conversationId = call.getString("conversationId", "");
            String mediaId = call.getString("mediaId", "");
            scheduleBackgroundSync(context, conversationId, mediaId);
        }
        call.resolve();
    }

    static void scheduleBackgroundSync(Context context, String conversationId, String mediaId) {
        if (context == null) return;
        try {
            Data inputData = new Data.Builder()
                .putString("conversationId", conversationId != null ? conversationId.trim() : "")
                .putString("mediaId", mediaId != null ? mediaId.trim() : "")
                .build();
            Constraints constraints = new Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build();
            OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(CaduxMediaTransferWorker.class)
                .setConstraints(constraints)
                .setInputData(inputData)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                .build();
            String uniqueName = (conversationId != null && !conversationId.isEmpty() && mediaId != null && !mediaId.isEmpty())
                ? WORK_SYNC_NAME + "_" + mediaId
                : WORK_SYNC_NAME;
            WorkManager.getInstance(context.getApplicationContext()).enqueueUniqueWork(
                uniqueName,
                ExistingWorkPolicy.KEEP,
                request
            );
        } catch (Exception ignored) {
        }
    }

    private void emitTransferProgress(String transferId, long bytesTransferred, long totalBytes) {
        JSObject payload = new JSObject();
        payload.put("transferId", transferId);
        payload.put("bytesTransferred", bytesTransferred);
        payload.put("totalBytes", Math.max(bytesTransferred, totalBytes));
        notifyListeners("mediaTransferProgress", payload);
    }

    private static void probeMediaMetadata(File file, String mimeType, JSObject payload) {
        String category = CaduxMediaStore.inferMediaCategory(mimeType);
        if ("image".equals(category)) {
            BitmapFactory.Options opts = new BitmapFactory.Options();
            opts.inJustDecodeBounds = true;
            BitmapFactory.decodeFile(file.getAbsolutePath(), opts);
            if (opts.outWidth > 0 && opts.outHeight > 0) {
                payload.put("width", opts.outWidth);
                payload.put("height", opts.outHeight);
            }
            return;
        }
        if ("video".equals(category) || "audio".equals(category)) {
            MediaMetadataRetriever retriever = new MediaMetadataRetriever();
            try {
                retriever.setDataSource(file.getAbsolutePath());
                String durationStr = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION);
                if (durationStr != null) {
                    long durationMs = Long.parseLong(durationStr.trim());
                    if (durationMs > 0L) {
                        payload.put("durationMs", durationMs);
                    }
                }
                if ("video".equals(category)) {
                    String widthStr = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH);
                    String heightStr = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT);
                    if (widthStr != null && heightStr != null) {
                        int w = Integer.parseInt(widthStr.trim());
                        int h = Integer.parseInt(heightStr.trim());
                        if (w > 0 && h > 0) {
                            payload.put("width", w);
                            payload.put("height", h);
                        }
                    }
                }
            } catch (Exception ignored) {
            } finally {
                try {
                    retriever.release();
                } catch (Exception ignored) {
                }
            }
        }
    }

    private static void copyFile(File source, File dest) throws IOException {
        try (InputStream in = new FileInputStream(source);
             OutputStream out = new FileOutputStream(dest)) {
            byte[] buf = new byte[64 * 1024];
            int read;
            while ((read = in.read(buf)) != -1) {
                out.write(buf, 0, read);
            }
            out.flush();
        }
    }

    private static String readErrorStream(HttpURLConnection conn) {
        try (InputStream err = conn.getErrorStream()) {
            if (err == null) return "";
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[2048];
            int len;
            while ((len = err.read(buf)) != -1 && out.size() < 4096) {
                out.write(buf, 0, len);
            }
            return out.toString(StandardCharsets.UTF_8.name()).trim().toLowerCase(Locale.US);
        } catch (Exception ignored) {
            return "";
        }
    }

    private static boolean isSafeTransferUrl(Context context, String rawUrl) {
        if (rawUrl == null || rawUrl.trim().isEmpty()) return false;
        try {
            URI uri = URI.create(rawUrl.trim());
            String scheme = uri.getScheme();
            String host = uri.getHost();
            if (scheme == null || host == null || host.trim().isEmpty()) return false;
            if ("https".equalsIgnoreCase(scheme)) return true;
            boolean isDebuggable = context != null
                && (context.getApplicationInfo().flags & ApplicationInfo.FLAG_DEBUGGABLE) != 0;
            if (isDebuggable && "http".equalsIgnoreCase(scheme)) {
                String lower = host.toLowerCase(Locale.US);
                return "127.0.0.1".equals(lower) || "localhost".equals(lower) || "10.0.2.2".equals(lower);
            }
            return false;
        } catch (Exception ignored) {
            return false;
        }
    }
}
