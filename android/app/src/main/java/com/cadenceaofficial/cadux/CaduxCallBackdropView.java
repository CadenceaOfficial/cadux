package com.cadenceaofficial.cadux;

import android.animation.ArgbEvaluator;
import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.LinearGradient;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.RadialGradient;
import android.graphics.Shader;
import android.util.AttributeSet;
import android.view.View;
import android.view.animation.AccelerateDecelerateInterpolator;

/**
 * Immersive atmospheric flowing-silk backdrop rendered with multi-layered gradients
 * derived dynamically from the peer's profile palette.
 */
public class CaduxCallBackdropView extends View {

    private final Paint basePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint silkPaintOne = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint silkPaintTwo = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint silkPaintThree = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint edgeGlowPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Matrix shaderMatrix = new Matrix();
    private final ArgbEvaluator argbEvaluator = new ArgbEvaluator();

    private CaduxCallPaletteExtractor.Palette palette = CaduxCallPaletteExtractor.fallbackForSeed("default");
    private CaduxCallPaletteExtractor.Palette activeColors = palette;
    private ValueAnimator transitionAnimator = null;
    private ValueAnimator driftAnimator = null;
    private float driftPhase = 0f;

    public CaduxCallBackdropView(Context context) {
        super(context);
    }

    public CaduxCallBackdropView(Context context, AttributeSet attrs) {
        super(context, attrs);
    }

    public CaduxCallBackdropView(Context context, AttributeSet attrs, int defStyleAttr) {
        super(context, attrs, defStyleAttr);
    }

    public void setPalette(CaduxCallPaletteExtractor.Palette nextPalette, boolean animate) {
        if (nextPalette == null) return;
        if (transitionAnimator != null) {
            transitionAnimator.cancel();
            transitionAnimator = null;
        }
        if (!animate || !ValueAnimator.areAnimatorsEnabled()) {
            palette = nextPalette;
            activeColors = nextPalette;
            rebuildShaders(getWidth(), getHeight());
            invalidate();
            return;
        }

        final CaduxCallPaletteExtractor.Palette start = activeColors;
        palette = nextPalette;
        transitionAnimator = ValueAnimator.ofFloat(0f, 1f);
        transitionAnimator.setDuration(420L);
        transitionAnimator.setInterpolator(new AccelerateDecelerateInterpolator());
        transitionAnimator.addUpdateListener(anim -> {
            float t = (float) anim.getAnimatedValue();
            activeColors = interpolatePalette(start, nextPalette, t);
            rebuildShaders(getWidth(), getHeight());
            invalidate();
        });
        transitionAnimator.start();
    }

    private CaduxCallPaletteExtractor.Palette interpolatePalette(
        CaduxCallPaletteExtractor.Palette from,
        CaduxCallPaletteExtractor.Palette to,
        float t
    ) {
        return new CaduxCallPaletteExtractor.Palette(
            t >= 0.5f ? to.isLight : from.isLight,
            to.dominantRgb,
            to.accentRgb,
            (int) argbEvaluator.evaluate(t, from.bgBase, to.bgBase),
            (int) argbEvaluator.evaluate(t, from.bgDeep, to.bgDeep),
            (int) argbEvaluator.evaluate(t, from.bgSilkPrimary, to.bgSilkPrimary),
            (int) argbEvaluator.evaluate(t, from.bgSilkSecondary, to.bgSilkSecondary),
            (int) argbEvaluator.evaluate(t, from.bgAmbientEdge, to.bgAmbientEdge),
            (int) argbEvaluator.evaluate(t, from.bgAmbientCorner, to.bgAmbientCorner),
            to.avatarRingColor,
            to.avatarGlowColor,
            to.avatarGlowSoft,
            to.textPrimary,
            to.textSecondary,
            to.archGradientStart,
            to.archGradientEnd,
            to.archPearlColor,
            to.answerTrackBg,
            to.answerTrackBorder,
            to.answerThumbBg,
            to.answerThumbGlow,
            to.answerThumbIcon,
            to.answerLabelColor,
            to.rejectTrackBg,
            to.rejectTrackBorder,
            to.rejectThumbBg,
            to.rejectThumbIcon,
            to.rejectLabelColor,
            to.messageBtnBg,
            to.messageBtnBorder,
            to.messageBtnIcon
        );
    }

    @Override
    protected void onAttachedToWindow() {
        super.onAttachedToWindow();
        startDriftIfEnabled();
    }

    @Override
    protected void onDetachedFromWindow() {
        if (driftAnimator != null) {
            driftAnimator.cancel();
            driftAnimator = null;
        }
        if (transitionAnimator != null) {
            transitionAnimator.cancel();
            transitionAnimator = null;
        }
        super.onDetachedFromWindow();
    }

    private void startDriftIfEnabled() {
        if (!ValueAnimator.areAnimatorsEnabled() || driftAnimator != null) {
            return;
        }
        driftAnimator = ValueAnimator.ofFloat(0f, 1f);
        driftAnimator.setDuration(14000L);
        driftAnimator.setRepeatMode(ValueAnimator.REVERSE);
        driftAnimator.setRepeatCount(ValueAnimator.INFINITE);
        driftAnimator.setInterpolator(new AccelerateDecelerateInterpolator());
        driftAnimator.addUpdateListener(anim -> {
            driftPhase = (float) anim.getAnimatedValue();
            invalidate();
        });
        driftAnimator.start();
    }

    @Override
    protected void onSizeChanged(int w, int h, int oldw, int oldh) {
        super.onSizeChanged(w, h, oldw, oldh);
        rebuildShaders(w, h);
    }

    private void rebuildShaders(int w, int h) {
        if (w <= 0 || h <= 0) return;
        basePaint.setShader(new LinearGradient(
            0f, 0f, w, h,
            new int[]{activeColors.bgDeep, activeColors.bgBase, activeColors.bgDeep},
            new float[]{0f, 0.52f, 1f},
            Shader.TileMode.CLAMP
        ));

        RadialGradient s1 = new RadialGradient(
            w * 0.88f, h * 0.14f, Math.max(w, h) * 0.72f,
            new int[]{activeColors.bgAmbientEdge, activeColors.bgSilkPrimary, 0x00000000},
            new float[]{0f, 0.45f, 1f},
            Shader.TileMode.CLAMP
        );
        silkPaintOne.setShader(s1);

        RadialGradient s2 = new RadialGradient(
            w * 0.24f, h * 0.48f, Math.max(w, h) * 0.68f,
            new int[]{activeColors.bgSilkSecondary, activeColors.bgSilkPrimary & 0x66FFFFFF, 0x00000000},
            new float[]{0f, 0.5f, 1f},
            Shader.TileMode.CLAMP
        );
        silkPaintTwo.setShader(s2);

        RadialGradient s3 = new RadialGradient(
            w * 0.84f, h * 0.86f, Math.max(w, h) * 0.78f,
            new int[]{activeColors.bgAmbientCorner, activeColors.bgSilkSecondary, 0x00000000},
            new float[]{0f, 0.48f, 1f},
            Shader.TileMode.CLAMP
        );
        silkPaintThree.setShader(s3);

        edgeGlowPaint.setShader(new RadialGradient(
            w * 0.12f, h * 0.72f, Math.max(w, h) * 0.6f,
            new int[]{activeColors.bgAmbientCorner, 0x00000000},
            new float[]{0f, 1f},
            Shader.TileMode.CLAMP
        ));
    }

    @Override
    protected void onDraw(Canvas canvas) {
        int w = getWidth();
        int h = getHeight();
        if (w <= 0 || h <= 0) return;

        canvas.drawRect(0f, 0f, w, h, basePaint);

        float dx = (driftPhase - 0.5f) * w * 0.045f;
        float dy = (driftPhase - 0.5f) * h * 0.03f;

        if (silkPaintOne.getShader() != null) {
            shaderMatrix.setTranslate(-dx, dy);
            silkPaintOne.getShader().setLocalMatrix(shaderMatrix);
            canvas.drawRect(0f, 0f, w, h, silkPaintOne);
        }
        if (silkPaintTwo.getShader() != null) {
            shaderMatrix.setTranslate(dx, -dy);
            silkPaintTwo.getShader().setLocalMatrix(shaderMatrix);
            canvas.drawRect(0f, 0f, w, h, silkPaintTwo);
        }
        if (silkPaintThree.getShader() != null) {
            shaderMatrix.setTranslate(-dx * 0.7f, -dy * 0.6f);
            silkPaintThree.getShader().setLocalMatrix(shaderMatrix);
            canvas.drawRect(0f, 0f, w, h, silkPaintThree);
        }
        canvas.drawRect(0f, 0f, w, h, edgeGlowPaint);
    }
}
