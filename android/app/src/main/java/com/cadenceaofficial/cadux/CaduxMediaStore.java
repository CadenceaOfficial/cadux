package com.cadenceaofficial.cadux;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;
import java.util.regex.Pattern;

public class CaduxMediaStore extends SQLiteOpenHelper {

    static final String PREFS_NAME = "cadux_media_prefs";
    static final long MAX_MEDIA_BYTES = 50L * 1024L * 1024L;

    private static final String DB_NAME = "cadux_media.db";
    private static final int DB_VERSION = 1;
    private static final String TABLE_MEDIA_FILES = "media_files";
    private static final Pattern SAFE_SEGMENT = Pattern.compile("^[A-Za-z0-9_-]{1,128}$");

    private static volatile CaduxMediaStore instance;
    private final Context appContext;

    public static final class MediaEntry {
        public final String uid;
        public final String conversationId;
        public final String mediaId;
        public final String filePath;
        public final String fileName;
        public final String mimeType;
        public final String mediaCategory;
        public final long sizeBytes;
        public final String sha256;
        public final long updatedAtMs;

        MediaEntry(
            String uid,
            String conversationId,
            String mediaId,
            String filePath,
            String fileName,
            String mimeType,
            String mediaCategory,
            long sizeBytes,
            String sha256,
            long updatedAtMs
        ) {
            this.uid = uid;
            this.conversationId = conversationId;
            this.mediaId = mediaId;
            this.filePath = filePath;
            this.fileName = fileName;
            this.mimeType = mimeType;
            this.mediaCategory = mediaCategory;
            this.sizeBytes = sizeBytes;
            this.sha256 = sha256;
            this.updatedAtMs = updatedAtMs;
        }
    }

    public static final class SavedFileResult {
        public final File file;
        public final long sizeBytes;
        public final String sha256;

        SavedFileResult(File file, long sizeBytes, String sha256) {
            this.file = file;
            this.sizeBytes = sizeBytes;
            this.sha256 = sha256;
        }
    }

    public interface TransferProgressCallback {
        void onProgress(long bytesTransferred, long totalBytes);
        boolean isCancelled();
    }

    private CaduxMediaStore(Context context) {
        super(context.getApplicationContext(), DB_NAME, null, DB_VERSION);
        this.appContext = context.getApplicationContext();
    }

    public static CaduxMediaStore getInstance(Context context) {
        if (instance == null) {
            synchronized (CaduxMediaStore.class) {
                if (instance == null) {
                    instance = new CaduxMediaStore(context);
                }
            }
        }
        return instance;
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL(
            "CREATE TABLE IF NOT EXISTS " + TABLE_MEDIA_FILES + " ("
                + "uid TEXT NOT NULL,"
                + "conversation_id TEXT NOT NULL,"
                + "media_id TEXT NOT NULL,"
                + "file_path TEXT NOT NULL,"
                + "file_name TEXT NOT NULL,"
                + "mime_type TEXT NOT NULL,"
                + "media_category TEXT NOT NULL,"
                + "size_bytes INTEGER NOT NULL,"
                + "sha256 TEXT NOT NULL,"
                + "updated_at_ms INTEGER NOT NULL,"
                + "PRIMARY KEY (uid, conversation_id, media_id)"
                + ")"
        );
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        // Schema v1 only; future migrations handled non-destructively.
    }

    public static String sanitizeIdentifier(String value) {
        String trimmed = value != null ? value.trim() : "";
        if (!SAFE_SEGMENT.matcher(trimmed).matches()) {
            throw new IllegalArgumentException("Invalid identifier segment.");
        }
        return trimmed;
    }

    public static String sanitizeFileName(String rawName) {
        String candidate = rawName != null ? rawName.trim() : "";
        int forwardSlash = candidate.lastIndexOf('/');
        int backSlash = candidate.lastIndexOf('\\');
        int cut = Math.max(forwardSlash, backSlash);
        if (cut >= 0 && cut + 1 < candidate.length()) {
            candidate = candidate.substring(cut + 1);
        }
        StringBuilder sb = new StringBuilder(candidate.length());
        for (int i = 0; i < candidate.length(); i++) {
            char ch = candidate.charAt(i);
            if (ch < 32 || ch == '/' || ch == '\\' || ch == ':' || ch == '*' || ch == '?' || ch == '"' || ch == '<' || ch == '>' || ch == '|') {
                sb.append('_');
            } else {
                sb.append(ch);
            }
        }
        String cleaned = sb.toString().trim();
        while (cleaned.contains("..")) {
            cleaned = cleaned.replace("..", "");
        }
        cleaned = cleaned.trim();
        while (cleaned.startsWith(".")) {
            cleaned = cleaned.substring(1).trim();
        }
        if (cleaned.isEmpty()) {
            return "attachment.bin";
        }
        if (cleaned.length() > 120) {
            int dot = cleaned.lastIndexOf('.');
            if (dot > 0 && cleaned.length() - dot <= 12) {
                String ext = cleaned.substring(dot);
                cleaned = cleaned.substring(0, 120 - ext.length()) + ext;
            } else {
                cleaned = cleaned.substring(0, 120);
            }
        }
        return cleaned;
    }

    public static String normalizeMimeType(String rawMime) {
        if (rawMime == null) return "application/octet-stream";
        String lower = rawMime.trim().toLowerCase(Locale.US);
        int semi = lower.indexOf(';');
        if (semi >= 0) {
            lower = lower.substring(0, semi).trim();
        }
        return lower.isEmpty() ? "application/octet-stream" : lower;
    }

    public static String inferMediaCategory(String rawMime) {
        String mime = normalizeMimeType(rawMime);
        if (mime.startsWith("image/")) return "image";
        if (mime.startsWith("video/")) return "video";
        if (mime.startsWith("audio/")) return "audio";
        return "document";
    }

    public static String formatMediaNotificationBody(String fileName, String mediaCategory, boolean showPreview) {
        if (!showPreview) {
            return "New attachment";
        }
        String category = mediaCategory != null ? mediaCategory.trim().toLowerCase(Locale.US) : "document";
        String label;
        switch (category) {
            case "image":
                label = "Photo";
                break;
            case "video":
                label = "Video";
                break;
            case "audio":
                label = "Audio message";
                break;
            default:
                label = "Document";
                break;
        }
        String safeName = sanitizeFileName(fileName);
        if (fileName == null || fileName.trim().isEmpty() || "attachment.bin".equals(safeName)) {
            return label;
        }
        return label + ": " + safeName;
    }

    public static File resolveTargetFile(File filesDir, String uid, String conversationId, String mediaId) throws IOException {
        String safeUid = sanitizeIdentifier(uid);
        String safeConv = sanitizeIdentifier(conversationId);
        String safeMedia = sanitizeIdentifier(mediaId);
        File mediaRoot = new File(filesDir, "cadux_media");
        File target = new File(new File(new File(mediaRoot, safeUid), safeConv), safeMedia + ".bin");
        String canonicalRoot = mediaRoot.getCanonicalPath();
        String canonicalTarget = target.getCanonicalPath();
        if (!canonicalTarget.startsWith(canonicalRoot + File.separator)) {
            throw new IOException("Resolved media path escapes app-private storage.");
        }
        File parent = target.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            throw new IOException("Could not create local media directory.");
        }
        return target;
    }

    public static File resolveTempFile(File cacheDir, String tempKey) throws IOException {
        String safeKey = sanitizeIdentifier(tempKey);
        File tempRoot = new File(cacheDir, "cadux_media_temp");
        if (!tempRoot.exists() && !tempRoot.mkdirs()) {
            throw new IOException("Could not create temp media directory.");
        }
        File target = new File(tempRoot, safeKey + ".tmp");
        String canonicalRoot = tempRoot.getCanonicalPath();
        String canonicalTarget = target.getCanonicalPath();
        if (!canonicalTarget.startsWith(canonicalRoot + File.separator)) {
            throw new IOException("Resolved temp path escapes cache directory.");
        }
        return target;
    }

    public static File resolveShareFile(File cacheDir, String mediaId, String fileName) throws IOException {
        String safeMedia = sanitizeIdentifier(mediaId);
        String safeName = sanitizeFileName(fileName);
        File shareRoot = new File(cacheDir, "cadux_share");
        if (!shareRoot.exists() && !shareRoot.mkdirs()) {
            throw new IOException("Could not create share cache directory.");
        }
        File target = new File(shareRoot, safeMedia + "_" + safeName);
        String canonicalRoot = shareRoot.getCanonicalPath();
        String canonicalTarget = target.getCanonicalPath();
        if (!canonicalTarget.startsWith(canonicalRoot + File.separator)) {
            throw new IOException("Resolved share path escapes cache directory.");
        }
        return target;
    }

    public static SavedFileResult saveStreamWithIntegrity(
        InputStream input,
        File targetFile,
        long maxBytes,
        long expectedSizeBytes,
        String expectedSha256,
        long progressTotalBytes,
        TransferProgressCallback callback
    ) throws IOException {
        File parent = targetFile.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs()) {
            throw new IOException("Failed to create target parent directory.");
        }
        File partFile = new File(parent, targetFile.getName() + ".part");
        if (partFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            partFile.delete();
        }
        MessageDigest digest;
        try {
            digest = MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException err) {
            throw new IOException("SHA-256 unavailable.", err);
        }

        long totalRead = 0L;
        byte[] buffer = new byte[64 * 1024];
        try (FileOutputStream out = new FileOutputStream(partFile)) {
            int read;
            long lastProgressAt = 0L;
            while ((read = input.read(buffer)) != -1) {
                if (callback != null && callback.isCancelled()) {
                    throw new IOException("transfer_cancelled");
                }
                totalRead += read;
                if (totalRead > maxBytes) {
                    throw new IOException("Media file exceeds the 50 MiB limit.");
                }
                digest.update(buffer, 0, read);
                out.write(buffer, 0, read);
                if (callback != null && (totalRead - lastProgressAt >= 65536L || totalRead == progressTotalBytes)) {
                    lastProgressAt = totalRead;
                    callback.onProgress(totalRead, progressTotalBytes > 0 ? progressTotalBytes : totalRead);
                }
            }
            out.getFD().sync();
        } catch (IOException err) {
            //noinspection ResultOfMethodCallIgnored
            partFile.delete();
            throw err;
        }

        if (totalRead <= 0L) {
            //noinspection ResultOfMethodCallIgnored
            partFile.delete();
            throw new IOException("Downloaded or selected file is empty.");
        }
        if (expectedSizeBytes > 0L && totalRead != expectedSizeBytes) {
            //noinspection ResultOfMethodCallIgnored
            partFile.delete();
            throw new IOException("Downloaded byte count does not match expected media size.");
        }

        String actualSha = bytesToHex(digest.digest());
        if (expectedSha256 != null && !expectedSha256.trim().isEmpty()
            && !actualSha.equalsIgnoreCase(expectedSha256.trim())) {
            //noinspection ResultOfMethodCallIgnored
            partFile.delete();
            throw new IOException("Downloaded media SHA-256 verification failed.");
        }

        if (targetFile.exists()) {
            //noinspection ResultOfMethodCallIgnored
            targetFile.delete();
        }
        if (!partFile.renameTo(targetFile)) {
            //noinspection ResultOfMethodCallIgnored
            partFile.delete();
            throw new IOException("Could not finalize downloaded media file.");
        }
        if (callback != null) {
            callback.onProgress(totalRead, progressTotalBytes > 0 ? progressTotalBytes : totalRead);
        }
        return new SavedFileResult(targetFile, totalRead, actualSha);
    }

    public synchronized void upsertEntry(
        String uid,
        String conversationId,
        String mediaId,
        String filePath,
        String fileName,
        String mimeType,
        String mediaCategory,
        long sizeBytes,
        String sha256
    ) {
        String safeUid = sanitizeIdentifier(uid);
        String safeConv = sanitizeIdentifier(conversationId);
        String safeMedia = sanitizeIdentifier(mediaId);
        SQLiteDatabase db = getWritableDatabase();
        ContentValues values = new ContentValues();
        values.put("uid", safeUid);
        values.put("conversation_id", safeConv);
        values.put("media_id", safeMedia);
        values.put("file_path", filePath);
        values.put("file_name", sanitizeFileName(fileName));
        values.put("mime_type", normalizeMimeType(mimeType));
        values.put("media_category", inferMediaCategory(mimeType));
        if (mediaCategory != null && !mediaCategory.trim().isEmpty()) {
            values.put("media_category", mediaCategory.trim().toLowerCase(Locale.US));
        }
        values.put("size_bytes", sizeBytes);
        values.put("sha256", sha256 != null ? sha256.toLowerCase(Locale.US) : "");
        values.put("updated_at_ms", System.currentTimeMillis());
        db.insertWithOnConflict(TABLE_MEDIA_FILES, null, values, SQLiteDatabase.CONFLICT_REPLACE);
    }

    public synchronized MediaEntry getEntry(String uid, String conversationId, String mediaId) {
        String safeUid = sanitizeIdentifier(uid);
        String safeConv = sanitizeIdentifier(conversationId);
        String safeMedia = sanitizeIdentifier(mediaId);
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor cursor = db.query(
            TABLE_MEDIA_FILES,
            new String[] {
                "uid",
                "conversation_id",
                "media_id",
                "file_path",
                "file_name",
                "mime_type",
                "media_category",
                "size_bytes",
                "sha256",
                "updated_at_ms"
            },
            "uid = ? AND conversation_id = ? AND media_id = ?",
            new String[] { safeUid, safeConv, safeMedia },
            null,
            null,
            null
        )) {
            if (!cursor.moveToFirst()) {
                return null;
            }
            MediaEntry entry = new MediaEntry(
                cursor.getString(0),
                cursor.getString(1),
                cursor.getString(2),
                cursor.getString(3),
                cursor.getString(4),
                cursor.getString(5),
                cursor.getString(6),
                cursor.getLong(7),
                cursor.getString(8),
                cursor.getLong(9)
            );
            File file = new File(entry.filePath);
            if (!file.exists() || !file.isFile()) {
                deleteEntry(safeUid, safeConv, safeMedia);
                return null;
            }
            return entry;
        }
    }

    public synchronized java.util.List<MediaEntry> listEntriesForUser(String uid) {
        String safeUid = sanitizeIdentifier(uid);
        java.util.List<MediaEntry> results = new java.util.ArrayList<>();
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor cursor = db.query(
            TABLE_MEDIA_FILES,
            new String[] {
                "uid",
                "conversation_id",
                "media_id",
                "file_path",
                "file_name",
                "mime_type",
                "media_category",
                "size_bytes",
                "sha256",
                "updated_at_ms"
            },
            "uid = ?",
            new String[] { safeUid },
            null,
            null,
            "updated_at_ms DESC",
            "200"
        )) {
            while (cursor.moveToNext()) {
                MediaEntry entry = new MediaEntry(
                    cursor.getString(0),
                    cursor.getString(1),
                    cursor.getString(2),
                    cursor.getString(3),
                    cursor.getString(4),
                    cursor.getString(5),
                    cursor.getString(6),
                    cursor.getLong(7),
                    cursor.getString(8),
                    cursor.getLong(9)
                );
                File file = new File(entry.filePath);
                if (file.exists() && file.isFile()) {
                    results.add(entry);
                }
            }
        }
        return results;
    }

    public synchronized void deleteEntry(String uid, String conversationId, String mediaId) {
        String safeUid = sanitizeIdentifier(uid);
        String safeConv = sanitizeIdentifier(conversationId);
        String safeMedia = sanitizeIdentifier(mediaId);
        try {
            File target = resolveTargetFile(appContext.getFilesDir(), safeUid, safeConv, safeMedia);
            if (target.exists()) {
                //noinspection ResultOfMethodCallIgnored
                target.delete();
            }
        } catch (Exception ignored) {
        }
        getWritableDatabase().delete(
            TABLE_MEDIA_FILES,
            "uid = ? AND conversation_id = ? AND media_id = ?",
            new String[] { safeUid, safeConv, safeMedia }
        );
    }

    public static String bytesToHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }
}
