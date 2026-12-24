package com.cadenceaofficial.cadux;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.Person;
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
import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

@CapacitorPlugin(
    name = "CaduxCalls",
    permissions = {
        @Permission(strings = { Manifest.permission.RECORD_AUDIO }, alias = "microphone"),
        @Permission(strings = { Manifest.permission.CAMERA }, alias = "camera"),
        @Permission(strings = { Manifest.permission.RECORD_AUDIO, Manifest.permission.CAMERA }, alias = "callMedia"),
        @Permission(strings = { Manifest.permission.BLUETOOTH_CONNECT }, alias = "bluetooth")
    }
)
public class CaduxCallsPlugin extends Plugin {

    private static final String TAG = "CaduxCallsPlugin";
    static final String LEGACY_CALL_CHANNEL_ID = "cadux_calls";
    static final String CALL_CHANNEL_ID = "cadux_calls_v2";
    static final String EXTRA_FROM_INCOMING_UI = "caduxFromIncomingUi";
    static final String EXTRA_CALL_EXPIRES_AT_MS = "caduxCallExpiresAtMs";

    private static final Object INCOMING_NOTIF_LOCK = new Object();
    private static String activeIncomingNotifCallId = "";
    private static WeakReference<CaduxCallsPlugin> activePlugin = new WeakReference<>(null);
    private static volatile boolean activityForeground = false;
    private boolean pendingVideoRequest = false;
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private AudioDeviceCallback callAudioDeviceCallback = null;
    private Object communicationDeviceListener = null;
    private AudioFocusRequest activeCallFocusRequest = null;
    private AudioManager.OnAudioFocusChangeListener activeCallFocusListener = null;
    private boolean callAudioActive = false;
    private boolean userExplicitRoute = false;
    private String currentCallType = "audio";
    private String currentSelectedRoute = "earpiece";
    private boolean scoStartedByPlugin = false;

    static final class AudioRouteDescriptor {
        final String kind;
        final String label;

        AudioRouteDescriptor(String kind, String label) {
            this.kind = kind;
            this.label = label;
        }
    }

    @Override
    public void load() {
        super.load();
        activePlugin = new WeakReference<>(this);
        Activity activity = getActivity();
        if (activity instanceof MainActivity main) {
            activityForeground = main.isActivityForegroundCompat();
        }
        ensureCallChannel(getContext());
    }

    @Override
    protected void handleOnDestroy() {
        Context context = getContext();
        if (context != null) {
            AudioManager audioManager = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
            if (audioManager != null) {
                teardownCallAudio(audioManager);
            }
        }
        if (activePlugin.get() == this) {
            activePlugin = new WeakReference<>(null);
        }
        super.handleOnDestroy();
    }

    static boolean isPluginLoaded() {
        return activePlugin.get() != null;
    }

    static void setActivityForeground(boolean foreground) {
        activityForeground = foreground;
    }

    static boolean isActivityForeground() {
        return activityForeground;
    }

    static void notifyIncomingActionIfLoaded(String callId, String action, String conversationId) {
        CaduxCallsPlugin instance = activePlugin.get();
        if (instance == null) {
            return;
        }
        JSObject data = new JSObject();
        data.put("callId", callId != null ? callId : "");
        data.put("action", action != null ? action : "");
        data.put("conversationId", conversationId != null ? conversationId : "");
        instance.notifyListeners("callAction", data, true);
    }

    static void notifyActiveCallActionIfLoaded(String callId, String action, String conversationId) {
        CaduxCallsPlugin instance = activePlugin.get();
        if (instance == null) {
            return;
        }
        JSObject data = new JSObject();
        data.put("callId", callId != null ? callId : "");
        data.put("action", action != null ? action : "");
        data.put("conversationId", conversationId != null ? conversationId : "");
        instance.notifyListeners("activeCallAction", data, true);
    }

    static void notifyPipModeChangedIfLoaded(boolean inPip) {
        CaduxCallsPlugin instance = activePlugin.get();
        if (instance == null) {
            return;
        }
        JSObject data = new JSObject();
        data.put("inPip", inPip);
        instance.notifyListeners("pipModeChanged", data, true);
    }

    static void notifyBackgroundCallLifecycleIfLoaded(boolean backgrounded, boolean inPip, boolean cameraAllowed) {
        CaduxCallsPlugin instance = activePlugin.get();
        if (instance == null) {
            return;
        }
        JSObject data = new JSObject();
        data.put("backgrounded", backgrounded);
        data.put("inPip", inPip);
        data.put("cameraAllowed", cameraAllowed);
        instance.notifyListeners("backgroundLifecycle", data, true);
    }

    @PluginMethod
    public void ensureMediaPermissions(PluginCall call) {
        boolean needsVideo = Boolean.TRUE.equals(call.getBoolean("video", false));
        Context context = getContext();
        if (context == null) {
            resolveMediaPermissions(call, false, false);
            return;
        }
        boolean hasAudio = hasPermission(context, Manifest.permission.RECORD_AUDIO);
        boolean hasCamera = !needsVideo || hasPermission(context, Manifest.permission.CAMERA);
        if (hasAudio && hasCamera) {
            resolveMediaPermissions(call, true, hasPermission(context, Manifest.permission.CAMERA));
            return;
        }

        Bridge bridge = getBridge();
        if (bridge == null) {
            resolveMediaPermissions(call, hasAudio, hasPermission(context, Manifest.permission.CAMERA));
            return;
        }
        pendingVideoRequest = needsVideo;
        bridge.executeOnMainThread(() -> {
            Activity activity = getActivity();
            if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
                resolveMediaPermissions(call, false, false);
                return;
            }
            String alias = needsVideo ? "callMedia" : "microphone";
            requestPermissionForAlias(alias, call, "mediaPermissionCallback");
        });
    }

    @PermissionCallback
    private void mediaPermissionCallback(PluginCall call) {
        if (call == null) return;
        Context context = getContext();
        boolean audioGranted = (context != null && hasPermission(context, Manifest.permission.RECORD_AUDIO))
            || getPermissionState("microphone") == PermissionState.GRANTED
            || getPermissionState("callMedia") == PermissionState.GRANTED;
        boolean cameraGranted = !pendingVideoRequest
            || (context != null && hasPermission(context, Manifest.permission.CAMERA))
            || getPermissionState("camera") == PermissionState.GRANTED
            || getPermissionState("callMedia") == PermissionState.GRANTED;
        resolveMediaPermissions(call, audioGranted, cameraGranted);
    }

    static String routeKindForDeviceType(int deviceType) {
        if (deviceType == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) {
            return "earpiece";
        }
        if (deviceType == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
            return "speaker";
        }
        if (
            deviceType == AudioDeviceInfo.TYPE_BLUETOOTH_SCO
            || deviceType == AudioDeviceInfo.TYPE_BLE_HEADSET
            || deviceType == AudioDeviceInfo.TYPE_BLE_SPEAKER
            || deviceType == AudioDeviceInfo.TYPE_HEARING_AID
        ) {
            return "bluetooth";
        }
        if (
            deviceType == AudioDeviceInfo.TYPE_WIRED_HEADSET
            || deviceType == AudioDeviceInfo.TYPE_WIRED_HEADPHONES
            || deviceType == AudioDeviceInfo.TYPE_USB_HEADSET
            || deviceType == AudioDeviceInfo.TYPE_USB_DEVICE
        ) {
            return "wired";
        }
        return "";
    }

    static String defaultLabelForRouteKind(String kind) {
        if ("bluetooth".equals(kind)) return "Bluetooth";
        if ("wired".equals(kind)) return "Headphones";
        if ("speaker".equals(kind)) return "Speaker";
        return "Earpiece";
    }

    static String pickPreferredAudioRoute(List<String> availableKinds, String requestedRoute, String callType) {
        if (availableKinds == null || availableKinds.isEmpty()) {
            return "video".equals(callType) ? "speaker" : "earpiece";
        }
        if (requestedRoute != null && !requestedRoute.isEmpty() && availableKinds.contains(requestedRoute)) {
            return requestedRoute;
        }
        if (availableKinds.contains("bluetooth")) return "bluetooth";
        if (availableKinds.contains("wired")) return "wired";
        if ("video".equals(callType)) {
            if (availableKinds.contains("speaker")) return "speaker";
            if (availableKinds.contains("earpiece")) return "earpiece";
        } else {
            if (availableKinds.contains("earpiece")) return "earpiece";
            if (availableKinds.contains("speaker")) return "speaker";
        }
        return availableKinds.get(0);
    }

    static String resolveFallbackOnDeviceChange(
        List<String> availableKinds,
        String previousRoute,
        boolean userChosen,
        String callType
    ) {
        if (availableKinds == null || availableKinds.isEmpty()) {
            return "video".equals(callType) ? "speaker" : "earpiece";
        }
        boolean previousStillAvailable = previousRoute != null && availableKinds.contains(previousRoute);
        // When a Bluetooth or wired headset connects and the user hasn't manually forced speaker,
        // promote the newly connected headset cleanly; if the active headset disconnects, fall back.
        if (!userChosen) {
            return pickPreferredAudioRoute(availableKinds, null, callType);
        }
        if (previousStillAvailable) {
            return previousRoute;
        }
        return pickPreferredAudioRoute(availableKinds, null, callType);
    }

    static boolean hasBluetoothPermissionCompat(Context context) {
        if (context == null) return false;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return true;
        return hasPermission(context, Manifest.permission.BLUETOOTH_CONNECT);
    }

    @PluginMethod
    public void requestBluetoothPermission(PluginCall call) {
        Context context = getContext();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            JSObject result = new JSObject();
            result.put("granted", true);
            call.resolve(result);
            return;
        }
        if (hasBluetoothPermissionCompat(context)) {
            JSObject result = new JSObject();
            result.put("granted", true);
            call.resolve(result);
            return;
        }
        Bridge bridge = getBridge();
        if (bridge == null) {
            JSObject result = new JSObject();
            result.put("granted", false);
            call.resolve(result);
            return;
        }
        bridge.executeOnMainThread(() -> {
            Activity activity = getActivity();
            if (activity == null || activity.isFinishing() || activity.isDestroyed()) {
                JSObject result = new JSObject();
                result.put("granted", false);
                call.resolve(result);
                return;
            }
            requestPermissionForAlias("bluetooth", call, "bluetoothPermissionCallback");
        });
    }

    @PermissionCallback
    private void bluetoothPermissionCallback(PluginCall call) {
        if (call == null) return;
        Context context = getContext();
        boolean granted = hasBluetoothPermissionCompat(context)
            || getPermissionState("bluetooth") == PermissionState.GRANTED;
        JSObject result = new JSObject();
        result.put("granted", granted);
        call.resolve(result);
    }

    @PluginMethod
    public void getAudioRouteState(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            call.resolve(buildAudioRoutePayload(false, "earpiece", new ArrayList<>(), true));
            return;
        }
        AudioManager audioManager = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (audioManager == null) {
            call.resolve(buildAudioRoutePayload(callAudioActive, currentSelectedRoute, new ArrayList<>(), hasBluetoothPermissionCompat(context)));
            return;
        }
        List<AudioRouteDescriptor> available = enumerateAvailableRoutes(context, audioManager);
        String actual = readActualSelectedRoute(context, audioManager, available);
        call.resolve(buildAudioRoutePayload(callAudioActive, actual, available, hasBluetoothPermissionCompat(context)));
    }

    @PluginMethod
    public void setAudioRoute(PluginCall call) {
        boolean active = Boolean.TRUE.equals(call.getBoolean("active", true));
        Boolean speakerOpt = call.getBoolean("speaker", null);
        String requestedRouteRaw = call.getString("route", "");
        String callTypeRaw = call.getString("callType", currentCallType);
        currentCallType = "video".equals(callTypeRaw) ? "video" : "audio";

        Context context = getContext();
        if (context == null) {
            call.resolve(buildAudioRoutePayload(false, "earpiece", new ArrayList<>(), true));
            return;
        }
        AudioManager audioManager = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (audioManager == null) {
            call.resolve(buildAudioRoutePayload(false, "earpiece", new ArrayList<>(), hasBluetoothPermissionCompat(context)));
            return;
        }

        if (!active) {
            teardownCallAudio(audioManager);
            call.resolve(buildAudioRoutePayload(false, "earpiece", enumerateAvailableRoutes(context, audioManager), hasBluetoothPermissionCompat(context)));
            return;
        }

        boolean startingCall = !callAudioActive;
        callAudioActive = true;
        audioManager.setMode(AudioManager.MODE_IN_COMMUNICATION);
        if (startingCall) {
            requestCallAudioFocus(audioManager);
            registerAudioDeviceCallback(audioManager);
            setActivityCallVolumeStream(true);
        }

        List<AudioRouteDescriptor> available = enumerateAvailableRoutes(context, audioManager);
        List<String> availableKinds = extractKinds(available);
        String requestedRoute = requestedRouteRaw != null ? requestedRouteRaw.trim() : "";
        if (requestedRoute.isEmpty() && speakerOpt != null) {
            requestedRoute = speakerOpt ? "speaker" : "";
        }
        if ("auto".equals(requestedRoute)) {
            requestedRoute = "";
            userExplicitRoute = false;
        } else if (!requestedRoute.isEmpty()) {
            userExplicitRoute = true;
        }

        String effectiveCallType = (requestedRoute.isEmpty() && Boolean.FALSE.equals(speakerOpt))
            ? "audio"
            : currentCallType;
        String targetRoute = pickPreferredAudioRoute(availableKinds, requestedRoute, effectiveCallType);
        boolean switchedDirectly = applyAudioRouteOnDevice(context, audioManager, targetRoute);
        available = enumerateAvailableRoutes(context, audioManager);
        if (switchedDirectly && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            currentSelectedRoute = targetRoute;
        } else {
            currentSelectedRoute = readActualSelectedRoute(context, audioManager, available);
        }
        call.resolve(buildAudioRoutePayload(true, currentSelectedRoute, available, hasBluetoothPermissionCompat(context)));
    }

    private void teardownCallAudio(AudioManager audioManager) {
        callAudioActive = false;
        userExplicitRoute = false;
        unregisterAudioDeviceCallback(audioManager);
        abandonCallAudioFocus(audioManager);
        setActivityCallVolumeStream(false);
        try {
            if (scoStartedByPlugin) {
                audioManager.stopBluetoothSco();
                scoStartedByPlugin = false;
            }
            audioManager.setBluetoothScoOn(false);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                audioManager.clearCommunicationDevice();
            }
            audioManager.setSpeakerphoneOn(false);
            audioManager.setMode(AudioManager.MODE_NORMAL);
        } catch (Exception ignored) {
        }
        currentSelectedRoute = "earpiece";
    }

    private void setActivityCallVolumeStream(boolean inCall) {
        Activity activity = getActivity();
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) return;
        mainHandler.post(() -> {
            if (!activity.isFinishing() && !activity.isDestroyed()) {
                activity.setVolumeControlStream(inCall ? AudioManager.STREAM_VOICE_CALL : AudioManager.USE_DEFAULT_STREAM_TYPE);
            }
        });
    }

    private void requestCallAudioFocus(AudioManager audioManager) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                if (activeCallFocusRequest != null) return;
                AudioAttributes attrs = new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                    .build();
                activeCallFocusListener = focusChange -> {
                    // Maintain communication stream focus across brief transient interruptions.
                };
                activeCallFocusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                    .setAudioAttributes(attrs)
                    .setWillPauseWhenDucked(false)
                    .setAcceptsDelayedFocusGain(true)
                    .setOnAudioFocusChangeListener(activeCallFocusListener, mainHandler)
                    .build();
                audioManager.requestAudioFocus(activeCallFocusRequest);
            } else {
                if (activeCallFocusListener != null) return;
                activeCallFocusListener = focusChange -> { };
                audioManager.requestAudioFocus(activeCallFocusListener, AudioManager.STREAM_VOICE_CALL, AudioManager.AUDIOFOCUS_GAIN);
            }
        } catch (Exception ignored) {
        }
    }

    private void abandonCallAudioFocus(AudioManager audioManager) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && activeCallFocusRequest != null) {
                audioManager.abandonAudioFocusRequest(activeCallFocusRequest);
            } else if (activeCallFocusListener != null) {
                audioManager.abandonAudioFocus(activeCallFocusListener);
            }
        } catch (Exception ignored) {
        }
        activeCallFocusRequest = null;
        activeCallFocusListener = null;
    }

    private void registerAudioDeviceCallback(AudioManager audioManager) {
        if (callAudioDeviceCallback == null) {
            callAudioDeviceCallback = new AudioDeviceCallback() {
                @Override
                public void onAudioDevicesAdded(AudioDeviceInfo[] addedDevices) {
                    handleAudioHardwareChange(addedDevices, true);
                }

                @Override
                public void onAudioDevicesRemoved(AudioDeviceInfo[] removedDevices) {
                    handleAudioHardwareChange(removedDevices, false);
                }
            };
            audioManager.registerAudioDeviceCallback(callAudioDeviceCallback, mainHandler);
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && communicationDeviceListener == null) {
            communicationDeviceListener = Api31AudioHelper.registerCommListener(audioManager, mainHandler, device -> {
                Context context = getContext();
                if (!callAudioActive || context == null) return;
                List<AudioRouteDescriptor> available = enumerateAvailableRoutes(context, audioManager);
                String actual = readActualSelectedRoute(context, audioManager, available);
                if (!actual.equals(currentSelectedRoute)) {
                    currentSelectedRoute = actual;
                    notifyListeners(
                        "audioRouteChanged",
                        buildAudioRoutePayload(true, currentSelectedRoute, available, hasBluetoothPermissionCompat(context))
                    );
                }
            });
        }
    }

    private void unregisterAudioDeviceCallback(AudioManager audioManager) {
        if (callAudioDeviceCallback != null) {
            try {
                audioManager.unregisterAudioDeviceCallback(callAudioDeviceCallback);
            } catch (Exception ignored) {
            }
            callAudioDeviceCallback = null;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && communicationDeviceListener != null) {
            Api31AudioHelper.unregisterCommListener(audioManager, communicationDeviceListener);
            communicationDeviceListener = null;
        }
    }

    @androidx.annotation.RequiresApi(Build.VERSION_CODES.S)
    private static final class Api31AudioHelper {
        interface OnDeviceChanged {
            void onChanged(AudioDeviceInfo device);
        }

        static Object registerCommListener(AudioManager audioManager, Handler handler, OnDeviceChanged callback) {
            AudioManager.OnCommunicationDeviceChangedListener listener = callback::onChanged;
            audioManager.addOnCommunicationDeviceChangedListener(handler::post, listener);
            return listener;
        }

        static void unregisterCommListener(AudioManager audioManager, Object listenerObj) {
            try {
                if (listenerObj instanceof AudioManager.OnCommunicationDeviceChangedListener listener) {
                    audioManager.removeOnCommunicationDeviceChangedListener(listener);
                }
            } catch (Exception ignored) {
            }
        }
    }

    private void handleAudioHardwareChange(AudioDeviceInfo[] changedDevices, boolean added) {
        Context context = getContext();
        if (!callAudioActive || context == null) return;
        AudioManager audioManager = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
        if (audioManager == null) return;

        boolean relevantChange = false;
        if (changedDevices != null) {
            for (AudioDeviceInfo dev : changedDevices) {
                String kind = routeKindForDeviceType(dev.getType());
                if ("bluetooth".equals(kind) || "wired".equals(kind)) {
                    relevantChange = true;
                    break;
                }
            }
        }
        if (!relevantChange) return;

        List<AudioRouteDescriptor> available = enumerateAvailableRoutes(context, audioManager);
        List<String> kinds = extractKinds(available);
        String nextRoute;
        if (added) {
            boolean newBluetooth = false;
            boolean newWired = false;
            if (changedDevices != null) {
                for (AudioDeviceInfo dev : changedDevices) {
                    String kind = routeKindForDeviceType(dev.getType());
                    if ("bluetooth".equals(kind)) newBluetooth = true;
                    if ("wired".equals(kind)) newWired = true;
                }
            }
            if (newBluetooth && kinds.contains("bluetooth")) {
                userExplicitRoute = false;
                nextRoute = "bluetooth";
            } else if (newWired && kinds.contains("wired") && !"bluetooth".equals(currentSelectedRoute)) {
                userExplicitRoute = false;
                nextRoute = "wired";
            } else {
                nextRoute = resolveFallbackOnDeviceChange(kinds, currentSelectedRoute, userExplicitRoute, currentCallType);
            }
        } else {
            nextRoute = resolveFallbackOnDeviceChange(kinds, currentSelectedRoute, userExplicitRoute, currentCallType);
            if (!nextRoute.equals(currentSelectedRoute)) {
                userExplicitRoute = false;
            }
        }

        applyAudioRouteOnDevice(context, audioManager, nextRoute);
        available = enumerateAvailableRoutes(context, audioManager);
        currentSelectedRoute = readActualSelectedRoute(context, audioManager, available);
        notifyListeners(
            "audioRouteChanged",
            buildAudioRoutePayload(true, currentSelectedRoute, available, hasBluetoothPermissionCompat(context))
        );
    }

    private List<AudioRouteDescriptor> enumerateAvailableRoutes(Context context, AudioManager audioManager) {
        Map<String, AudioRouteDescriptor> byKind = new LinkedHashMap<>();
        boolean btAllowed = hasBluetoothPermissionCompat(context);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                for (AudioDeviceInfo dev : audioManager.getAvailableCommunicationDevices()) {
                    String kind = routeKindForDeviceType(dev.getType());
                    if (kind.isEmpty()) continue;
                    if ("bluetooth".equals(kind) && !btAllowed) continue;
                    String label = resolveDeviceLabel(dev, kind);
                    byKind.putIfAbsent(kind, new AudioRouteDescriptor(kind, label));
                }
            } catch (Exception ignored) {
            }
        } else {
            for (AudioDeviceInfo dev : audioManager.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                String kind = routeKindForDeviceType(dev.getType());
                if (kind.isEmpty()) continue;
                String label = resolveDeviceLabel(dev, kind);
                byKind.putIfAbsent(kind, new AudioRouteDescriptor(kind, label));
            }
            if (audioManager.isWiredHeadsetOn()) {
                byKind.putIfAbsent("wired", new AudioRouteDescriptor("wired", "Headphones"));
            }
        }
        // Check legacy/A2DP Bluetooth availability hint so Settings/UI knows BT permission may be needed.
        return new ArrayList<>(byKind.values());
    }

    private static String resolveDeviceLabel(AudioDeviceInfo device, String kind) {
        CharSequence productName = device != null ? device.getProductName() : null;
        if (("bluetooth".equals(kind) || "wired".equals(kind)) && productName != null) {
            String trimmed = productName.toString().trim();
            if (!trimmed.isEmpty() && !"null".equalsIgnoreCase(trimmed)) {
                return trimmed;
            }
        }
        return defaultLabelForRouteKind(kind);
    }

    private boolean applyAudioRouteOnDevice(Context context, AudioManager audioManager, String targetRoute) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                AudioDeviceInfo bestMatch = null;
                for (AudioDeviceInfo dev : audioManager.getAvailableCommunicationDevices()) {
                    String kind = routeKindForDeviceType(dev.getType());
                    if (!targetRoute.equals(kind)) continue;
                    if ("bluetooth".equals(kind) && !hasBluetoothPermissionCompat(context)) continue;
                    bestMatch = dev;
                    // Prefer dedicated communication Bluetooth profiles when multiple exist.
                    if (dev.getType() == AudioDeviceInfo.TYPE_BLE_HEADSET || dev.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) {
                        break;
                    }
                }
                if (bestMatch != null) {
                    boolean applied = audioManager.setCommunicationDevice(bestMatch);
                    if (applied) {
                        return true;
                    }
                }
                if ("speaker".equals(targetRoute)) {
                    audioManager.setSpeakerphoneOn(true);
                } else {
                    audioManager.clearCommunicationDevice();
                    audioManager.setSpeakerphoneOn(false);
                }
                return false;
            }

            if ("bluetooth".equals(targetRoute) && hasBluetoothPermissionCompat(context)) {
                audioManager.setSpeakerphoneOn(false);
                audioManager.startBluetoothSco();
                audioManager.setBluetoothScoOn(true);
                scoStartedByPlugin = true;
                return true;
            } else {
                if (scoStartedByPlugin) {
                    audioManager.stopBluetoothSco();
                    scoStartedByPlugin = false;
                }
                audioManager.setBluetoothScoOn(false);
                audioManager.setSpeakerphoneOn("speaker".equals(targetRoute));
                return true;
            }
        } catch (Exception ignored) {
            return false;
        }
    }

    private String readActualSelectedRoute(
        Context context,
        AudioManager audioManager,
        List<AudioRouteDescriptor> available
    ) {
        List<String> kinds = extractKinds(available);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                AudioDeviceInfo active = audioManager.getCommunicationDevice();
                if (active != null) {
                    String activeKind = routeKindForDeviceType(active.getType());
                    if (!activeKind.isEmpty() && ("bluetooth".equals(activeKind) ? hasBluetoothPermissionCompat(context) : true)) {
                        return activeKind;
                    }
                }
            } catch (Exception ignored) {
            }
        }
        if (audioManager.isBluetoothScoOn() && kinds.contains("bluetooth")) {
            return "bluetooth";
        }
        if (audioManager.isSpeakerphoneOn() && kinds.contains("speaker")) {
            return "speaker";
        }
        if (kinds.contains("wired") && (audioManager.isWiredHeadsetOn() || !audioManager.isSpeakerphoneOn())) {
            return "wired";
        }
        if (kinds.contains("earpiece")) {
            return "earpiece";
        }
        return kinds.isEmpty() ? "speaker" : kinds.get(0);
    }

    private static List<String> extractKinds(List<AudioRouteDescriptor> available) {
        List<String> kinds = new ArrayList<>(available.size());
        for (AudioRouteDescriptor desc : available) {
            kinds.add(desc.kind);
        }
        return kinds;
    }

    private static JSObject buildAudioRoutePayload(
        boolean active,
        String selectedRoute,
        List<AudioRouteDescriptor> available,
        boolean bluetoothPermissionGranted
    ) {
        JSArray routesJson = new JSArray();
        for (AudioRouteDescriptor desc : available) {
            JSObject obj = new JSObject();
            obj.put("id", desc.kind);
            obj.put("kind", desc.kind);
            obj.put("label", desc.label);
            routesJson.put(obj);
        }
        JSObject result = new JSObject();
        result.put("active", active);
        result.put("selectedRoute", selectedRoute);
        result.put("speaker", "speaker".equals(selectedRoute));
        result.put("availableRoutes", routesJson);
        result.put("bluetoothPermissionGranted", bluetoothPermissionGranted);
        return result;
    }

    @PluginMethod
    public void showIncomingCallNotification(PluginCall call) {
        String callId = call.getString("callId", "");
        String conversationId = call.getString("conversationId", "");
        String callerName = call.getString("callerName", "Cadux member");
        String callerAvatarEmoji = call.getString("callerAvatarEmoji", "🙂");
        String callerAvatarUrl = call.getString("callerAvatarUrl", "");
        String callType = "video".equals(call.getString("callType", "audio")) ? "video" : "audio";
        long expiresAtMs = resolveExpiresAtMs(call.getLong("expiresAtMs", 0L));
        Context context = getContext();
        if (context == null || callId.isEmpty()) {
            call.resolve();
            return;
        }
        postIncomingCallNotification(
            context,
            callId,
            conversationId,
            callerName,
            callerAvatarEmoji,
            callerAvatarUrl,
            callType,
            expiresAtMs
        );
        call.resolve();
    }

    @PluginMethod
    public void clearCallNotification(PluginCall call) {
        String callId = call.getString("callId", "");
        Context context = getContext();
        CaduxCallCoordinator.dismissIncomingCallUi(context, callId);
        call.resolve();
    }

    @PluginMethod
    public void consumePendingCallAction(PluginCall call) {
        Activity activity = getActivity();
        if (activity instanceof MainActivity main) {
            org.json.JSONObject payload = main.consumePendingCallActionPayload();
            if (payload != null) {
                JSObject data = new JSObject();
                data.put("callId", payload.optString("callId", ""));
                data.put("action", payload.optString("action", "accept"));
                data.put("conversationId", payload.optString("conversationId", ""));
                String callerName = payload.optString("callerName", "");
                if (!callerName.isEmpty()) data.put("callerName", callerName);
                String callerAvatarEmoji = payload.optString("callerAvatarEmoji", "");
                if (!callerAvatarEmoji.isEmpty()) data.put("callerAvatarEmoji", callerAvatarEmoji);
                String callerAvatarUrl = payload.optString("callerAvatarUrl", "");
                if (!callerAvatarUrl.isEmpty()) data.put("callerAvatarUrl", callerAvatarUrl);
                JSObject res = new JSObject();
                res.put("pending", data);
                call.resolve(res);
                return;
            }
        }
        JSObject res = new JSObject();
        res.put("pending", JSObject.NULL);
        call.resolve(res);
    }

    @PluginMethod
    public void finishCallOnlyScreen(PluginCall call) {
        Activity activity = getActivity();
        if (activity instanceof MainActivity main) {
            main.finishCallOnlyLockScreen();
        }
        call.resolve();
    }

    @PluginMethod
    public void getIncomingCallPermissionStatus(PluginCall call) {
        Context context = getContext();
        ensureCallChannel(context);
        boolean notificationsGranted = context != null
            && NotificationManagerCompat.from(context).areNotificationsEnabled()
            && (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU
                || hasPermission(context, Manifest.permission.POST_NOTIFICATIONS));
        boolean fullScreenAllowed = canUseFullScreenIntentCompat(context);
        boolean channelAlertable = isCallChannelAlertableCompat(context);
        String ringerModeName = "normal";
        boolean ringVolumeZero = false;
        if (context != null) {
            AudioManager am = (AudioManager) context.getSystemService(Context.AUDIO_SERVICE);
            if (am != null) {
                int mode = am.getRingerMode();
                if (mode == AudioManager.RINGER_MODE_SILENT) {
                    ringerModeName = "silent";
                } else if (mode == AudioManager.RINGER_MODE_VIBRATE) {
                    ringerModeName = "vibrate";
                }
                int maxVol = am.getStreamMaxVolume(AudioManager.STREAM_RING);
                int curVol = am.getStreamVolume(AudioManager.STREAM_RING);
                ringVolumeZero = maxVol > 0 && curVol == 0;
            }
        }
        Log.d(
            TAG,
            "getIncomingCallPermissionStatus notificationsGranted=" + notificationsGranted
                + " fullScreenAllowed=" + fullScreenAllowed
                + " channelAlertable=" + channelAlertable
                + " ringerMode=" + ringerModeName
                + " ringVolZero=" + ringVolumeZero
        );
        JSObject result = new JSObject();
        result.put("notificationsGranted", notificationsGranted);
        result.put("canUseFullScreenIntent", fullScreenAllowed);
        result.put("needsFullScreenPermission", Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && !fullScreenAllowed);
        result.put("callChannelAlertable", channelAlertable);
        result.put("ringerMode", ringerModeName);
        result.put("ringVolumeZero", ringVolumeZero);
        call.resolve(result);
    }

    @PluginMethod
    public void openFullScreenIntentSettings(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            call.resolve();
            return;
        }
        try {
            Intent intent;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                intent = new Intent(
                    Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
                    Uri.parse("package:" + context.getPackageName())
                );
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, context.getPackageName());
            } else {
                intent = new Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + context.getPackageName())
                );
            }
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
        } catch (Exception ignored) {
            try {
                Intent fallback = new Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + context.getPackageName())
                );
                fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(fallback);
            } catch (Exception ignoredFallback) {
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void getBackgroundOperationStatus(PluginCall call) {
        boolean unrestricted = false;
        Context context = getContext();
        boolean supported = Build.VERSION.SDK_INT >= Build.VERSION_CODES.M;
        if (supported && context != null) {
            PowerManager power = context.getSystemService(PowerManager.class);
            unrestricted = power != null && power.isIgnoringBatteryOptimizations(context.getPackageName());
        }
        JSObject result = new JSObject();
        result.put("unrestricted", unrestricted);
        result.put("supported", supported);
        call.resolve(result);
    }

    @PluginMethod
    public void openBackgroundOperationSettings(PluginCall call) {
        Context context = getContext();
        if (context != null) {
            try {
                Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + context.getPackageName()));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                context.startActivity(intent);
            } catch (Exception ignored) {
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void startOrUpdateActiveCallService(PluginCall call) {
        Context context = getContext();
        if (context == null) {
            JSObject res = new JSObject();
            res.put("running", false);
            res.put("reason", "no-context");
            call.resolve(res);
            return;
        }
        String callId = call.getString("callId", "");
        String conversationId = call.getString("conversationId", "");
        String peerName = call.getString("peerName", "Cadux member");
        String callType = "video".equals(call.getString("callType", "audio")) ? "video" : "audio";
        boolean connected = Boolean.TRUE.equals(call.getBoolean("connected", false));
        Long connectedAtRaw = call.getLong("connectedAtMs", 0L);
        long connectedAtMs = connectedAtRaw != null ? connectedAtRaw : 0L;
        boolean micMuted = Boolean.TRUE.equals(call.getBoolean("micMuted", false));
        boolean cameraEnabled = Boolean.TRUE.equals(call.getBoolean("cameraEnabled", false));
        String statusLabel = call.getString("statusLabel", "");

        Activity activity = getActivity();
        boolean fgNow = activity instanceof MainActivity main
            ? main.isActivityForegroundCompat()
            : activityForeground;

        CaduxActiveCallService.StartOutcome outcome = CaduxActiveCallService.startOrUpdate(
            context,
            callId,
            conversationId,
            peerName,
            callType,
            connected,
            connectedAtMs,
            micMuted,
            cameraEnabled,
            statusLabel,
            fgNow
        );
        JSObject res = new JSObject();
        res.put("running", outcome.running);
        res.put("detail", outcome.detail != null ? outcome.detail : "");
        call.resolve(res);
    }

    @PluginMethod
    public void stopActiveCallService(PluginCall call) {
        Context context = getContext();
        String callId = call.getString("callId", "");
        CaduxActiveCallService.stopServiceCleanly(context, callId);
        Activity activity = getActivity();
        if (activity instanceof MainActivity main) {
            main.setVideoPipEligibleState(false);
        }
        JSObject res = new JSObject();
        res.put("stopped", true);
        call.resolve(res);
    }

    @PluginMethod
    public void setVideoPipEligible(PluginCall call) {
        boolean eligible = Boolean.TRUE.equals(call.getBoolean("eligible", false));
        Activity activity = getActivity();
        boolean supported = false;
        if (activity instanceof MainActivity main) {
            supported = main.hasPipSupport();
            main.setVideoPipEligibleState(eligible);
        }
        JSObject res = new JSObject();
        res.put("supported", supported);
        res.put("eligible", eligible && supported);
        call.resolve(res);
    }

    @PluginMethod
    public void enterPictureInPicture(PluginCall call) {
        Activity activity = getActivity();
        boolean supported = false;
        boolean entered = false;
        if (activity instanceof MainActivity main) {
            supported = main.hasPipSupport();
            if (supported) {
                main.runOnUiThread(() -> main.enterVideoPipMode());
                entered = true;
            }
        }
        JSObject res = new JSObject();
        res.put("supported", supported);
        res.put("entered", entered);
        call.resolve(res);
    }

    static boolean hasPermission(Context context, String permission) {
        return context != null && ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean isCallChannelImportanceAlertable(int importance) {
        return importance >= NotificationManager.IMPORTANCE_HIGH;
    }

    static boolean isCallChannelAlertableCompat(Context context) {
        if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return true;
        }
        try {
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager == null) {
                return true;
            }
            NotificationChannel channel = manager.getNotificationChannel(CALL_CHANNEL_ID);
            if (channel == null) {
                return true;
            }
            return isCallChannelImportanceAlertable(channel.getImportance());
        } catch (Exception ignored) {
            return true;
        }
    }

    static boolean canUseFullScreenIntentCompat(Context context) {
        if (context == null) {
            return false;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            return manager != null && manager.canUseFullScreenIntent();
        }
        return true;
    }

    static void ensureCallChannel(Context context) {
        if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return;
        try {
            NotificationManager manager = context.getSystemService(NotificationManager.class);
            if (manager == null) return;
            if (manager.getNotificationChannel(LEGACY_CALL_CHANNEL_ID) != null) {
                manager.deleteNotificationChannel(LEGACY_CALL_CHANNEL_ID);
            }
            if (manager.getNotificationChannel(CALL_CHANNEL_ID) != null) return;
            NotificationChannel channel = new NotificationChannel(
                CALL_CHANNEL_ID,
                "Incoming Calls",
                NotificationManager.IMPORTANCE_HIGH
            );
            channel.setDescription("Incoming one-to-one Cadux voice and video calls");
            channel.enableVibration(false);
            channel.setSound(null, null);
            channel.setLockscreenVisibility(android.app.Notification.VISIBILITY_PUBLIC);
            manager.createNotificationChannel(channel);
        } catch (Exception ignored) {
        }
    }

    static boolean tryReserveIncomingNotification(String callId) {
        synchronized (INCOMING_NOTIF_LOCK) {
            if (callId == null || callId.isEmpty()) {
                return false;
            }
            if (callId.equals(activeIncomingNotifCallId)) {
                return false;
            }
            activeIncomingNotifCallId = callId;
            return true;
        }
    }

    static void clearPostedIncomingCall(String callId) {
        synchronized (INCOMING_NOTIF_LOCK) {
            if (callId == null || callId.isEmpty() || callId.equals(activeIncomingNotifCallId)) {
                activeIncomingNotifCallId = "";
            }
        }
    }

    static void postIncomingCallNotification(
        Context context,
        String callId,
        String conversationId,
        String callerName,
        String callerAvatarEmoji,
        String callerAvatarUrl,
        String callType,
        long expiresAtMs
    ) {
        if (context == null || callId == null || callId.isEmpty()) return;
        long now = System.currentTimeMillis();
        long resolvedExpiresAt = expiresAtMs > 0L ? expiresAtMs : now + CaduxCallCoordinator.DEFAULT_CALL_RING_TTL_MS;
        if (CaduxCallCoordinator.wasCallHandled(context, callId)
            || (CaduxCallCoordinator.hasOngoingCall() && !callId.equals(CaduxCallCoordinator.getOngoingCallId()))
            || CaduxCallCoordinator.isCallExpired(resolvedExpiresAt, now)) {
            Log.d(TAG, "Skipped incoming call notification callId=" + callId + " reason=handled_ongoing_or_expired");
            return;
        }

        if (!NotificationManagerCompat.from(context).areNotificationsEnabled()
            || (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && !hasPermission(context, Manifest.permission.POST_NOTIFICATIONS))) {
            Log.w(TAG, "Skipped incoming call notification callId=" + callId + " reason=notifications_disabled_or_permission_denied");
            return;
        }

        if (!tryReserveIncomingNotification(callId)) {
            Log.d(TAG, "Skipped incoming call notification callId=" + callId + " reason=already_reserved");
            return;
        }

        // Start system RingtoneManager default ringtone (single instance, DND/Silent aware).
        CaduxRingtonePlayer.startIncomingRing(context, callId);
        try {
            ensureCallChannel(context);
            int notifId = callNotificationIdFor(callId);
            int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;

            Intent fullScreenIntent = IncomingCallActivity.createLaunchIntent(
                context,
                callId,
                conversationId,
                callerName,
                callerAvatarEmoji,
                callerAvatarUrl,
                callType,
                resolvedExpiresAt
            );
            PendingIntent fullScreenPending = PendingIntent.getActivity(context, notifId, fullScreenIntent, flags);

            Intent acceptIntent = new Intent(context, CaduxCallActionReceiver.class);
            acceptIntent.setAction(CaduxCallActionReceiver.ACTION_ACCEPT_CALL);
            acceptIntent.putExtra(CaduxCallActionReceiver.EXTRA_CALL_ID, callId);
            acceptIntent.putExtra(CaduxCallActionReceiver.EXTRA_CONVERSATION_ID, conversationId != null ? conversationId : "");
            acceptIntent.putExtra(EXTRA_CALL_EXPIRES_AT_MS, resolvedExpiresAt);
            acceptIntent.putExtra(IncomingCallActivity.EXTRA_CALLER_NAME, callerName != null ? callerName : "");
            acceptIntent.putExtra(IncomingCallActivity.EXTRA_CALLER_AVATAR_EMOJI, callerAvatarEmoji != null ? callerAvatarEmoji : "");
            acceptIntent.putExtra(IncomingCallActivity.EXTRA_CALLER_AVATAR_URL, callerAvatarUrl != null ? callerAvatarUrl : "");
            PendingIntent acceptPending = PendingIntent.getBroadcast(context, notifId + 1, acceptIntent, flags);

            Intent messageIntent = IncomingCallActivity.createMessageLaunchIntent(
                context,
                callId,
                conversationId,
                callerName,
                callerAvatarEmoji,
                callerAvatarUrl,
                callType,
                resolvedExpiresAt
            );
            PendingIntent messagePending = PendingIntent.getActivity(context, notifId + 2, messageIntent, flags);

            Intent declineIntent = new Intent(context, CaduxCallActionReceiver.class);
            declineIntent.setAction(CaduxCallActionReceiver.ACTION_DECLINE_CALL);
            declineIntent.putExtra(CaduxCallActionReceiver.EXTRA_CALL_ID, callId);
            declineIntent.putExtra(CaduxCallActionReceiver.EXTRA_CONVERSATION_ID, conversationId != null ? conversationId : "");
            PendingIntent declinePending = PendingIntent.getBroadcast(context, notifId + 3, declineIntent, flags);

            String title = callerName != null && !callerName.trim().isEmpty() ? callerName.trim() : "Cadux member";
            String label = "video".equals(callType) ? "Incoming video call" : "Incoming voice call";
            long remainingMs = Math.max(5_000L, Math.min(90_000L, resolvedExpiresAt - now));

            Person callerPerson = new Person.Builder()
                .setName(title)
                .setImportant(true)
                .build();

            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CALL_CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_cadux)
                .setContentTitle(title)
                .setContentText(label)
                .setPriority(NotificationCompat.PRIORITY_MAX)
                .setCategory(NotificationCompat.CATEGORY_CALL)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setOngoing(true)
                .setAutoCancel(false)
                .setOnlyAlertOnce(true)
                .setDefaults(0)
                .setTimeoutAfter(remainingMs)
                .setContentIntent(fullScreenPending)
                .setStyle(NotificationCompat.CallStyle.forIncomingCall(callerPerson, declinePending, acceptPending))
                .addAction(0, "Message", messagePending);

            boolean fullScreenAllowed = canUseFullScreenIntentCompat(context);
            if (fullScreenAllowed) {
                builder.setFullScreenIntent(fullScreenPending, true);
            } else {
                Log.w(TAG, "USE_FULL_SCREEN_INTENT denied on device; posting heads-up call notification without fullScreenIntent callId=" + callId);
            }

            Log.d(
                TAG,
                "Posting incoming call notification callId=" + callId
                    + " notifId=" + notifId
                    + " fullScreenAllowed=" + fullScreenAllowed
                    + " channelAlertable=" + isCallChannelAlertableCompat(context)
            );
            NotificationManagerCompat.from(context).notify(notifId, builder.build());
            Log.i(TAG, "call_delivery_stage stage=notification_posted callId=" + callId
                + " wallMs=" + System.currentTimeMillis()
                + " notificationAgeMs=" + Math.max(0L, now - (resolvedExpiresAt - CaduxCallCoordinator.DEFAULT_CALL_RING_TTL_MS)));
        } catch (Exception error) {
            Log.e(TAG, "Failed to post incoming call notification callId=" + callId, error);
            clearPostedIncomingCall(callId);
        }
    }

    static Intent createMainCallActionIntent(Context context, String callId, String conversationId, String action) {
        Intent intent = new Intent(context.getApplicationContext(), MainActivity.class);
        intent.setAction(CaduxCallCoordinator.ACTION_OPEN_CALL);
        intent.putExtra(CaduxCallCoordinator.EXTRA_CALL_ID, callId != null ? callId : "");
        intent.putExtra(CaduxCallCoordinator.EXTRA_CONVERSATION_ID, conversationId != null ? conversationId : "");
        intent.putExtra(CaduxCallCoordinator.EXTRA_CALL_ACTION, action != null ? action : "view");
        String secret = CaduxCallCoordinator.getOrCreateInternalIntentSecret(context);
        if (!secret.isEmpty()) {
            intent.putExtra(CaduxCallCoordinator.EXTRA_INTERNAL_INTENT_SECRET, secret);
        }
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return intent;
    }

    static int callNotificationIdFor(String callId) {
        String key = callId != null ? callId : "";
        return 210000 + (int) (Math.abs((long) key.hashCode()) % 100000L);
    }

    private static long resolveExpiresAtMs(Long candidate) {
        long now = System.currentTimeMillis();
        if (candidate != null && candidate > now) {
            return candidate;
        }
        return now + CaduxCallCoordinator.DEFAULT_CALL_RING_TTL_MS;
    }

    private static void resolveMediaPermissions(PluginCall call, boolean audioGranted, boolean cameraGranted) {
        JSObject result = new JSObject();
        result.put("audioGranted", audioGranted);
        result.put("videoGranted", cameraGranted);
        result.put("granted", audioGranted && cameraGranted);
        call.resolve(result);
    }
}
