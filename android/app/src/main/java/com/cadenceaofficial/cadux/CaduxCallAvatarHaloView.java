package com.cadenceaofficial.cadux;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.RadialGradient;
import android.graphics.Shader;
import android.util.AttributeSet;
import android.view.View;

/**
 * Soft glowing perimeter ring & halo painted behind the peer's circular call avatar.
 */
public class CaduxCallAvatarHaloView extends View {

    private final Paint haloPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint ringPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint fillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);

    private int ringColor = 0xEBFFE8AE;
    private int glowColor = 0xC6FFC23A;
    private int glowSoftColor = 0x70FFAE24;
    private int fillColor = 0xFF281D12;

    public CaduxCallAvatarHaloView(Context context) {
        super(context);
        init();
    }

    public CaduxCallAvatarHaloView(Context context, AttributeSet attrs) {
        super(context, attrs);
        init();
    }

    public CaduxCallAvatarHaloView(Context context, AttributeSet attrs, int defStyleAttr) {
        super(context, attrs, defStyleAttr);
        init();
    }

    private void init() {
        ringPaint.setStyle(Paint.Style.STROKE);
        ringPaint.setStrokeWidth(dp(2.2f));
    }

    public void setHaloColors(int ringColor, int glowColor, int glowSoftColor, int fillColor) {
        this.ringColor = ringColor;
        this.glowColor = glowColor;
        this.glowSoftColor = glowSoftColor;
        this.fillColor = fillColor;
        rebuildHaloShader(getWidth(), getHeight());
        invalidate();
    }

    @Override
    protected void onSizeChanged(int w, int h, int oldw, int oldh) {
        super.onSizeChanged(w, h, oldw, oldh);
        rebuildHaloShader(w, h);
    }

    private void rebuildHaloShader(int w, int h) {
        if (w <= 0 || h <= 0) return;
        float cx = w * 0.5f;
        float cy = h * 0.5f;
        float maxR = Math.max(1f, Math.min(w, h) * 0.5f - dp(1f));
        haloPaint.setShader(new RadialGradient(
            cx, cy, maxR,
            new int[]{glowColor, glowSoftColor, 0x00000000},
            new float[]{0.54f, 0.76f, 0.96f},
            Shader.TileMode.CLAMP
        ));
    }

    @Override
    protected void onDraw(Canvas canvas) {
        int w = getWidth();
        int h = getHeight();
        if (w <= 0 || h <= 0) return;

        float cx = w * 0.5f;
        float cy = h * 0.5f;
        float fullR = Math.max(1f, Math.min(w, h) * 0.5f - dp(1f));
        float innerAvatarR = fullR * 0.79f;

        canvas.drawCircle(cx, cy, fullR, haloPaint);

        fillPaint.setColor(fillColor);
        canvas.drawCircle(cx, cy, innerAvatarR, fillPaint);

        ringPaint.setColor(ringColor);
        canvas.drawCircle(cx, cy, innerAvatarR, ringPaint);
    }

    private float dp(float value) {
        return value * getResources().getDisplayMetrics().density;
    }
}
