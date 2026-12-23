package com.cadenceaofficial.cadux;

import android.graphics.Bitmap;

/**
 * Extracts a cohesive atmospheric call palette from a peer's profile bitmap or fallback seed,
 * supporting dark, light, colorful, black-and-white, and missing avatars without flat washes.
 */
public final class CaduxCallPaletteExtractor {

    private CaduxCallPaletteExtractor() {
    }

    public static final class Palette {
        public final boolean isLight;
        public final int dominantRgb;
        public final int accentRgb;
        public final int bgBase;
        public final int bgDeep;
        public final int bgSilkPrimary;
        public final int bgSilkSecondary;
        public final int bgAmbientEdge;
        public final int bgAmbientCorner;
        public final int avatarRingColor;
        public final int avatarGlowColor;
        public final int avatarGlowSoft;
        public final int textPrimary;
        public final int textSecondary;
        public final int archGradientStart;
        public final int archGradientEnd;
        public final int archPearlColor;
        public final int answerTrackBg;
        public final int answerTrackBorder;
        public final int answerThumbBg;
        public final int answerThumbGlow;
        public final int answerThumbIcon;
        public final int answerLabelColor;
        public final int rejectTrackBg;
        public final int rejectTrackBorder;
        public final int rejectThumbBg;
        public final int rejectThumbIcon;
        public final int rejectLabelColor;
        public final int messageBtnBg;
        public final int messageBtnBorder;
        public final int messageBtnIcon;

        Palette(
            boolean isLight,
            int dominantRgb,
            int accentRgb,
            int bgBase,
            int bgDeep,
            int bgSilkPrimary,
            int bgSilkSecondary,
            int bgAmbientEdge,
            int bgAmbientCorner,
            int avatarRingColor,
            int avatarGlowColor,
            int avatarGlowSoft,
            int textPrimary,
            int textSecondary,
            int archGradientStart,
            int archGradientEnd,
            int archPearlColor,
            int answerTrackBg,
            int answerTrackBorder,
            int answerThumbBg,
            int answerThumbGlow,
            int answerThumbIcon,
            int answerLabelColor,
            int rejectTrackBg,
            int rejectTrackBorder,
            int rejectThumbBg,
            int rejectThumbIcon,
            int rejectLabelColor,
            int messageBtnBg,
            int messageBtnBorder,
            int messageBtnIcon
        ) {
            this.isLight = isLight;
            this.dominantRgb = dominantRgb;
            this.accentRgb = accentRgb;
            this.bgBase = bgBase;
            this.bgDeep = bgDeep;
            this.bgSilkPrimary = bgSilkPrimary;
            this.bgSilkSecondary = bgSilkSecondary;
            this.bgAmbientEdge = bgAmbientEdge;
            this.bgAmbientCorner = bgAmbientCorner;
            this.avatarRingColor = avatarRingColor;
            this.avatarGlowColor = avatarGlowColor;
            this.avatarGlowSoft = avatarGlowSoft;
            this.textPrimary = textPrimary;
            this.textSecondary = textSecondary;
            this.archGradientStart = archGradientStart;
            this.archGradientEnd = archGradientEnd;
            this.archPearlColor = archPearlColor;
            this.answerTrackBg = answerTrackBg;
            this.answerTrackBorder = answerTrackBorder;
            this.answerThumbBg = answerThumbBg;
            this.answerThumbGlow = answerThumbGlow;
            this.answerThumbIcon = answerThumbIcon;
            this.answerLabelColor = answerLabelColor;
            this.rejectTrackBg = rejectTrackBg;
            this.rejectTrackBorder = rejectTrackBorder;
            this.rejectThumbBg = rejectThumbBg;
            this.rejectThumbIcon = rejectThumbIcon;
            this.rejectLabelColor = rejectLabelColor;
            this.messageBtnBg = messageBtnBg;
            this.messageBtnBorder = messageBtnBorder;
            this.messageBtnIcon = messageBtnIcon;
        }
    }

    private static final int[] FALLBACK_SEEDS = new int[]{
        0xFFC48426, // Warm amber-gold
        0xFFC64E7A, // Rose silk
        0xFF3476CC, // Deep azure
        0xFF389276, // Emerald teal
        0xFF805CC2, // Soft plum
        0xFFBA5C40, // Terracotta coral
    };

    private static final class Bucket {
        double weight = 0.0;
        double chromaWeight = 0.0;
        double rSum = 0.0;
        double gSum = 0.0;
        double bSum = 0.0;
    }

    public static Palette extractFromBitmap(Bitmap bitmap, String seedKey) {
        if (bitmap == null || bitmap.getWidth() <= 0 || bitmap.getHeight() <= 0) {
            return fallbackForSeed(seedKey);
        }
        int targetSize = 36;
        Bitmap scaled = Bitmap.createScaledBitmap(bitmap, targetSize, targetSize, true);
        int[] pixels = new int[targetSize * targetSize];
        scaled.getPixels(pixels, 0, targetSize, 0, 0, targetSize, targetSize);
        if (scaled != bitmap) {
            scaled.recycle();
        }
        return extractFromArgbPixels(pixels, targetSize, targetSize, seedKey);
    }

    public static Palette extractFromArgbPixels(int[] argbPixels, int width, int height, String seedKey) {
        if (argbPixels == null || argbPixels.length == 0 || width <= 0 || height <= 0) {
            return fallbackForSeed(seedKey);
        }

        int total = Math.min(argbPixels.length, width * height);
        Bucket[] buckets = new Bucket[512];
        int opaqueCount = 0;
        int chromaticCount = 0;
        double lumSum = 0.0;
        double satSum = 0.0;
        long rTotal = 0;
        long gTotal = 0;
        long bTotal = 0;

        for (int idx = 0; idx < total; idx++) {
            int argb = argbPixels[idx];
            int a = (argb >>> 24) & 0xFF;
            if (a < 40) {
                continue;
            }
            int r = (argb >>> 16) & 0xFF;
            int g = (argb >>> 8) & 0xFF;
            int b = argb & 0xFF;

            int x = idx % width;
            int y = idx / width;
            double nx = width > 1 ? Math.abs((x / (double) (width - 1)) * 2.0 - 1.0) : 0.0;
            double ny = height > 1 ? Math.abs((y / (double) (height - 1)) * 2.0 - 1.0) : 0.0;
            double radialDist = Math.hypot(nx, ny);
            double spatialWeight = radialDist <= 0.7 ? 1.35 : 0.85;

            double[] hsl = rgbToHsl(r, g, b);
            double chroma = rgbChroma(r, g, b);
            double lum = relativeLuminance(r, g, b);

            opaqueCount++;
            if (chroma >= 0.14 && lum >= 0.03 && lum <= 0.90) {
                chromaticCount++;
            }
            lumSum += lum;
            satSum += chroma;
            rTotal += r;
            gTotal += g;
            bTotal += b;

            int bucketId = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
            double chromaBoost = (chroma >= 0.14 && hsl[2] > 0.10 && hsl[2] < 0.90)
                ? (1.5 + chroma * 4.2 + hsl[1] * 1.4)
                : 0.45;
            Bucket existing = buckets[bucketId];
            if (existing == null) {
                existing = new Bucket();
                buckets[bucketId] = existing;
            }
            existing.weight += spatialWeight;
            existing.chromaWeight += spatialWeight * chromaBoost;
            existing.rSum += r * spatialWeight;
            existing.gSum += g * spatialWeight;
            existing.bSum += b * spatialWeight;
        }

        if (opaqueCount == 0) {
            return fallbackForSeed(seedKey);
        }

        double avgLum = lumSum / opaqueCount;
        double avgChroma = satSum / opaqueCount;
        double chromaticRatio = chromaticCount / (double) opaqueCount;
        int avgRgb = packRgb(
            clampByte(rTotal / (double) opaqueCount),
            clampByte(gTotal / (double) opaqueCount),
            clampByte(bTotal / (double) opaqueCount)
        );

        if (chromaticRatio < 0.08 && avgLum > 0.72 && avgChroma < 0.16) {
            return buildPaletteFromColors(avgRgb, avgRgb, "white");
        }
        if (chromaticRatio < 0.08 && avgLum < 0.055 && avgChroma < 0.14) {
            return buildPaletteFromColors(avgRgb, avgRgb, "black");
        }
        if (chromaticRatio < 0.06 && avgChroma < 0.075) {
            return buildPaletteFromColors(avgRgb, avgRgb, "grayscale");
        }

        Bucket bestChromatic = null;
        Bucket bestChroma = null;
        Bucket bestArea = null;
        for (Bucket bucket : buckets) {
            if (bucket == null) continue;
            if (chromaticRatio >= 0.08) {
                int br = clampByte(bucket.rSum / bucket.weight);
                int bg = clampByte(bucket.gSum / bucket.weight);
                int bb = clampByte(bucket.bSum / bucket.weight);
                double blum = relativeLuminance(br, bg, bb);
                if (rgbChroma(br, bg, bb) >= 0.12 && blum >= 0.03 && blum <= 0.92) {
                    if (bestChromatic == null || bucket.chromaWeight > bestChromatic.chromaWeight) {
                        bestChromatic = bucket;
                    }
                }
            }
            if (bestChroma == null || bucket.chromaWeight > bestChroma.chromaWeight) {
                bestChroma = bucket;
            }
            if (bestArea == null || bucket.weight > bestArea.weight) {
                bestArea = bucket;
            }
        }
        Bucket primaryBucket = bestChromatic != null ? bestChromatic : (bestChroma != null ? bestChroma : bestArea);
        if (primaryBucket == null) {
            return fallbackForSeed(seedKey);
        }

        int dominant = packRgb(
            clampByte(primaryBucket.rSum / primaryBucket.weight),
            clampByte(primaryBucket.gSum / primaryBucket.weight),
            clampByte(primaryBucket.bSum / primaryBucket.weight)
        );
        double[] domHsl = rgbToHsl((dominant >> 16) & 0xFF, (dominant >> 8) & 0xFF, dominant & 0xFF);

        Bucket accentBucket = null;
        for (Bucket candidate : buckets) {
            if (candidate == null) continue;
            int candRgb = packRgb(
                clampByte(candidate.rSum / candidate.weight),
                clampByte(candidate.gSum / candidate.weight),
                clampByte(candidate.bSum / candidate.weight)
            );
            double[] candHsl = rgbToHsl((candRgb >> 16) & 0xFF, (candRgb >> 8) & 0xFF, candRgb & 0xFF);
            double hueDiff = Math.min(Math.abs(candHsl[0] - domHsl[0]), 360.0 - Math.abs(candHsl[0] - domHsl[0]));
            if ((hueDiff >= 14.0 || Math.abs(candHsl[2] - domHsl[2]) >= 0.14) && candHsl[1] >= 0.2) {
                if (accentBucket == null || candidate.chromaWeight > accentBucket.chromaWeight) {
                    accentBucket = candidate;
                }
            }
        }
        if (accentBucket == null) {
            accentBucket = primaryBucket;
        }
        int accent = packRgb(
            clampByte(accentBucket.rSum / accentBucket.weight),
            clampByte(accentBucket.gSum / accentBucket.weight),
            clampByte(accentBucket.bSum / accentBucket.weight)
        );

        return buildPaletteFromColors(dominant, accent, null);
    }

    public static Palette fallbackForSeed(String seedKey) {
        if (seedKey == null || seedKey.isEmpty() || "default".equals(seedKey) || "deleted".equals(seedKey)) {
            return buildPaletteFromColors(0xFF2C3038, 0xFF9CA4B2, "grayscale");
        }
        int hash = 0x811c9dc5;
        for (int i = 0; i < seedKey.length(); i++) {
            hash ^= seedKey.charAt(i);
            hash *= 0x01000193;
        }
        int picked = FALLBACK_SEEDS[Math.abs(hash) % FALLBACK_SEEDS.length];
        return buildPaletteFromColors(picked, picked, null);
    }

    public static Palette buildPaletteFromColors(int dominantRgb, int secondaryRgb, String forceNeutralMode) {
        int dr = (dominantRgb >> 16) & 0xFF;
        int dg = (dominantRgb >> 8) & 0xFF;
        int db = dominantRgb & 0xFF;
        int sr = (secondaryRgb >> 16) & 0xFF;
        int sg = (secondaryRgb >> 8) & 0xFF;
        int sb = secondaryRgb & 0xFF;

        double[] domHsl = rgbToHsl(dr, dg, db);
        double[] secHsl = rgbToHsl(sr, sg, sb);
        double domChroma = rgbChroma(dr, dg, db);
        double secChroma = rgbChroma(sr, sg, sb);
        double domLum = relativeLuminance(dr, dg, db);

        boolean isGrayscale = forceNeutralMode != null || (domChroma < 0.08 && secChroma < 0.1);
        boolean isVeryLight = "white".equals(forceNeutralMode)
            || (forceNeutralMode == null && domLum > 0.64 && domHsl[2] > 0.78 && domChroma < 0.18);
        boolean isVeryDark = "black".equals(forceNeutralMode)
            || (!isVeryLight && domLum < 0.055 && domChroma < 0.14);

        if (isVeryLight) {
            double subtleHue = domChroma > 0.04 ? domHsl[0] : (secChroma > 0.06 ? secHsl[0] : 216.0);
            double subtleSat = Math.min(0.18, Math.max(0.03, domChroma * 0.6));
            int base = hslToRgb(subtleHue, subtleSat, 0.92);
            int deep = hslToRgb(subtleHue, Math.min(0.22, subtleSat + 0.04), 0.81);
            int silk1 = withAlpha(hslToRgb(subtleHue, subtleSat * 0.5, 0.985), 0.88);
            int silk2 = withAlpha(hslToRgb((subtleHue + 18.0) % 360.0, subtleSat + 0.06, 0.87), 0.76);
            int edgeRgb = hslToRgb(subtleHue, Math.min(0.28, subtleSat + 0.08), 0.74);
            int accentRgb = domChroma > 0.12
                ? hslToRgb(domHsl[0], Math.min(0.75, Math.max(0.42, domHsl[1])), 0.42)
                : 0xFF1D232E;
            int thumbRgb = domChroma > 0.14
                ? hslToRgb(domHsl[0], Math.min(0.78, domHsl[1] + 0.12), 0.46)
                : 0xFF141820;

            return new Palette(
                true,
                dominantRgb & 0x00FFFFFF,
                accentRgb,
                withAlpha(base, 1.0),
                withAlpha(deep, 1.0),
                silk1,
                silk2,
                withAlpha(edgeRgb, 0.62),
                silk1,
                0xF5FFFFFF,
                withAlpha(accentRgb, 0.36),
                withAlpha(edgeRgb, 0.46),
                0xFF14171C,
                0xB814171C,
                withAlpha(hslToRgb(subtleHue, subtleSat + 0.08, 0.34), 1.0),
                withAlpha(hslToRgb(subtleHue, subtleSat + 0.05, 0.62), 1.0),
                0xFFFFFFFF,
                0x18141820,
                0x30141820,
                withAlpha(thumbRgb, 1.0),
                withAlpha(thumbRgb, 0.38),
                0xFFFFFFFF,
                0xDC14171C,
                0x12141820,
                0x28141820,
                0xD6FFFFFF,
                0xFF1F242D,
                0xC814171C,
                0x18141820,
                0x2C141820,
                0xFF1A1F27
            );
        }

        if (isVeryDark || isGrayscale) {
            double slateHue = domHsl[1] > 0.04 ? domHsl[0] : 220.0;
            double slateSat = isVeryDark ? 0.07 : 0.05;
            double baseL = isVeryDark ? 0.065 : Math.max(0.11, Math.min(0.22, domHsl[2] * 0.45));
            int deep = hslToRgb(slateHue, slateSat, Math.max(0.025, baseL - 0.04));
            int base = hslToRgb(slateHue, slateSat, baseL);
            int silk1 = hslToRgb(slateHue, slateSat, Math.min(0.42, baseL + 0.24));
            int silk2 = hslToRgb(slateHue, slateSat, Math.min(0.28, baseL + 0.13));
            int edge = hslToRgb(slateHue, slateSat, Math.min(0.56, baseL + 0.34));
            int silverAccent = hslToRgb(slateHue, slateSat, isVeryDark ? 0.76 : 0.82);

            return new Palette(
                false,
                dominantRgb & 0x00FFFFFF,
                silverAccent,
                withAlpha(base, 1.0),
                withAlpha(deep, 1.0),
                withAlpha(silk1, 0.72),
                withAlpha(silk2, 0.80),
                withAlpha(edge, 0.48),
                withAlpha(silverAccent, 0.34),
                0xDCF2F5FA,
                0x6BE2E8F0,
                0x4894A3B8,
                0xFFFFFFFF,
                0xC8FFFFFF,
                0xE65C6472,
                0xE0C4CCDA,
                0xFFFFFFFF,
                0x22FFFFFF,
                0x3DFFFFFF,
                0xEBF1F5F9,
                0x62FFFFFF,
                0xFF111419,
                0xF2FFFFFF,
                0x14FFFFFF,
                0x29FFFFFF,
                0x2EFFFFFF,
                0xFFFFFFFF,
                0xE0FFFFFF,
                0x22FFFFFF,
                0x38FFFFFF,
                0xFFFFFFFF
            );
        }

        double primaryHue = domHsl[1] >= 0.14 ? domHsl[0] : secHsl[0];
        double secondaryHue = secHsl[1] >= 0.18 ? secHsl[0] : (primaryHue + 14.0) % 360.0;
        double vibrantSat = clampUnit(Math.max(0.46, Math.min(0.92, Math.max(domHsl[1], secHsl[1]) * 1.12)));
        double silkSat = clampUnit(Math.max(0.38, vibrantSat * 0.88));

        int bgDeep = hslToRgb(primaryHue, Math.min(0.74, silkSat), 0.10);
        int bgBase = hslToRgb(primaryHue, Math.min(0.76, silkSat), 0.19);
        int silk1 = hslToRgb(secondaryHue, Math.min(0.86, vibrantSat), 0.47);
        int silk2 = hslToRgb(primaryHue, Math.min(0.82, silkSat), 0.33);
        int ambientEdge = hslToRgb(secondaryHue, Math.min(0.95, vibrantSat + 0.08), 0.62);
        int ambientCorner = hslToRgb((secondaryHue + 8.0) % 360.0, Math.min(0.92, vibrantSat + 0.05), 0.72);
        int answerThumb = hslToRgb(secondaryHue, Math.min(0.96, vibrantSat + 0.10), 0.54);
        int archStart = hslToRgb(primaryHue, Math.min(0.68, silkSat), 0.34);
        int archEnd = hslToRgb(secondaryHue, Math.min(0.78, vibrantSat), 0.68);
        int avatarRing = hslToRgb(secondaryHue, 0.90, 0.84);

        return new Palette(
            false,
            dominantRgb & 0x00FFFFFF,
            ambientEdge,
            withAlpha(bgBase, 1.0),
            withAlpha(bgDeep, 1.0),
            withAlpha(silk1, 0.86),
            withAlpha(silk2, 0.82),
            withAlpha(ambientEdge, 0.84),
            withAlpha(ambientCorner, 0.66),
            withAlpha(avatarRing, 0.92),
            withAlpha(ambientEdge, 0.78),
            withAlpha(ambientCorner, 0.45),
            0xFFFFFFFF,
            0xD0FFFFFF,
            withAlpha(archStart, 0.92),
            withAlpha(archEnd, 0.92),
            0xFFFFFFFF,
            withAlpha(ambientEdge, 0.24),
            withAlpha(avatarRing, 0.38),
            withAlpha(answerThumb, 1.0),
            withAlpha(ambientEdge, 0.68),
            0xFFFFFFFF,
            0xF5FFFFFF,
            0x1CFFFFFF,
            0x33FFFFFF,
            0x2EFFFFFF,
            0xFFFFFFFF,
            0xEBFFFFFF,
            0x26FFFFFF,
            0x3DFFFFFF,
            0xFFFFFFFF
        );
    }

    static double rgbChroma(int r, int g, int b) {
        double max = Math.max(r, Math.max(g, b)) / 255.0;
        double min = Math.min(r, Math.min(g, b)) / 255.0;
        return clampUnit(max - min);
    }

    static double[] rgbToHsl(int rIn, int gIn, int bIn) {
        double r = clampUnit(rIn / 255.0);
        double g = clampUnit(gIn / 255.0);
        double b = clampUnit(bIn / 255.0);
        double max = Math.max(r, Math.max(g, b));
        double min = Math.min(r, Math.min(g, b));
        double l = (max + min) / 2.0;
        if (max == min) {
            return new double[]{0.0, 0.0, l};
        }
        double d = max - min;
        double s = l > 0.5 ? d / (2.0 - max - min) : d / (max + min);
        double h;
        if (max == r) {
            h = (g - b) / d + (g < b ? 6.0 : 0.0);
        } else if (max == g) {
            h = (b - r) / d + 2.0;
        } else {
            h = (r - g) / d + 4.0;
        }
        h = (h / 6.0) * 360.0;
        return new double[]{h, s, l};
    }

    static int hslToRgb(double hDeg, double sIn, double lIn) {
        double h = (((hDeg % 360.0) + 360.0) % 360.0) / 360.0;
        double s = clampUnit(sIn);
        double l = clampUnit(lIn);
        if (s == 0.0) {
            int v = clampByte(l * 255.0);
            return packRgb(v, v, v);
        }
        double q = l < 0.5 ? l * (1.0 + s) : l + s - l * s;
        double p = 2.0 * l - q;
        int r = clampByte(hueToRgb(p, q, h + 1.0 / 3.0) * 255.0);
        int g = clampByte(hueToRgb(p, q, h) * 255.0);
        int b = clampByte(hueToRgb(p, q, h - 1.0 / 3.0) * 255.0);
        return packRgb(r, g, b);
    }

    private static double hueToRgb(double p, double q, double tIn) {
        double t = tIn;
        if (t < 0.0) t += 1.0;
        if (t > 1.0) t -= 1.0;
        if (t < 1.0 / 6.0) return p + (q - p) * 6.0 * t;
        if (t < 0.5) return q;
        if (t < 2.0 / 3.0) return p + (q - p) * (2.0 / 3.0 - t) * 6.0;
        return p;
    }

    static double relativeLuminance(int r, int g, int b) {
        return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
    }

    private static double toLinear(int channel) {
        double s = clampUnit(channel / 255.0);
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    }

    private static int clampByte(double value) {
        return (int) Math.max(0L, Math.min(255L, Math.round(value)));
    }

    private static double clampUnit(double value) {
        return Math.max(0.0, Math.min(1.0, value));
    }

    private static int packRgb(int r, int g, int b) {
        return ((r & 0xFF) << 16) | ((g & 0xFF) << 8) | (b & 0xFF);
    }

    private static int withAlpha(int rgb, double alpha) {
        int a = clampByte(alpha * 255.0);
        return (a << 24) | (rgb & 0x00FFFFFF);
    }
}
