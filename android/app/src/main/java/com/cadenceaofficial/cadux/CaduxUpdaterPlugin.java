package com.cadenceaofficial.cadux;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

@CapacitorPlugin(name = "CaduxUpdater")
public class CaduxUpdaterPlugin extends Plugin {

    private static final String LATEST_RELEASE_API = "https://api.github.com/repos/CadenceaOfficial/cadux/releases/latest";
    private static final String LATEST_RELEASE_WEB = "https://github.com/CadenceaOfficial/cadux/releases/latest";
    private static final int MAX_REDIRECTS = 5;

    private final ExecutorService executor = Executors.newSingleThreadExecutor();
    private volatile boolean downloadInFlight = false;
    private File pendingInstallFile = null;
    private boolean awaitingInstallPermission = false;

    @PluginMethod
    public void getAppInfo(PluginCall call) {
        JSObject result = new JSObject();
        result.put("versionName", currentVersionName());
        result.put("versionCode", currentVersionCode());
        call.resolve(result);
    }

    @PluginMethod
    public void checkForUpdate(PluginCall call) {
        executor.execute(() -> {
            try {
                JSObject result = fetchLatestReleaseInfo();
                call.resolve(result);
            } catch (Exception primaryError) {
                try {
                    JSObject fallback = fetchLatestReleaseViaRedirect();
                    call.resolve(fallback);
                } catch (Exception fallbackError) {
                    String detail = primaryError.getMessage() != null ? primaryError.getMessage() : "Unknown network error";
                    call.reject("Could not check GitHub Releases for updates (" + detail + ").", primaryError);
                }
            }
        });
    }

    private JSObject fetchLatestReleaseInfo() throws Exception {
        String jsonText = fetchText(LATEST_RELEASE_API);
        JSONObject release = new JSONObject(jsonText);
        String tagName = release.optString("tag_name", "").trim();
        String releaseName = release.optString("name", tagName).trim();
        String notes = release.optString("body", "").trim();
        String htmlUrl = release.optString("html_url", "").trim();

        String downloadUrl = "";
        String assetName = "";
        long assetSize = 0;

        JSONArray assets = release.optJSONArray("assets");
        if (assets != null) {
            for (int i = 0; i < assets.length(); i++) {
                JSONObject asset = assets.optJSONObject(i);
                if (asset == null) continue;
                String name = asset.optString("name", "");
                String browserUrl = asset.optString("browser_download_url", "");
                if (name.toLowerCase(Locale.US).endsWith(".apk") && isAllowedDownloadUrl(browserUrl)) {
                    assetName = name;
                    downloadUrl = browserUrl;
                    assetSize = asset.optLong("size", 0);
                    break;
                }
            }
        }

        String currentVersion = currentVersionName();
        boolean updateAvailable = !tagName.isEmpty()
            && !downloadUrl.isEmpty()
            && compareVersions(tagName, currentVersion) > 0;

        JSObject result = new JSObject();
        result.put("updateAvailable", updateAvailable);
        result.put("currentVersion", currentVersion);
        result.put("latestVersion", tagName);
        result.put("releaseName", releaseName);
        result.put("notes", notes);
        result.put("htmlUrl", htmlUrl);
        result.put("downloadUrl", downloadUrl);
        result.put("assetName", assetName);
        result.put("assetSize", assetSize);
        return result;
    }

    private JSObject fetchLatestReleaseViaRedirect() throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(LATEST_RELEASE_WEB).openConnection();
        conn.setInstanceFollowRedirects(false);
        conn.setConnectTimeout(15000);
        conn.setReadTimeout(15000);
        conn.setRequestProperty("User-Agent", "Cadux-Android-Updater");
        try {
            int status = conn.getResponseCode();
            String location = conn.getHeaderField("Location");
            if ((status < 300 || status >= 400) || location == null || !location.contains("/releases/tag/")) {
                throw new IOException("GitHub web release redirect returned HTTP " + status);
            }
            int idx = location.lastIndexOf("/releases/tag/");
            String tagName = location.substring(idx + "/releases/tag/".length()).trim();
            if (tagName.isEmpty()) {
                throw new IOException("Could not determine latest release tag.");
            }
            String assetName = "Cadux-" + tagName + ".apk";
            String downloadUrl = "https://github.com/CadenceaOfficial/cadux/releases/download/" + tagName + "/" + assetName;
            String currentVersion = currentVersionName();
            boolean updateAvailable = compareVersions(tagName, currentVersion) > 0;

            JSObject result = new JSObject();
            result.put("updateAvailable", updateAvailable);
            result.put("currentVersion", currentVersion);
            result.put("latestVersion", tagName);
            result.put("releaseName", "Cadux " + tagName);
            result.put("notes", "");
            result.put("htmlUrl", location);
            result.put("downloadUrl", downloadUrl);
            result.put("assetName", assetName);
            result.put("assetSize", 0);
            return result;
        } finally {
            conn.disconnect();
        }
    }

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        String downloadUrl = call.getString("url", "").trim();
        if (!isAllowedDownloadUrl(downloadUrl)) {
            call.reject("Invalid update download URL.");
            return;
        }
        if (downloadInFlight) {
            call.reject("An update download is already in progress.");
            return;
        }

        downloadInFlight = true;
        executor.execute(() -> {
            File partFile = null;
            try {
                File updatesDir = new File(getContext().getCacheDir(), "updates");
                if (!updatesDir.exists() && !updatesDir.mkdirs()) {
                    throw new IOException("Could not prepare update cache directory.");
                }
                cleanOldApks(updatesDir);

                partFile = new File(updatesDir, "cadux-update.apk.part");
                File finalFile = new File(updatesDir, "cadux-update.apk");

                HttpURLConnection conn = openWithRedirects(downloadUrl, null);
                try {
                    int status = conn.getResponseCode();
                    if (status < 200 || status >= 300) {
                        throw new IOException("Update download failed with HTTP " + status);
                    }
                    long totalBytes = conn.getContentLengthLong();
                    long downloaded = 0;
                    int lastPercent = -1;
                    long lastEmitMs = 0;

                    try (InputStream in = new BufferedInputStream(conn.getInputStream());
                         FileOutputStream out = new FileOutputStream(partFile)) {
                        byte[] buf = new byte[16384];
                        int read;
                        while ((read = in.read(buf)) != -1) {
                            out.write(buf, 0, read);
                            downloaded += read;
                            int percent = totalBytes > 0 ? (int) Math.min(100, (downloaded * 100L) / totalBytes) : -1;
                            long now = System.currentTimeMillis();
                            if (percent != lastPercent && (now - lastEmitMs >= 120 || percent == 100)) {
                                lastPercent = percent;
                                lastEmitMs = now;
                                emitProgress(percent, downloaded, totalBytes);
                            }
                        }
                        out.flush();
                    }
                } finally {
                    conn.disconnect();
                }

                if (finalFile.exists() && !finalFile.delete()) {
                    throw new IOException("Could not replace previous update file.");
                }
                if (!partFile.renameTo(finalFile)) {
                    throw new IOException("Could not finalize downloaded APK.");
                }
                emitProgress(100, finalFile.length(), finalFile.length());

                boolean launchedInstaller = launchInstallerOnMain(finalFile);
                JSObject result = new JSObject();
                result.put("status", launchedInstaller ? "installer_opened" : "permission_requested");
                call.resolve(result);
            } catch (Exception error) {
                if (partFile != null && partFile.exists()) {
                    partFile.delete();
                }
                call.reject(error.getMessage() != null ? error.getMessage() : "Could not download update.", error);
            } finally {
                downloadInFlight = false;
            }
        });
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (awaitingInstallPermission && pendingInstallFile != null && pendingInstallFile.exists()) {
            awaitingInstallPermission = false;
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || getContext().getPackageManager().canRequestPackageInstalls()) {
                File apk = pendingInstallFile;
                pendingInstallFile = null;
                startApkInstallIntent(apk);
            } else {
                pendingInstallFile = null;
            }
        }
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    private boolean launchInstallerOnMain(File apkFile) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getContext().getPackageManager().canRequestPackageInstalls()) {
            pendingInstallFile = apkFile;
            awaitingInstallPermission = true;
            getBridge().executeOnMainThread(() -> {
                Intent permIntent = new Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + getContext().getPackageName())
                );
                permIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                getActivity().startActivity(permIntent);
            });
            return false;
        }
        getBridge().executeOnMainThread(() -> startApkInstallIntent(apkFile));
        return true;
    }

    private void startApkInstallIntent(File apkFile) {
        Uri apkUri = FileProvider.getUriForFile(
            getContext(),
            getContext().getPackageName() + ".fileprovider",
            apkFile
        );
        Intent installIntent = new Intent(Intent.ACTION_VIEW);
        installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
        installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(installIntent);
    }

    private void emitProgress(int progress, long downloaded, long total) {
        JSObject payload = new JSObject();
        payload.put("progress", progress);
        payload.put("bytesDownloaded", downloaded);
        payload.put("totalBytes", total);
        notifyListeners("updateProgress", payload);
    }

    private String currentVersionName() {
        try {
            PackageInfo info = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            return info.versionName != null ? info.versionName : "V0.0";
        } catch (Exception error) {
            return "V0.0";
        }
    }

    private long currentVersionCode() {
        try {
            PackageInfo info = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            return Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? info.getLongVersionCode() : info.versionCode;
        } catch (Exception error) {
            return 0;
        }
    }

    static String fetchText(String urlString) throws IOException {
        HttpURLConnection conn = openWithRedirects(urlString, "application/vnd.github+json");
        try {
            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) {
                throw new IOException("GitHub API returned HTTP " + status);
            }
            try (InputStream in = new BufferedInputStream(conn.getInputStream());
                 ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buf = new byte[8192];
                int read;
                while ((read = in.read(buf)) != -1) {
                    out.write(buf, 0, read);
                }
                return out.toString(StandardCharsets.UTF_8.name());
            }
        } finally {
            conn.disconnect();
        }
    }

    private static HttpURLConnection openWithRedirects(String initialUrl, String acceptHeader) throws IOException {
        String currentUrl = initialUrl;
        for (int i = 0; i <= MAX_REDIRECTS; i++) {
            if (!isAllowedDownloadUrl(currentUrl)) {
                throw new IOException("Blocked untrusted redirect host.");
            }
            HttpURLConnection conn = (HttpURLConnection) new URL(currentUrl).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(30000);
            conn.setRequestProperty("User-Agent", "Cadux-Android-Updater");
            if (acceptHeader != null && !acceptHeader.isEmpty()) {
                conn.setRequestProperty("Accept", acceptHeader);
            }
            int status = conn.getResponseCode();
            if (status == HttpURLConnection.HTTP_MOVED_TEMP
                || status == HttpURLConnection.HTTP_MOVED_PERM
                || status == HttpURLConnection.HTTP_SEE_OTHER
                || status == 307
                || status == 308) {
                String location = conn.getHeaderField("Location");
                conn.disconnect();
                if (location == null || location.isEmpty()) {
                    throw new IOException("Missing redirect location.");
                }
                currentUrl = new URL(new URL(currentUrl), location).toString();
                continue;
            }
            return conn;
        }
        throw new IOException("Too many redirects while downloading update.");
    }

    static boolean isAllowedDownloadUrl(String urlString) {
        if (urlString == null || urlString.isEmpty()) return false;
        try {
            URI uri = URI.create(urlString);
            if (!"https".equalsIgnoreCase(uri.getScheme())) return false;
            String host = uri.getHost();
            if (host == null) return false;
            String lower = host.toLowerCase(Locale.US);
            return "github.com".equals(lower)
                || "api.github.com".equals(lower)
                || lower.endsWith(".github.com")
                || lower.endsWith(".githubusercontent.com");
        } catch (Exception error) {
            return false;
        }
    }

    static int compareVersions(String candidate, String current) {
        int[] a = parseVersionParts(candidate);
        int[] b = parseVersionParts(current);
        int len = Math.max(a.length, b.length);
        for (int i = 0; i < len; i++) {
            int av = i < a.length ? a[i] : 0;
            int bv = i < b.length ? b[i] : 0;
            if (av != bv) return Integer.compare(av, bv);
        }
        return 0;
    }

    private static int[] parseVersionParts(String version) {
        if (version == null) return new int[]{0};
        String clean = version.trim().replaceFirst("^[vV]", "");
        int dash = clean.indexOf('-');
        if (dash >= 0) clean = clean.substring(0, dash);
        String[] raw = clean.split("\\.");
        int[] parts = new int[raw.length];
        for (int i = 0; i < raw.length; i++) {
            try {
                parts[i] = Integer.parseInt(raw[i].replaceAll("[^0-9]", ""));
            } catch (NumberFormatException ignored) {
                parts[i] = 0;
            }
        }
        return parts;
    }

    private static void cleanOldApks(File dir) {
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File file : files) {
            if (file.isFile()) file.delete();
        }
    }
}
