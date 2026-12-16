package com.cadenceaofficial.cadux;

import android.app.NotificationManager;
import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.Ringtone;
import android.media.RingtoneManager;
import android.media.ToneGenerator;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.os.VibratorManager;
import android.util.Log;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;

/**
 * Singleton incoming-call ringtone controller backed by Android's system
 * RingtoneManager default ringtone with MediaPlayer and ToneGenerator
 * fallbacks. Runs media setup on MainLooper to support calls triggered from
 * background FCM / Capacitor threads, prevents overlapping ringtone instances,
 * respects Silent/DND policies, and stops immediately on terminal call events.
 */
public final class CaduxRingtonePlayer {

    private static final String TAG = "CaduxRingtonePlayer";
    private static final Object LOCK = new Object();
    private static Handler mainHandler = null;
    private static String activeCallId = null;
    private static boolean ringtoneStartQueued = false;
    private static Ringtone activeRingtone = null;
    private static MediaPlayer activeMediaPlayer = null;
    private static ToneGenerator activeToneGenerator = null;
    private static Vibrator activeVibrator = null;
    private static AudioManager activeAudioManager = null;
    private static AudioFocusRequest activeFocusRequest = null;
    private static Runnable replayCheckRunnable = null;
    private static Runnable toneCadenceRunnable = null;

    private CaduxRingtonePlayer() {
    }

    public static boolean shouldPlayRingtoneAudio(int ringerMode, int interruptionFilter, boolean callsPolicyAllowed) {
        if (ringerMode != AudioManager.RINGER_MODE_NORMAL) {
            return false;
        }
        return isCallAlertPermittedByDnd(interruptionFilter, callsPolicyAllowed);
    }

    public static boolean shouldVibrateForIncomingCall(int ringerMode, int interruptionFilter, boolean callsPolicyAllowed) {
        if (ringerMode == AudioManager.RINGER_MODE_SILENT) {
            return false;
        }
        return isCallAlertPermittedByDnd(interruptionFilter, callsPolicyAllowed);
    }

    static boolean isCallAlertPermittedByDnd(int interruptionFilter, boolean callsPolicyAllowed) {
        if (interruptionFilter == NotificationManager.INTERRUPTION_FILTER_ALL
            || interruptionFilter == NotificationManager.INTERRUPTION_FILTER_UNKNOWN) {
            return true;
        }
        if (interruptionFilter == NotificationManager.INTERRUPTION_FILTER_PRIORITY) {
            return callsPolicyAllowed;
        }
        // INTERRUPTION_FILTER_NONE (Total Silence) and INTERRUPTION_FILTER_ALARMS suppress call rings.
        return false;
    }

    public static boolean shouldStopForAudioFocusChange(int focusChange) {
        return focusChange == AudioManager.AUDIOFOCUS_LOSS;
    }

    public static List<Integer> candidateRingtoneTypes() {
        return Arrays.asList(
            RingtoneManager.TYPE_RINGTONE,
            RingtoneManager.TYPE_NOTIFICATION,
            RingtoneManager.TYPE_ALARM
        );
    }

    public static boolean hasAudibleRingStream(int ringerMode, int streamVolume, int maxStreamVolume) {
        return ringerMode == AudioManager.RINGER_MODE_NORMAL
            && (maxStreamVolume <= 0 || streamVolume > 0);
    }

    public static void startIncomingRing(Context context, String callId) {
        if (context == null || callId == null || callId.isEmpty()) {
            return;
        }
        Context appContext = context.getApplicationContext();
        synchronized (LOCK) {
            boolean sameCall = callId.equals(activeCallId);
            if (!sameCall) {
                stopLocked();
                activeCallId = callId;
            }

            AudioManager audioManager = (AudioManager) appContext.getSystemService(Context.AUDIO_SERVICE);
            int ringerMode = audioManager != null ? audioManager.getRingerMode() : AudioManager.RINGER_MODE_NORMAL;
            int streamRingVolume = audioManager != null ? audioManager.getStreamVolume(AudioManager.STREAM_RING) : -1;
            int streamRingMax = audioManager != null ? audioManager.getStreamMaxVolume(AudioManager.STREAM_RING) : -1;
            int interruptionFilter = NotificationManager.INTERRUPTION_FILTER_ALL;
            boolean callsAllowedInPriority = false;

            NotificationManager notificationManager = appContext.getSystemService(NotificationManager.class);
            if (notificationManager != null) {
                interruptionFilter = notificationManager.getCurrentInterruptionFilter();
                if (interruptionFilter == NotificationManager.INTERRUPTION_FILTER_PRIORITY) {
                    try {
                        NotificationManager.Policy policy = notificationManager.getNotificationPolicy();
                        callsAllowedInPriority = policy != null
                            && (policy.priorityCategories & NotificationManager.Policy.PRIORITY_CATEGORY_CALLS) != 0;
                    } catch (SecurityException ignored) {
                        callsAllowedInPriority = false;
                    }
                }
            }

            boolean playAudio = shouldPlayRingtoneAudio(ringerMode, interruptionFilter, callsAllowedInPriority);
            boolean vibrate = shouldVibrateForIncomingCall(ringerMode, interruptionFilter, callsAllowedInPriority);
            Log.d(
                TAG,
                "startIncomingRing callId=" + callId
                    + " sameCall=" + sameCall
                    + " ringerMode=" + ringerMode
                    + " ringVol=" + streamRingVolume + "/" + streamRingMax
                    + " dndFilter=" + interruptionFilter
                    + " playAudio=" + playAudio
                    + " vibrate=" + vibrate
            );

            if (playAudio && !isAudioEngineActiveLocked() && !ringtoneStartQueued) {
                if (streamRingMax > 0 && streamRingVolume == 0) {
                    Log.w(TAG, "STREAM_RING volume is 0; call ringtone will be inaudible on speaker");
                }
                if (Looper.myLooper() == Looper.getMainLooper()) {
                    startSystemRingtoneLocked(appContext, audioManager, callId);
                } else {
                    ringtoneStartQueued = true;
                    getMainHandler().post(() -> startRingtoneFromMainThread(appContext, callId));
                }
            }
            if (vibrate && activeVibrator == null) {
                startVibrationLocked(appContext);
            }
        }
    }

    public static void stopIfCallMatches(String callId) {
        if (callId == null || callId.isEmpty()) {
            return;
        }
        synchronized (LOCK) {
            if (callId.equals(activeCallId)) {
                stopLocked();
            }
        }
    }

    public static void stopAll() {
        synchronized (LOCK) {
            stopLocked();
        }
    }

    static String getActiveCallIdForTest() {
        synchronized (LOCK) {
            return activeCallId;
        }
    }

    private static boolean isAudioEngineActiveLocked() {
        return activeMediaPlayer != null || activeRingtone != null || activeToneGenerator != null;
    }

    private static void startRingtoneFromMainThread(Context appContext, String callId) {
        synchronized (LOCK) {
            ringtoneStartQueued = false;
            if (!callId.equals(activeCallId) || isAudioEngineActiveLocked()) {
                return;
            }
            AudioManager audioManager = (AudioManager) appContext.getSystemService(Context.AUDIO_SERVICE);
            startSystemRingtoneLocked(appContext, audioManager, callId);
        }
    }

    private static List<Uri> collectCandidateRingtoneUris(Context appContext) {
        Set<Uri> uris = new LinkedHashSet<>();
        for (int type : candidateRingtoneTypes()) {
            try {
                Uri actual = RingtoneManager.getActualDefaultRingtoneUri(appContext, type);
                if (actual != null) {
                    uris.add(actual);
                }
            } catch (Exception ignored) {
            }
            try {
                Uri fallback = RingtoneManager.getDefaultUri(type);
                if (fallback != null) {
                    uris.add(fallback);
                }
            } catch (Exception ignored) {
            }
        }
        return new ArrayList<>(uris);
    }

    private static void startSystemRingtoneLocked(Context appContext, AudioManager audioManager, String callId) {
        AudioAttributes attributes = new AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build();

        if (audioManager != null) {
            activeAudioManager = audioManager;
            try {
                int focusResult;
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    AudioFocusRequest focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
                        .setAudioAttributes(attributes)
                        .setAcceptsDelayedFocusGain(false)
                        .setOnAudioFocusChangeListener(focusChange -> {
                            Log.d(TAG, "AudioFocus changed=" + focusChange + " callId=" + callId);
                            if (shouldStopForAudioFocusChange(focusChange)) {
                                stopIfCallMatches(callId);
                            }
                        })
                        .build();
                    focusResult = audioManager.requestAudioFocus(focusRequest);
                    activeFocusRequest = focusRequest;
                } else {
                    focusResult = audioManager.requestAudioFocus(
                        null,
                        AudioManager.STREAM_RING,
                        AudioManager.AUDIOFOCUS_GAIN_TRANSIENT
                    );
                }
                Log.d(TAG, "requestAudioFocus result=" + focusResult + " callId=" + callId);
            } catch (Exception focusErr) {
                Log.w(TAG, "requestAudioFocus failed for callId=" + callId, focusErr);
            }
        }

        List<Uri> candidates = collectCandidateRingtoneUris(appContext);
        for (Uri uri : candidates) {
            if (tryStartMediaPlayerLocked(appContext, uri, attributes, callId)) {
                Log.d(TAG, "Started incoming ring via MediaPlayer uri=" + uri + " callId=" + callId);
                return;
            }
        }

        for (Uri uri : candidates) {
            if (tryStartSystemRingtoneLocked(appContext, uri, attributes, callId)) {
                Log.d(TAG, "Started incoming ring via RingtoneManager uri=" + uri + " callId=" + callId);
                return;
            }
        }

        if (tryStartToneGeneratorLocked(callId)) {
            Log.d(TAG, "Started incoming ring via ToneGenerator fallback callId=" + callId);
            return;
        }

        Log.w(TAG, "All ringtone playback engines failed for callId=" + callId + " candidates=" + candidates.size());
    }

    private static boolean tryStartMediaPlayerLocked(
        Context appContext,
        Uri uri,
        AudioAttributes attributes,
        String callId
    ) {
        MediaPlayer player = new MediaPlayer();
        try {
            player.setAudioAttributes(attributes);
            player.setDataSource(appContext, uri);
            player.setLooping(true);
            player.prepare();
            player.setOnErrorListener((mp, what, extra) -> {
                Log.w(TAG, "MediaPlayer error what=" + what + " extra=" + extra + " callId=" + callId);
                return true;
            });
            player.start();
            if (!player.isPlaying()) {
                player.release();
                return false;
            }
            activeMediaPlayer = player;
            return true;
        } catch (Exception err) {
            Log.w(TAG, "MediaPlayer could not play uri=" + uri + ": " + err.getMessage());
            try {
                player.release();
            } catch (Exception ignored) {
            }
            return false;
        }
    }

    private static boolean tryStartSystemRingtoneLocked(
        Context appContext,
        Uri uri,
        AudioAttributes attributes,
        String callId
    ) {
        try {
            Ringtone ringtone = RingtoneManager.getRingtone(appContext, uri);
            if (ringtone == null) {
                return false;
            }
            ringtone.setAudioAttributes(attributes);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                ringtone.setLooping(true);
            }
            ringtone.play();
            activeRingtone = ringtone;

            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
                replayCheckRunnable = new Runnable() {
                    @Override
                    public void run() {
                        synchronized (LOCK) {
                            if (!callId.equals(activeCallId) || activeRingtone == null) {
                                return;
                            }
                            if (!activeRingtone.isPlaying()) {
                                activeRingtone.play();
                            }
                            getMainHandler().postDelayed(this, 1400L);
                        }
                    }
                };
                getMainHandler().postDelayed(replayCheckRunnable, 1400L);
            }
            return true;
        } catch (Exception err) {
            Log.w(TAG, "RingtoneManager could not play uri=" + uri + ": " + err.getMessage());
            activeRingtone = null;
            return false;
        }
    }

    private static boolean tryStartToneGeneratorLocked(String callId) {
        try {
            ToneGenerator generator = new ToneGenerator(AudioManager.STREAM_RING, 85);
            activeToneGenerator = generator;
            generator.startTone(ToneGenerator.TONE_SUP_RINGTONE, 1400);
            toneCadenceRunnable = new Runnable() {
                @Override
                public void run() {
                    synchronized (LOCK) {
                        if (!callId.equals(activeCallId) || activeToneGenerator == null) {
                            return;
                        }
                        try {
                            activeToneGenerator.startTone(ToneGenerator.TONE_SUP_RINGTONE, 1400);
                        } catch (Exception ignored) {
                        }
                        getMainHandler().postDelayed(this, 3200L);
                    }
                }
            };
            getMainHandler().postDelayed(toneCadenceRunnable, 3200L);
            return true;
        } catch (Exception err) {
            Log.w(TAG, "ToneGenerator fallback failed: " + err.getMessage());
            activeToneGenerator = null;
            return false;
        }
    }

    private static void startVibrationLocked(Context appContext) {
        try {
            Vibrator vibrator = null;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                VibratorManager vm = appContext.getSystemService(VibratorManager.class);
                if (vm != null) {
                    vibrator = vm.getDefaultVibrator();
                }
            } else {
                vibrator = (Vibrator) appContext.getSystemService(Context.VIBRATOR_SERVICE);
            }
            if (vibrator == null || !vibrator.hasVibrator()) {
                return;
            }
            long[] pattern = new long[] { 0L, 650L, 950L };
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vibrator.vibrate(VibrationEffect.createWaveform(pattern, 0));
            } else {
                vibrator.vibrate(pattern, 0);
            }
            activeVibrator = vibrator;
        } catch (Exception ignored) {
            activeVibrator = null;
        }
    }

    private static Handler getMainHandler() {
        if (mainHandler == null) {
            mainHandler = new Handler(Looper.getMainLooper());
        }
        return mainHandler;
    }

    private static void stopLocked() {
        activeCallId = null;
        ringtoneStartQueued = false;
        if (replayCheckRunnable != null) {
            getMainHandler().removeCallbacks(replayCheckRunnable);
            replayCheckRunnable = null;
        }
        if (toneCadenceRunnable != null) {
            getMainHandler().removeCallbacks(toneCadenceRunnable);
            toneCadenceRunnable = null;
        }
        if (activeMediaPlayer != null) {
            try {
                if (activeMediaPlayer.isPlaying()) {
                    activeMediaPlayer.stop();
                }
            } catch (Exception ignored) {
            }
            try {
                activeMediaPlayer.release();
            } catch (Exception ignored) {
            }
            activeMediaPlayer = null;
        }
        if (activeRingtone != null) {
            try {
                if (activeRingtone.isPlaying()) {
                    activeRingtone.stop();
                }
            } catch (Exception ignored) {
            }
            activeRingtone = null;
        }
        if (activeToneGenerator != null) {
            try {
                activeToneGenerator.stopTone();
            } catch (Exception ignored) {
            }
            try {
                activeToneGenerator.release();
            } catch (Exception ignored) {
            }
            activeToneGenerator = null;
        }
        if (activeVibrator != null) {
            try {
                activeVibrator.cancel();
            } catch (Exception ignored) {
            }
            activeVibrator = null;
        }
        if (activeAudioManager != null) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && activeFocusRequest != null) {
                    activeAudioManager.abandonAudioFocusRequest(activeFocusRequest);
                } else {
                    activeAudioManager.abandonAudioFocus(null);
                }
            } catch (Exception ignored) {
            }
            activeFocusRequest = null;
            activeAudioManager = null;
        }
    }
}
