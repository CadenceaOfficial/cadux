package com.cadenceaofficial.cadux;

import android.content.Context;
import android.content.res.AssetManager;
import android.net.Uri;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONObject;

final class LoopbackAuthServer {

    interface CallbackListener {
        void onAuthResult(String idToken, String accessToken);
    }

    private static final int MAX_BODY_BYTES = 65536;

    private final AssetManager assets;
    private final String state;
    private final String configJson;
    private final CallbackListener listener;
    private final ServerSocket serverSocket;
    private final ExecutorService executor;

    private volatile boolean running = true;
    private volatile boolean hasResult = false;
    private volatile String idToken = "";
    private volatile String accessToken = "";

    LoopbackAuthServer(Context context, String configJson, CallbackListener listener) throws IOException {
        this.assets = context.getApplicationContext().getAssets();
        this.state = generateStateToken();
        this.configJson = configJson;
        this.listener = listener;
        this.serverSocket = new ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"));
        this.executor = Executors.newCachedThreadPool();
        startAcceptLoop();
    }

    int getPort() {
        return serverSocket.getLocalPort();
    }

    String getState() {
        return state;
    }

    boolean matchesState(String candidate) {
        if (candidate == null) return false;
        return MessageDigest.isEqual(
            state.getBytes(StandardCharsets.UTF_8),
            candidate.getBytes(StandardCharsets.UTF_8)
        );
    }

    boolean hasResult() {
        return hasResult;
    }

    String getIdToken() {
        return idToken;
    }

    String getAccessToken() {
        return accessToken;
    }

    void stop() {
        running = false;
        try {
            serverSocket.close();
        } catch (IOException ignored) {
        }
        executor.shutdownNow();
    }

    private void startAcceptLoop() {
        executor.execute(() -> {
            while (running && !serverSocket.isClosed()) {
                try {
                    Socket client = serverSocket.accept();
                    executor.execute(() -> handleClient(client));
                } catch (IOException ignored) {
                    if (!running) break;
                }
            }
        });
    }

    private void handleClient(Socket socket) {
        try (Socket client = socket) {
            client.setSoTimeout(10000);
            BufferedInputStream in = new BufferedInputStream(client.getInputStream());
            OutputStream out = client.getOutputStream();

            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) return;

            String[] parts = requestLine.split(" ");
            if (parts.length < 2) {
                writeResponse(out, 400, "Bad Request", "text/plain; charset=utf-8", "Bad Request".getBytes(StandardCharsets.UTF_8));
                return;
            }

            String method = parts[0].toUpperCase(Locale.US);
            String target = parts[1];
            int contentLength = 0;

            String headerLine;
            while ((headerLine = readLine(in)) != null && !headerLine.isEmpty()) {
                int colon = headerLine.indexOf(':');
                if (colon > 0) {
                    String name = headerLine.substring(0, colon).trim().toLowerCase(Locale.US);
                    String value = headerLine.substring(colon + 1).trim();
                    if ("content-length".equals(name)) {
                        try {
                            contentLength = Math.max(0, Integer.parseInt(value));
                        } catch (NumberFormatException ignored) {
                        }
                    }
                }
            }

            Uri uri = Uri.parse("http://localhost" + target);
            String path = uri.getPath();
            if (path == null) path = "/";

            if ("POST".equals(method) && "/__cadux_auth_callback".equals(path)) {
                handleAuthCallback(in, out, contentLength);
                return;
            }

            if (!"GET".equals(method) && !"HEAD".equals(method)) {
                writeResponse(out, 405, "Method Not Allowed", "text/plain; charset=utf-8", new byte[0]);
                return;
            }

            if ("/__cadux_auth_config".equals(path)) {
                if (!matchesState(uri.getQueryParameter("state"))) {
                    writeResponse(out, 403, "Forbidden", "application/json; charset=utf-8", "{\"error\":\"invalid_state\"}".getBytes(StandardCharsets.UTF_8));
                    return;
                }
                writeResponse(out, 200, "OK", "application/json; charset=utf-8", configJson.getBytes(StandardCharsets.UTF_8));
                return;
            }

            String assetRelativePath = sanitizeAssetPath(path);
            if (assetRelativePath == null) {
                writeResponse(out, 403, "Forbidden", "text/plain; charset=utf-8", new byte[0]);
                return;
            }

            byte[] content = readPublicAsset(assetRelativePath);
            if (content == null) {
                writeResponse(out, 404, "Not Found", "text/plain; charset=utf-8", "Not Found".getBytes(StandardCharsets.UTF_8));
                return;
            }

            writeResponse(out, 200, "OK", mimeTypeFor(assetRelativePath), "HEAD".equals(method) ? new byte[0] : content);
        } catch (Exception ignored) {
        }
    }

    private void handleAuthCallback(InputStream in, OutputStream out, int contentLength) throws IOException {
        if (contentLength <= 0 || contentLength > MAX_BODY_BYTES) {
            writeResponse(out, 400, "Bad Request", "application/json; charset=utf-8", "{\"error\":\"invalid_body\"}".getBytes(StandardCharsets.UTF_8));
            return;
        }
        byte[] buffer = new byte[contentLength];
        int readTotal = 0;
        while (readTotal < contentLength) {
            int count = in.read(buffer, readTotal, contentLength - readTotal);
            if (count == -1) break;
            readTotal += count;
        }
        try {
            JSONObject payload = new JSONObject(new String(buffer, 0, readTotal, StandardCharsets.UTF_8));
            if (!matchesState(payload.optString("state", ""))) {
                writeResponse(out, 403, "Forbidden", "application/json; charset=utf-8", "{\"error\":\"invalid_state\"}".getBytes(StandardCharsets.UTF_8));
                return;
            }
            String nextIdToken = payload.optString("idToken", "");
            String nextAccessToken = payload.optString("accessToken", "");
            if (nextIdToken.isEmpty() && nextAccessToken.isEmpty()) {
                writeResponse(out, 400, "Bad Request", "application/json; charset=utf-8", "{\"error\":\"missing_token\"}".getBytes(StandardCharsets.UTF_8));
                return;
            }
            this.idToken = nextIdToken;
            this.accessToken = nextAccessToken;
            this.hasResult = true;
            writeResponse(out, 200, "OK", "application/json; charset=utf-8", "{\"ok\":true}".getBytes(StandardCharsets.UTF_8));
            if (listener != null) {
                listener.onAuthResult(nextIdToken, nextAccessToken);
            }
        } catch (Exception error) {
            writeResponse(out, 400, "Bad Request", "application/json; charset=utf-8", "{\"error\":\"invalid_json\"}".getBytes(StandardCharsets.UTF_8));
        }
    }

    private byte[] readPublicAsset(String relativePath) {
        try (InputStream stream = assets.open("public/" + relativePath);
             ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[8192];
            int len;
            while ((len = stream.read(buf)) != -1) {
                out.write(buf, 0, len);
            }
            return out.toByteArray();
        } catch (IOException e) {
            return null;
        }
    }

    private static String sanitizeAssetPath(String rawPath) {
        String clean = rawPath.startsWith("/") ? rawPath.substring(1) : rawPath;
        if (clean.isEmpty()) clean = "auth-bridge.html";
        if (clean.contains("..") || clean.contains("\\") || clean.contains("\0")) return null;
        return clean;
    }

    private static String mimeTypeFor(String path) {
        String lower = path.toLowerCase(Locale.US);
        if (lower.endsWith(".html")) return "text/html; charset=utf-8";
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript; charset=utf-8";
        if (lower.endsWith(".css")) return "text/css; charset=utf-8";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".woff2")) return "font/woff2";
        if (lower.endsWith(".json") || lower.endsWith(".webmanifest")) return "application/json; charset=utf-8";
        return "application/octet-stream";
    }

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        int b;
        while ((b = in.read()) != -1) {
            if (b == '\n') break;
            if (b != '\r') line.write(b);
            if (line.size() > 8192) throw new IOException("Header line too long");
        }
        if (b == -1 && line.size() == 0) return null;
        return line.toString(StandardCharsets.UTF_8.name());
    }

    private static void writeResponse(OutputStream out, int code, String status, String contentType, byte[] body) throws IOException {
        String headers = "HTTP/1.1 " + code + " " + status + "\r\n"
            + "Content-Type: " + contentType + "\r\n"
            + "Content-Length: " + body.length + "\r\n"
            + "Cache-Control: no-store\r\n"
            + "Connection: close\r\n\r\n";
        out.write(headers.getBytes(StandardCharsets.UTF_8));
        out.write(body);
        out.flush();
    }

    private static String generateStateToken() {
        byte[] bytes = new byte[24];
        new SecureRandom().nextBytes(bytes);
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte value : bytes) {
            sb.append(String.format(Locale.US, "%02x", value));
        }
        return sb.toString();
    }
}
