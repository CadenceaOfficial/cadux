package com.cadenceaofficial.cadux;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RadialGradient;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.Typeface;
import android.util.AttributeSet;
import android.view.HapticFeedbackConstants;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewConfiguration;
import android.view.ViewParent;
import android.view.animation.OvershootInterpolator;

/**
 * Interactive glassmorphism pill slider for Slide to answer / Slide to reject.
 * Requires dragging >= 72% across the track to avoid accidental single taps while
 * preserving TalkBack / Switch Access click accessibility and single-execution locking.
 */
public class CaduxSlidePillView extends View {

    public static final int MODE_ANSWER = 0;
    public static final int MODE_REJECT = 1;

    public interface OnSlideCompleteListener {
        void onSlideComplete();
    }

    private static final float TRIGGER_PROGRESS = 0.72f;
    private static final float MAX_PILL_WIDTH_DP = 326f;
    private static final float CANVAS_GLOW_PAD_DP = 4f;

    private final Paint trackBgPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint trackBorderPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint trackSheenPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint thumbGlowPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint thumbPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint thumbRimPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint arrowPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint textPaint = new Paint(Paint.ANTI_ALIAS_FLAG);

    private final RectF trackRect = new RectF();
    private final Path arrowPath = new Path();

    private int mode = MODE_ANSWER;
    private String label = "Slide to answer";
    private int trackBgColor = 0x3DF5A824;
    private int trackBorderColor = 0x60FFE29A;
    private int thumbBgColor = 0xFFFFAB18;
    private int thumbGlowColor = 0xAAFFAE24;
    private int thumbIconColor = 0xFFFFFFFF;
    private int labelColor = 0xF5FFFFFF;

    private float progress = 0f;
    private boolean dragging = false;
    private boolean triggered = false;
    private float startX = 0f;
    private int touchSlopPx;
    private ValueAnimator resetAnimator = null;
    private OnSlideCompleteListener listener = null;

    public CaduxSlidePillView(Context context) {
        super(context);
        init(context);
    }

    public CaduxSlidePillView(Context context, AttributeSet attrs) {
        super(context, attrs);
        init(context);
    }

    public CaduxSlidePillView(Context context, AttributeSet attrs, int defStyleAttr) {
        super(context, attrs, defStyleAttr);
        init(context);
    }

    private void init(Context context) {
        touchSlopPx = ViewConfiguration.get(context).getScaledTouchSlop();
        setClickable(true);
        setFocusable(true);

        trackBorderPaint.setStyle(Paint.Style.STROKE);
        trackBorderPaint.setStrokeWidth(dp(1.2f));

        thumbRimPaint.setStyle(Paint.Style.STROKE);
        thumbRimPaint.setStrokeWidth(dp(1f));
        thumbRimPaint.setColor(0x55FFFFFF);

        arrowPaint.setStyle(Paint.Style.STROKE);
        arrowPaint.setStrokeCap(Paint.Cap.ROUND);
        arrowPaint.setStrokeJoin(Paint.Join.ROUND);
        arrowPaint.setStrokeWidth(dp(2.4f));

        textPaint.setTextAlign(Paint.Align.CENTER);
        textPaint.setTextSize(sp(15.5f));
        textPaint.setTypeface(Typeface.create(Typeface.SANS_SERIF, Typeface.NORMAL));
    }

    public void configure(int mode, String label, String accessibilityLabel) {
        this.mode = mode;
        this.label = label != null ? label : "";
        setContentDescription(accessibilityLabel);
        resetState();
        invalidate();
    }

    public void applyThemeColors(
        int trackBg,
        int trackBorder,
        int thumbBg,
        int thumbGlow,
        int thumbIcon,
        int textColor
    ) {
        this.trackBgColor = trackBg;
        this.trackBorderColor = trackBorder;
        this.thumbBgColor = thumbBg;
        this.thumbGlowColor = thumbGlow;
        this.thumbIconColor = thumbIcon;
        this.labelColor = textColor;
        invalidate();
    }

    public void setOnSlideCompleteListener(OnSlideCompleteListener listener) {
        this.listener = listener;
    }

    public void resetState() {
        if (resetAnimator != null) {
            resetAnimator.cancel();
            resetAnimator = null;
        }
        dragging = false;
        triggered = false;
        progress = 0f;
        setEnabled(true);
        invalidate();
    }

    @Override
    public boolean performClick() {
        // Real finger taps come through onTouchEvent -> ignored unless dragged.
        // Accessibility services (TalkBack / Switch Access) invoke performClick directly.
        if (!dragging && isEnabled() && !triggered) {
            super.performClick();
            completeSlide();
            return true;
        }
        return false;
    }

    @Override
    protected void onMeasure(int widthMeasureSpec, int heightMeasureSpec) {
        int maxAllowedW = Math.round(dp(MAX_PILL_WIDTH_DP));
        int widthMode = MeasureSpec.getMode(widthMeasureSpec);
        int widthSize = MeasureSpec.getSize(widthMeasureSpec);
        int measuredW = widthMode == MeasureSpec.UNSPECIFIED ? maxAllowedW : Math.min(widthSize, maxAllowedW);
        int defaultH = Math.round(dp(72f));
        int measuredH = resolveSize(defaultH, heightMeasureSpec);
        setMeasuredDimension(measuredW, measuredH);
    }

    @Override
    public boolean onTouchEvent(MotionEvent event) {
        if (!isEnabled() || triggered) {
            return false;
        }
        float canvasPad = Math.min(dp(CANVAS_GLOW_PAD_DP), getHeight() * 0.1f);
        float pillH = Math.max(dp(44f), getHeight() - canvasPad * 2f);
        float pad = dp(5f);
        float thumbDia = Math.max(dp(40f), pillH - pad * 2f);
        float maxTravel = Math.max(1f, getWidth() - canvasPad * 2f - thumbDia - pad * 2f);

        switch (event.getActionMasked()) {
            case MotionEvent.ACTION_DOWN: {
                if (resetAnimator != null) {
                    resetAnimator.cancel();
                    resetAnimator = null;
                }
                // Only grab gesture when touch begins inside the left half/thumb zone so stray edge grazes don't jump
                if (event.getX() > canvasPad + thumbDia + pad * 5f) {
                    return false;
                }
                ViewParent parent = getParent();
                if (parent != null) {
                    parent.requestDisallowInterceptTouchEvent(true);
                }
                startX = event.getX();
                dragging = true;
                progress = 0f;
                invalidate();
                return true;
            }
            case MotionEvent.ACTION_MOVE: {
                if (!dragging) return false;
                float rawDelta = Math.max(0f, event.getX() - startX);
                progress = rawDelta < touchSlopPx * 0.5f ? 0f : Math.min(1f, rawDelta / maxTravel);
                invalidate();
                return true;
            }
            case MotionEvent.ACTION_UP: {
                if (!dragging) return false;
                dragging = false;
                if (progress >= TRIGGER_PROGRESS) {
                    completeSlide();
                } else {
                    springBack();
                }
                return true;
            }
            case MotionEvent.ACTION_CANCEL: {
                if (!dragging) return false;
                dragging = false;
                springBack();
                return true;
            }
            default:
                return super.onTouchEvent(event);
        }
    }

    private void completeSlide() {
        if (triggered) return;
        triggered = true;
        performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
        if (resetAnimator != null) {
            resetAnimator.cancel();
        }
        if (ValueAnimator.areAnimatorsEnabled()) {
            ValueAnimator settle = ValueAnimator.ofFloat(progress, 1f);
            settle.setDuration(110L);
            settle.addUpdateListener(anim -> {
                progress = (float) anim.getAnimatedValue();
                invalidate();
            });
            resetAnimator = settle;
            settle.start();
        } else {
            progress = 1f;
            invalidate();
        }
        if (listener != null) {
            listener.onSlideComplete();
        }
    }

    private void springBack() {
        if (progress <= 0.001f) {
            progress = 0f;
            invalidate();
            return;
        }
        if (!ValueAnimator.areAnimatorsEnabled()) {
            progress = 0f;
            invalidate();
            return;
        }
        if (resetAnimator != null) {
            resetAnimator.cancel();
        }
        ValueAnimator anim = ValueAnimator.ofFloat(progress, 0f);
        anim.setDuration(300L);
        anim.setInterpolator(new OvershootInterpolator(1.05f));
        anim.addUpdateListener(valueAnimator -> {
            progress = Math.max(0f, (float) valueAnimator.getAnimatedValue());
            invalidate();
        });
        resetAnimator = anim;
        anim.start();
    }

    @Override
    protected void onDraw(Canvas canvas) {
        int w = getWidth();
        int h = getHeight();
        if (w <= 0 || h <= 0) return;

        // Inset the pill rect so border strokes and subtle thumb glow stay safely within canvas bounds
        // and never get shaved flat at top/bottom/side edges on narrow displays.
        float canvasPad = Math.min(dp(CANVAS_GLOW_PAD_DP), Math.min(w, h) * 0.12f);
        trackRect.set(canvasPad, canvasPad, w - canvasPad, h - canvasPad);
        float pillW = trackRect.width();
        float pillH = trackRect.height();
        float radius = pillH * 0.5f;

        trackBgPaint.setColor(trackBgColor);
        canvas.drawRoundRect(trackRect, radius, radius, trackBgPaint);

        float pad = dp(5f);
        float thumbDia = Math.max(dp(40f), pillH - pad * 2f);
        float thumbRadius = thumbDia * 0.5f;
        float maxTravel = Math.max(0f, pillW - thumbDia - pad * 2f);
        float cx = trackRect.left + pad + thumbRadius + progress * maxTravel;
        float cy = trackRect.centerY();

        if (thumbGlowColor != 0) {
            trackSheenPaint.setShader(new RadialGradient(
                cx, cy, thumbDia * (1.25f + progress * 0.65f),
                new int[]{scaleAlpha(thumbGlowColor, 0.35f + progress * 0.45f), 0x00000000},
                new float[]{0f, 1f},
                Shader.TileMode.CLAMP
            ));
            canvas.save();
            Path clip = new Path();
            clip.addRoundRect(trackRect, radius, radius, Path.Direction.CW);
            canvas.clipPath(clip);
            canvas.drawRoundRect(trackRect, radius, radius, trackSheenPaint);
            canvas.restore();
        }

        trackBorderPaint.setColor(trackBorderColor);
        canvas.drawRoundRect(trackRect, radius, radius, trackBorderPaint);

        // Label centered cleanly inside open track area
        float textAlpha = Math.max(0.22f, 1f - progress * 0.78f);
        textPaint.setColor(scaleAlpha(labelColor, textAlpha));
        Paint.FontMetrics fm = textPaint.getFontMetrics();
        float textY = cy - (fm.ascent + fm.descent) * 0.5f;
        float labelX = trackRect.left + (pillW + thumbDia * 0.5f) * 0.5f;
        canvas.drawText(label, labelX, textY, textPaint);

        // Soft glow behind thumb kept strictly within canvas height/width bounds so edges stay rounded
        if (thumbGlowColor != 0) {
            float maxEdgeGlow = Math.min(cy, h - cy);
            float glowR = Math.min(maxEdgeGlow, thumbRadius * (dragging ? 1.38f : 1.28f));
            thumbGlowPaint.setShader(new RadialGradient(
                cx, cy, glowR,
                new int[]{scaleAlpha(thumbGlowColor, mode == MODE_ANSWER ? 0.70f : 0.35f), 0x00000000},
                new float[]{0.2f, 1f},
                Shader.TileMode.CLAMP
            ));
            canvas.drawCircle(cx, cy, glowR, thumbGlowPaint);
        }

        float drawnR = thumbRadius * (dragging ? 1.04f : 1.0f);
        thumbPaint.setColor(thumbBgColor);
        canvas.drawCircle(cx, cy, drawnR, thumbPaint);
        canvas.drawCircle(cx, cy, drawnR - 0.5f, thumbRimPaint);

        // Upward or downward arrow vector inside thumb
        arrowPaint.setColor(thumbIconColor);
        float arm = drawnR * 0.33f;
        float head = drawnR * 0.24f;
        arrowPath.reset();
        if (mode == MODE_ANSWER) {
            arrowPath.moveTo(cx, cy + arm);
            arrowPath.lineTo(cx, cy - arm);
            arrowPath.moveTo(cx - head, cy - arm + head);
            arrowPath.lineTo(cx, cy - arm);
            arrowPath.lineTo(cx + head, cy - arm + head);
        } else {
            arrowPath.moveTo(cx, cy - arm);
            arrowPath.lineTo(cx, cy + arm);
            arrowPath.moveTo(cx - head, cy + arm - head);
            arrowPath.lineTo(cx, cy + arm);
            arrowPath.lineTo(cx + head, cy + arm - head);
        }
        canvas.drawPath(arrowPath, arrowPaint);
    }

    private int scaleAlpha(int argb, float factor) {
        int baseAlpha = (argb >>> 24) & 0xFF;
        int scaled = Math.max(0, Math.min(255, Math.round(baseAlpha * factor)));
        return (scaled << 24) | (argb & 0x00FFFFFF);
    }

    private float dp(float value) {
        return value * getResources().getDisplayMetrics().density;
    }

    private float sp(float value) {
        return value * getResources().getDisplayMetrics().scaledDensity;
    }
}
