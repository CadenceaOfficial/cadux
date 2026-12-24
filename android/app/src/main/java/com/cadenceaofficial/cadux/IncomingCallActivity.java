package com.cadenceaofficial.cadux;

import android.app.KeyguardManager;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.BitmapShader;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Outline;
import android.graphics.Paint;
import android.graphics.Shader;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.View;
import android.view.ViewOutlineProvider;
import android.view.WindowManager;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.TextView;
import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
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

        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        getWindow().setStatusBarColor(Color.TRANSPARENT);
        getWindow().setNavigationBarColor(Color.TRANSPARENT);
        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        controller.setAppearanceLightStatusBars(false);
        controller.setAppearanceLightNavigationBars(false);

        View contentContainer = findViewById(R.id.incoming_call_content);
        if (contentContainer != null) {
            final int baseLeft = contentContainer.getPaddingLeft();
            final int baseTop = contentContainer.getPaddingTop();
            final int baseRight = contentContainer.getPaddingRight();
            final int baseBottom = contentContainer.getPaddingBottom();
            ViewCompat.setOnApplyWindowInsetsListener(contentContainer, (v, insets) -> {
                Insets bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.displayCutout());
                v.setPadding(
                    baseLeft + bars.left,
                    baseTop + bars.top,
                    baseRight + bars.right,
                    baseBottom + bars.bottom
                );
                return insets;
            });
        }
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
                        findViewById(R.id.incoming_call_slider_answer),
                        findViewById(R.id.incoming_call_btn_message),
                        findViewById(R.id.incoming_call_slider_reject)
                    );
                }
            });
        }
    }

    private void renderUi() {
        CaduxCallBackdropView backdropView = findViewById(R.id.incoming_call_backdrop);
        CaduxArchMarkView archMarkView = findViewById(R.id.incoming_call_arch_mark);
        CaduxCallAvatarHaloView avatarHaloView = findViewById(R.id.incoming_call_avatar_halo);
        TextView typeView = findViewById(R.id.incoming_call_type);
        TextView nameView = findViewById(R.id.incoming_call_caller_name);
        TextView emojiView = findViewById(R.id.incoming_call_avatar_emoji);
        ImageView photoView = findViewById(R.id.incoming_call_avatar_image);
        View avatarFrame = findViewById(R.id.incoming_call_avatar_frame);
        ViewOutlineProvider ovalOutline = new ViewOutlineProvider() {
            @Override
            public void getOutline(View view, Outline outline) {
                outline.setOval(0, 0, view.getWidth(), view.getHeight());
            }
        };
        if (avatarFrame != null) {
            avatarFrame.setOutlineProvider(ovalOutline);
            avatarFrame.setClipToOutline(true);
        }
        photoView.setOutlineProvider(ovalOutline);
        photoView.setClipToOutline(true);
        CaduxSlidePillView answerSlider = findViewById(R.id.incoming_call_slider_answer);
        CaduxSlidePillView rejectSlider = findViewById(R.id.incoming_call_slider_reject);
        ImageButton messageBtn = findViewById(R.id.incoming_call_btn_message);

        boolean isVideo = "video".equals(callType);
        typeView.setText(isVideo ? "Video call" : "Incoming voice call");
        typeView.setVisibility(isVideo ? View.VISIBLE : View.GONE);
        View rootView = findViewById(R.id.incoming_call_root);
        if (rootView != null) {
            rootView.setContentDescription((isVideo ? "Incoming video call from " : "Incoming voice call from ") + callerName);
        }

        nameView.setText(callerName);
        emojiView.setText(callerAvatarEmoji);
        emojiView.setVisibility(View.VISIBLE);
        photoView.setVisibility(View.GONE);
        photoView.setImageDrawable(null);

        String fallbackSeed = !callerAvatarEmoji.isEmpty() ? callerAvatarEmoji : (!callId.isEmpty() ? callId : callerName);
        CaduxCallPaletteExtractor.Palette initialPalette = CaduxCallPaletteExtractor.fallbackForSeed(fallbackSeed);
        applyCallPalette(initialPalette, false, backdropView, archMarkView, avatarHaloView, typeView, nameView, emojiView, answerSlider, rejectSlider, messageBtn);

        if (!callerAvatarUrl.isEmpty()) {
            final String requestedCallId = callId;
            final String avatarUrl = callerAvatarUrl;
            AVATAR_EXECUTOR.execute(() -> {
                DownloadedAvatar downloaded = downloadCircularAvatar(avatarUrl);
                if (downloaded == null) {
                    return;
                }
                CaduxCallPaletteExtractor.Palette extractedPalette =
                    CaduxCallPaletteExtractor.extractFromBitmap(downloaded.squareBitmap, avatarUrl);
                if (downloaded.squareBitmap != null && !downloaded.squareBitmap.isRecycled()) {
                    downloaded.squareBitmap.recycle();
                }
                mainHandler.post(() -> {
                    if (isFinishing() || isDestroyed() || !requestedCallId.equals(callId)) {
                        return;
                    }
                    photoView.setImageBitmap(downloaded.circularBitmap);
                    photoView.setVisibility(View.VISIBLE);
                    emojiView.setVisibility(View.GONE);
                    applyCallPalette(extractedPalette, true, backdropView, archMarkView, avatarHaloView, typeView, nameView, emojiView, answerSlider, rejectSlider, messageBtn);
                });
            });
        }

        answerSlider.configure(CaduxSlidePillView.MODE_ANSWER, "Slide to answer", "Accept call");
        rejectSlider.configure(CaduxSlidePillView.MODE_REJECT, "Slide to reject", "Decline call");
        messageBtn.setEnabled(true);

        answerSlider.setOnSlideCompleteListener(() -> onActionSelected("accept", answerSlider, messageBtn, rejectSlider));
        rejectSlider.setOnSlideCompleteListener(() -> onActionSelected("reject", answerSlider, messageBtn, rejectSlider));
        messageBtn.setOnClickListener(v -> onActionSelected("message", answerSlider, messageBtn, rejectSlider));
    }

    private void applyCallPalette(
        CaduxCallPaletteExtractor.Palette palette,
        boolean animate,
        CaduxCallBackdropView backdropView,
        CaduxArchMarkView archMarkView,
        CaduxCallAvatarHaloView avatarHaloView,
        TextView typeView,
        TextView nameView,
        TextView emojiView,
        CaduxSlidePillView answerSlider,
        CaduxSlidePillView rejectSlider,
        ImageButton messageBtn
    ) {
        if (backdropView != null) {
            backdropView.setPalette(palette, animate);
        }
        if (archMarkView != null) {
            archMarkView.setArchColors(palette.archGradientStart, palette.archGradientEnd, palette.archPearlColor);
        }
        if (avatarHaloView != null) {
            avatarHaloView.setHaloColors(palette.avatarRingColor, palette.avatarGlowColor, palette.avatarGlowSoft, palette.bgBase);
        }
        nameView.setTextColor(palette.textPrimary);
        emojiView.setTextColor(palette.textPrimary);
        typeView.setTextColor(palette.textSecondary);

        GradientDrawable chipBg = new GradientDrawable();
        chipBg.setShape(GradientDrawable.RECTANGLE);
        chipBg.setCornerRadius(999f);
        chipBg.setColor(palette.messageBtnBg);
        chipBg.setStroke(Math.max(1, Math.round(getResources().getDisplayMetrics().density)), palette.messageBtnBorder);
        typeView.setBackground(chipBg);

        answerSlider.applyThemeColors(
            palette.answerTrackBg,
            palette.answerTrackBorder,
            palette.answerThumbBg,
            palette.answerThumbGlow,
            palette.answerThumbIcon,
            palette.answerLabelColor
        );
        rejectSlider.applyThemeColors(
            palette.rejectTrackBg,
            palette.rejectTrackBorder,
            palette.rejectThumbBg,
            0,
            palette.rejectThumbIcon,
            palette.rejectLabelColor
        );

        GradientDrawable msgBg = new GradientDrawable();
        msgBg.setShape(GradientDrawable.OVAL);
        msgBg.setColor(palette.messageBtnBg);
        msgBg.setStroke(Math.max(1, Math.round(getResources().getDisplayMetrics().density)), palette.messageBtnBorder);
        messageBtn.setBackground(msgBg);
        messageBtn.setColorFilter(palette.messageBtnIcon);

        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        controller.setAppearanceLightStatusBars(palette.isLight);
        controller.setAppearanceLightNavigationBars(palette.isLight);
    }

    private void onActionSelected(String action, View acceptControl, ImageButton messageBtn, View declineControl) {
        if (!actionTaken.compareAndSet(false, true)) {
            return;
        }
        if (acceptControl != null) acceptControl.setEnabled(false);
        if (messageBtn != null) messageBtn.setEnabled(false);
        if (declineControl != null) declineControl.setEnabled(false);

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
        CaduxCallCoordinator.launchMainWithCallAction(
            this,
            callId,
            conversationId,
            "accept",
            handoffToken,
            callerName,
            callerAvatarEmoji,
            callerAvatarUrl
        );
        finishCleanly();
    }

    private void dismissKeyguardThenLaunch(String action, String handoffToken) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            KeyguardManager km = getSystemService(KeyguardManager.class);
            if (km != null && km.isKeyguardLocked()) {
                km.requestDismissKeyguard(this, new KeyguardManager.KeyguardDismissCallback() {
                    @Override
                    public void onDismissSucceeded() {
                        CaduxCallCoordinator.launchMainWithCallAction(
                            IncomingCallActivity.this,
                            callId,
                            conversationId,
                            action,
                            handoffToken,
                            callerName,
                            callerAvatarEmoji,
                            callerAvatarUrl
                        );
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
        CaduxCallCoordinator.launchMainWithCallAction(
            this,
            callId,
            conversationId,
            action,
            handoffToken,
            callerName,
            callerAvatarEmoji,
            callerAvatarUrl
        );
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

    private static final class DownloadedAvatar {
        final Bitmap circularBitmap;
        final Bitmap squareBitmap;

        DownloadedAvatar(Bitmap circularBitmap, Bitmap squareBitmap) {
            this.circularBitmap = circularBitmap;
            this.squareBitmap = squareBitmap;
        }
    }

    private static DownloadedAvatar downloadCircularAvatar(String avatarUrl) {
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
                if (raw != squared) {
                    raw.recycle();
                }
                Bitmap output = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
                Canvas canvas = new Canvas(output);
                Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
                paint.setShader(new BitmapShader(squared, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP));
                float radius = size / 2f;
                canvas.drawCircle(radius, radius, radius, paint);
                return new DownloadedAvatar(output, squared);
            } finally {
                conn.disconnect();
            }
        } catch (Exception ignored) {
            return null;
        }
    }
}
