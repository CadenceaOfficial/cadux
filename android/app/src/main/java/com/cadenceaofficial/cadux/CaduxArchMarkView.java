package com.cadenceaofficial.cadux;

import android.content.Context;
import android.graphics.Canvas;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RectF;
import android.graphics.Shader;
import android.util.AttributeSet;
import android.view.View;

/**
 * Vector Cadux arch emblem (semi-ring + two pearls, without wordmark) for call screens.
 */
public class CaduxArchMarkView extends View {

    private final Paint archPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint pearlPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Path archPath = new Path();
    private final RectF outerRect = new RectF();
    private final RectF innerRect = new RectF();

    private int startColor = 0xD8A86C36;
    private int endColor = 0xE8F3B868;
    private int pearlColor = 0xF5FFFFFF;

    public CaduxArchMarkView(Context context) {
        super(context);
    }

    public CaduxArchMarkView(Context context, AttributeSet attrs) {
        super(context, attrs);
    }

    public CaduxArchMarkView(Context context, AttributeSet attrs, int defStyleAttr) {
        super(context, attrs, defStyleAttr);
    }

    public void setArchColors(int gradientStart, int gradientEnd, int pearl) {
        this.startColor = gradientStart;
        this.endColor = gradientEnd;
        this.pearlColor = pearl;
        rebuildShader(getWidth(), getHeight());
        invalidate();
    }

    @Override
    protected void onSizeChanged(int w, int h, int oldw, int oldh) {
        super.onSizeChanged(w, h, oldw, oldh);
        rebuildPath(w, h);
        rebuildShader(w, h);
    }

    private void rebuildPath(int w, int h) {
        archPath.reset();
        if (w <= 0 || h <= 0) return;
        float sx = w / 226f;
        float sy = h / 114f;
        float scale = Math.min(sx, sy);
        float dx = (w - 226f * scale) * 0.5f;
        float dy = (h - 114f * scale) * 0.5f;

        float cx = dx + 113f * scale;
        float cy = dy + 113f * scale;
        float outerR = 113f * scale;
        float innerR = 50f * scale;

        outerRect.set(cx - outerR, cy - outerR, cx + outerR, cy + outerR);
        innerRect.set(cx - innerR, cy - innerR, cx + innerR, cy + innerR);

        archPath.moveTo(cx - outerR, cy);
        archPath.arcTo(outerRect, 180f, 180f, false);
        archPath.lineTo(cx + innerR, cy);
        archPath.arcTo(innerRect, 0f, -180f, false);
        archPath.close();
    }

    private void rebuildShader(int w, int h) {
        if (w <= 0 || h <= 0) return;
        archPaint.setShader(new LinearGradient(
            0f, h * 0.3f, w, h * 0.85f,
            startColor,
            endColor,
            Shader.TileMode.CLAMP
        ));
    }

    @Override
    protected void onDraw(Canvas canvas) {
        int w = getWidth();
        int h = getHeight();
        if (w <= 0 || h <= 0) return;

        canvas.drawPath(archPath, archPaint);

        float scale = Math.min(w / 226f, h / 114f);
        float dx = (w - 226f * scale) * 0.5f;
        float dy = (h - 114f * scale) * 0.5f;
        pearlPaint.setColor(pearlColor);
        canvas.drawCircle(dx + 33f * scale, dy + 80.5f * scale, 10f * scale, pearlPaint);
        canvas.drawCircle(dx + 162.5f * scale, dy + 41.5f * scale, 10f * scale, pearlPaint);
    }
}
