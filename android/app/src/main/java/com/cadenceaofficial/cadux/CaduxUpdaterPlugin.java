package com.cadenceaofficial.cadux;

import android.content.Intent;
import android.content.pm.PackageInfo;
import android.net.Uri;
import android.os.Build;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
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

    @PluginMethod
    public void openReleasePage(PluginCall call) {
        String requestedUrl = call.getString("url", "").trim();
        String targetUrl = resolveReleaseBrowserUrl(requestedUrl);
        if (targetUrl.isEmpty()) {
            call.reject("Invalid GitHub release URL.");
            return;
        }
        try {
            Intent browserIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(targetUrl));
            browserIntent.addCategory(Intent.CATEGORY_BROWSABLE);
            browserIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(browserIntent);
            JSObject result = new JSObject();
            result.put("opened", true);
            result.put("url", targetUrl);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("Could not open your browser to GitHub Releases.", error);
        }
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    private JSObject fetchLatestReleaseInfo() throws Exception {
        String jsonText = fetchText(LATEST_RELEASE_API);
        JSONObject release = new JSONObject(jsonText);
        String tagName = release.optString("tag_name", "").trim();
        String releaseName = release.optString("name", tagName).trim();
        String notes = release.optString("body", "").trim();
        String rawHtmlUrl = release.optString("html_url", "").trim();
        String htmlUrl = isAllowedReleasePageUrl(rawHtmlUrl) ? rawHtmlUrl : LATEST_RELEASE_WEB;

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
                if (name.toLowerCase(Locale.US).endsWith(".apk") && isAllowedReleasePageUrl(browserUrl)) {
                    assetName = name;
                    downloadUrl = browserUrl;
                    assetSize = asset.optLong("size", 0);
                    break;
                }
            }
        }

        String currentVersion = currentVersionName();
        boolean updateAvailable = !tagName.isEmpty()
            && (!htmlUrl.isEmpty() || !downloadUrl.isEmpty())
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
            String htmlUrl = isAllowedReleasePageUrl(location) ? location : LATEST_RELEASE_WEB;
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
            result.put("htmlUrl", htmlUrl);
            result.put("downloadUrl", downloadUrl);
            result.put("assetName", assetName);
            result.put("assetSize", 0);
            return result;
        } finally {
            conn.disconnect();
        }
    }

    private String currentVersionName() {
        try {
            PackageInfo info = getContext().getPackageManager().getPackageInfo(getContext().getPackageName(), 0);
            return info.versionName != null ? info.versionName : "1.0";
        } catch (Exception error) {
            return "1.0";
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
            if (!isAllowedMetadataUrl(currentUrl)) {
                throw new IOException("Blocked untrusted redirect host.");
            }
            HttpURLConnection conn = (HttpURLConnection) new URL(currentUrl).openConnection();
            conn.setInstanceFollowRedirects(false);
            conn.setConnectTimeout(15000);
            conn.setReadTimeout(15000);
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
        throw new IOException("Too many redirects while checking updates.");
    }

    static String resolveReleaseBrowserUrl(String candidateUrl) {
        if (candidateUrl == null || candidateUrl.trim().isEmpty()) {
            return LATEST_RELEASE_WEB;
        }
        String trimmed = candidateUrl.trim();
        return isAllowedReleasePageUrl(trimmed) ? trimmed : "";
    }

    static boolean isAllowedReleasePageUrl(String urlString) {
        if (urlString == null || urlString.isEmpty()) return false;
        try {
            URI uri = URI.create(urlString);
            if (!"https".equalsIgnoreCase(uri.getScheme())) return false;
            String host = uri.getHost();
            if (host == null || !"github.com".equals(host.toLowerCase(Locale.US))) return false;
            String path = uri.getPath();
            return path != null && (
                "/CadenceaOfficial/cadux/releases".equals(path)
                || path.startsWith("/CadenceaOfficial/cadux/releases/")
            );
        } catch (Exception error) {
            return false;
        }
    }

    static boolean isAllowedMetadataUrl(String urlString) {
        if (urlString == null || urlString.isEmpty()) return false;
        try {
            URI uri = URI.create(urlString);
            if (!"https".equalsIgnoreCase(uri.getScheme())) return false;
            String host = uri.getHost();
            if (host == null) return false;
            String lower = host.toLowerCase(Locale.US);
            return "api.github.com".equals(lower) || "github.com".equals(lower);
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
}
