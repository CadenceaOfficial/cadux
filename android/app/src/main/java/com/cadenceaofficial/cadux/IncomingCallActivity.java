package com.cadenceaofficial.cadux;

import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.BitmapShader;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Shader;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.View;
import android.view.WindowManager;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.TextView;
import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import java.io.InputStream;
import java.lang.ref.WeakReference;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Dedicated lock-screen / wake-screen incoming-call experience for CADUX.
 * Renders caller identity, voice/video indication, and single-execution Accept,
 * Message, and Decline actions without loading MainActivity prematurely.
 */
public class IncomingCallActivity extends AppCompatActivity {

    static final String EXTRA_CALL_ID = "callId";
    static final String EXTRA_CONVERSATION_ID = "conversationId";
    static final String EXTRA_CALLER_NAME = "callerName";
    static final String EXTRA_CALLER_AVATAR_EMOJI = "callerAvatarEmoji";
    static final String EXTRA_CALLER_AVATAR_URL = "callerAvatarUrl";
    static final String EXTRA_CALL_TYPE = "callType";
    static final String EXTRA_EXPIRES_AT_MS = "expiresAtMs";
    static final String EXTRA_INITIAL_ACTION = "initialAction";

    private static final ExecutorService AVATAR_EXECUTOR = Executors.newSingleThreadExecutor();
    private static WeakReference<IncomingCallActivity> activeInstance = new WeakReference<>(null);
    private static String activeDisplayedCallId = "";

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicBoolean actionTaken = new AtomicBoolean(false);
    private Runnable expiryRunnable = null;

    private String callId = "";
    private String conversationId = "";
    private String callerName = "Cadux member";
    private String callerAvatarEmoji = "🙂";
    private String callerAvatarUrl = "";
    private String callType = "audio";
    private long expiresAtMs = 0L;

    public static Intent createLaunchIntent(
        Context context,
        String callId,
        String conversationId,
        String callerName,
        String callerAvatarEmoji,
        String callerAvatarUrl,
        String callType,
        long expiresAtMs
    ) {
        Intent intent = new Intent(context, IncomingCallActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_NO_USER_ACTION);
        intent.putExtra(EXTRA_CALL_ID, callId != null ? callId : "");
        intent.putExtra(EXTRA_CONVERSATION_ID, conversationId != null ? conversationId : "");
        intent.putExtra(EXTRA_CALLER_NAME, callerName != null && !callerName.isEmpty() ? callerName : "Cadux member");
        intent.putExtra(EXTRA_CALLER_AVATAR_EMOJI, callerAvatarEmoji != null && !callerAvatarEmoji.isEmpty() ? callerAvatarEmoji : "🙂");
        intent.putExtra(EXTRA_CALLER_AVATAR_URL, callerAvatarUrl != null ? callerAvatarUrl : "");
        intent.putExtra(EXTRA_CALL_TYPE, "video".equals(callType) ? "video" : "audio");
        intent.putExtra(EXTRA_EXPIRES_AT_MS, expiresAtMs);
        return intent;
    }

    public static Intent createMessageLaunchIntent(
        Context context,
        String callId,
        String conversationId,
        String callerName,
        String callerAvatarEmoji,
        String callerAvatarUrl,
        String callType,
        long expiresAtMs
    ) {
        return createLaunchIntent(
            context, callId, conversationId, callerName, callerAvatarEmoji, callerAvatarUrl, callType, expiresAtMs
        ).putExtra(EXTRA_INITIAL_ACTION, "message");
    }

    public static void finishIfCallMatches(String targetCallId) {
        if (targetCallId == null || targetCallId.isEmpty()) {
            return;
        }
        new Handler(Looper.getMainLooper()).post(() -> {
            IncomingCallActivity activity = activeInstance.get();
            if (activity != null && targetCallId.equals(activeDisplayedCallId) && !activity.isFinishing() && !activity.isDestroyed()) {
                activity.finishCleanly();
            }
        });
    }

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Log.i("CaduxCallUi", "call_delivery_stage stage=fullscreen_ui_created callId="
            + safeExtra(getIntent(), EXTRA_CALL_ID) + " wallMs=" + System.currentTimeMillis()
            + " elapsedMs=" + android.os.SystemClock.elapsedRealtime());
        configureLockScreenWindow();
        setContentView(R.layout.activity_incoming_call);

        activeInstance = new WeakReference<>(this);

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                // Keep call screen stable until user explicitly Accepts, Messages, or Declines.
                moveTaskToBack(true);
            }
        });

        bindFromIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        String nextCallId = intent != null ? safeExtra(intent, EXTRA_CALL_ID) : "";
        if (!shouldAcceptIncomingUiIntent(
            callId,
            actionTaken.get(),
            nextCallId,
            CaduxCallCoordinator.hasOngoingCall(),
            CaduxCallCoordinator.getOngoingCallId()
        )) {
            return;
        }
        setIntent(intent);
        actionTaken.set(false);
        bindFromIntent(intent);
    }

    static boolean shouldAcceptIncomingUiIntent(
        String currentCallId,
        boolean currentActionTaken,
        String nextCallId,
        boolean hasOngoingCall,
        String ongoingCallId
    ) {
        if (nextCallId == null || nextCallId.trim().isEmpty()) {
            return false;
        }
        String cleanNext = nextCallId.trim();
        if (hasOngoingCall && !cleanNext.equals(ongoingCallId)) {
            return false;
        }
        if (currentCallId != null && !currentCallId.isEmpty()) {
            // Preserve the current incoming call and its actionTaken state when repeated intents
            // or a simultaneous second call arrive.
            return false;
        }
        return !currentActionTaken;
    }

    @Override
    protected void onDestroy() {
        cancelExpiryTimer();
        if (activeInstance.get() == this) {
            activeInstance = new WeakReference<>(null);
            activeDisplayedCallId = "";
        }
        super.onDestroy();
    }

    private void configureLockScreenWindow() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        } else {
            getWindow().addFlags(
                WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED
                    | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
            );
        }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        WindowCompat.setDecorFitsSystemWindows(getWindow(), true);
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        controller.setAppearanceLightStatusBars(false);
        controller.setAppearanceLightNavigationBars(false);
    }

    private void bindFromIntent(Intent intent) {
        if (intent == null) {
            finishCleanly();
            return;
        }
        callId = safeExtra(intent, EXTRA_CALL_ID);
        conversationId = safeExtra(intent, EXTRA_CONVERSATION_ID);
        String name = safeExtra(intent, EXTRA_CALLER_NAME);
        callerName = name.isEmpty() ? "Cadux member" : name;
        String emoji = safeExtra(intent, EXTRA_CALLER_AVATAR_EMOJI);
        callerAvatarEmoji = emoji.isEmpty() ? "🙂" : emoji;
        callerAvatarUrl = CaduxCallCoordinator.sanitizeCallerAvatarUrl(safeExtra(intent, EXTRA_CALLER_AVATAR_URL));
        callType = "video".equals(safeExtra(intent, EXTRA_CALL_TYPE)) ? "video" : "audio";
        expiresAtMs = intent.getLongExtra(EXTRA_EXPIRES_AT_MS, System.currentTimeMillis() + CaduxCallCoordinator.DEFAULT_CALL_RING_TTL_MS);

        if (callId.isEmpty()
            || CaduxCallCoordinator.wasCallHandled(this, callId)
            || (CaduxCallCoordinator.hasOngoingCall() && !callId.equals(CaduxCallCoordinator.getOngoingCallId()))
            || CaduxCallCoordinator.isCallExpired(expiresAtMs, System.currentTimeMillis())) {
            CaduxCallCoordinator.dismissIncomingCallUi(this, callId);
            finishCleanly();
            return;
        }

        activeDisplayedCallId = callId;
        renderUi();
        scheduleExpiryTimer();
        CaduxRingtonePlayer.startIncomingRing(this, callId);
        if ("message".equals(safeExtra(intent, EXTRA_INITIAL_ACTION))) {
            // A notification's Message action first presents only this restricted screen. The
            // private conversation is opened only after the normal keyguard authentication flow.
            mainHandler.post(() -> {
                if (callId.equals(activeDisplayedCallId) && !isFinishing() && !isDestroyed()) {
                    onActionSelected(
                        "message",
                        findViewById(R.id.incoming_call_btn_accept),
                        findViewById(R.id.incoming_call_btn_message),
                        findViewById(R.id.incoming_call_btn_decline)
                    );
                }
            });
        }
    }

    private void renderUi() {
        TextView typeView = findViewById(R.id.incoming_call_type);
        TextView nameView = findViewById(R.id.incoming_call_caller_name);
        TextView emojiView = findViewById(R.id.incoming_call_avatar_emoji);
        ImageView photoView = findViewById(R.id.incoming_call_avatar_image);
        ImageButton acceptBtn = findViewById(R.id.incoming_call_btn_accept);
        ImageButton messageBtn = findViewById(R.id.incoming_call_btn_message);
        ImageButton declineBtn = findViewById(R.id.incoming_call_btn_decline);

        typeView.setText("video".equals(callType) ? "Incoming video call" : "Incoming voice call");
        nameView.setText(callerName);
        emojiView.setText(callerAvatarEmoji);
        emojiView.setVisibility(View.VISIBLE);
        photoView.setVisibility(View.GONE);
        photoView.setImageDrawable(null);

        if (!callerAvatarUrl.isEmpty()) {
            final String requestedCallId = callId;
            final String avatarUrl = callerAvatarUrl;
            AVATAR_EXECUTOR.execute(() -> {
                Bitmap circular = downloadCircularAvatar(avatarUrl);
                if (circular == null) {
                    return;
                }
                mainHandler.post(() -> {
                    if (isFinishing() || isDestroyed() || !requestedCallId.equals(callId)) {
                        return;
                    }
                    photoView.setImageBitmap(circular);
                    photoView.setVisibility(View.VISIBLE);
                    emojiView.setVisibility(View.GONE);
                });
            });
        }

        acceptBtn.setEnabled(true);
        messageBtn.setEnabled(true);
        declineBtn.setEnabled(true);

        acceptBtn.setOnClickListener(v -> onActionSelected("accept", acceptBtn, messageBtn, declineBtn));
        messageBtn.setOnClickListener(v -> onActionSelected("message", acceptBtn, messageBtn, declineBtn));
        declineBtn.setOnClickListener(v -> onActionSelected("reject", acceptBtn, messageBtn, declineBtn));
    }

    private void onActionSelected(String action, ImageButton acceptBtn, ImageButton messageBtn, ImageButton declineBtn) {
        if (!actionTaken.compareAndSet(false, true)) {
            return;
        }
        acceptBtn.setEnabled(false);
        messageBtn.setEnabled(false);
        declineBtn.setEnabled(false);

        String handoffToken = CaduxCallCoordinator.tryClaimCallActionForHandoff(this, callId, action);
        if (handoffToken == null || handoffToken.isEmpty()) {
            CaduxCallCoordinator.dismissIncomingCallUi(this, callId);
            finishCleanly();
            return;
        }

        CaduxCallCoordinator.dismissIncomingCallUi(this, callId);

        if ("reject".equals(action)) {
            CaduxCallCoordinator.rejectCallInBackground(this, callId);
            CaduxCallsPlugin.notifyIncomingActionIfLoaded(callId, "reject", conversationId);
            finishCleanly();
            return;
        }

        if ("message".equals(action)) {
            CaduxCallCoordinator.rejectCallInBackground(this, callId);
            dismissKeyguardThenLaunch("message", handoffToken);
            return;
        }

        // Accepting a call must not dismiss or bypass Keyguard. MainActivity enters its
        // lock-screen call-only presentation and keeps the rest of the app hidden.
        CaduxCallCoordinator.launchMainWithCallAction(this, callId, conversationId, "accept", handoffToken);
        finishCleanly();
    }

    private void dismissKeyguardThenLaunch(String action, String handoffToken) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            KeyguardManager km = getSystemService(KeyguardManager.class);
            if (km != null && km.isKeyguardLocked()) {
                km.requestDismissKeyguard(this, new KeyguardManager.KeyguardDismissCallback() {
                    @Override
                    public void onDismissSucceeded() {
                        CaduxCallCoordinator.launchMainWithCallAction(IncomingCallActivity.this, callId, conversationId, action, handoffToken);
                        finishCleanly();
                    }

                    @Override
                    public void onDismissError() {
                        finishCleanly();
                    }

                    @Override
                    public void onDismissCancelled() {
                        finishCleanly();
                    }
                });
                return;
            }
        }
        CaduxCallCoordinator.launchMainWithCallAction(this, callId, conversationId, action, handoffToken);
        finishCleanly();
    }

    private void scheduleExpiryTimer() {
        cancelExpiryTimer();
        long remaining = expiresAtMs - System.currentTimeMillis();
        if (remaining <= 0L) {
            remaining = 50L;
        }
        final String targetCallId = callId;
        expiryRunnable = () -> {
            if (targetCallId.equals(callId) && !isFinishing() && !isDestroyed()) {
                CaduxCallCoordinator.dismissIncomingCallUi(this, targetCallId);
                finishCleanly();
            }
        };
        mainHandler.postDelayed(expiryRunnable, remaining);
    }

    private void cancelExpiryTimer() {
        if (expiryRunnable != null) {
            mainHandler.removeCallbacks(expiryRunnable);
            expiryRunnable = null;
        }
    }

    private void finishCleanly() {
        cancelExpiryTimer();
        finish();
        overridePendingTransition(0, 0);
    }

    private static String safeExtra(Intent intent, String key) {
        String value = intent.getStringExtra(key);
        return value != null ? value.trim() : "";
    }

    private static Bitmap downloadCircularAvatar(String avatarUrl) {
        try {
            HttpURLConnection conn = (HttpURLConnection) new URL(avatarUrl).openConnection();
            conn.setConnectTimeout(3500);
            conn.setReadTimeout(3500);
            try (InputStream in = conn.getInputStream()) {
                Bitmap raw = BitmapFactory.decodeStream(in);
                if (raw == null) {
                    return null;
                }
                int size = Math.min(raw.getWidth(), raw.getHeight());
                Bitmap squared = Bitmap.createBitmap(
                    raw,
                    (raw.getWidth() - size) / 2,
                    (raw.getHeight() - size) / 2,
                    size,
                    size
                );
                Bitmap output = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
                Canvas canvas = new Canvas(output);
                Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
                paint.setShader(new BitmapShader(squared, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP));
                float radius = size / 2f;
                canvas.drawCircle(radius, radius, radius, paint);
                return output;
            } finally {
                conn.disconnect();
            }
        } catch (Exception ignored) {
            return null;
        }
    }
}
