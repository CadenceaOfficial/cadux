import { useEffect, useState, type CSSProperties } from "react";
import type { UserProfile } from "./models";
import { isValidGooglePhotoUrl, resolveAvatarSource, resolveEmojiAvatar } from "./avatars";

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export interface CallVisualPalette {
  key: string;
  isLight: boolean;
  dominant: RgbColor;
  accent: RgbColor;
  bgBase: string;
  bgDeep: string;
  bgSilkPrimary: string;
  bgSilkSecondary: string;
  bgAmbientEdge: string;
  bgAmbientCorner: string;
  avatarRingColor: string;
  avatarGlowColor: string;
  avatarGlowSoft: string;
  avatarHaloShadow: string;
  textPrimary: string;
  textSecondary: string;
  textStatus: string;
  archGradientStart: string;
  archGradientEnd: string;
  archPearlColor: string;
  answerTrackBg: string;
  answerTrackBorder: string;
  answerThumbBg: string;
  answerThumbGlow: string;
  answerThumbIcon: string;
  answerLabelColor: string;
  rejectTrackBg: string;
  rejectTrackBorder: string;
  rejectThumbBg: string;
  rejectThumbGlow: string;
  rejectThumbIcon: string;
  rejectLabelColor: string;
  messageBtnBg: string;
  messageBtnBorder: string;
  messageBtnIcon: string;
  messageLabelColor: string;
  glassPanelBg: string;
  glassPanelBorder: string;
  endBtnBg: string;
  endBtnGlow: string;
  endLabelColor: string;
}

type RgbLike = Pick<RgbColor, "r" | "g" | "b">;

const paletteCache = new Map<string, CallVisualPalette>();
const inFlightExtractions = new Map<string, Promise<CallVisualPalette>>();

function clampByte(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

export function rgbToCss(color: RgbLike, alpha = 1): string {
  const r = clampByte(color.r);
  const g = clampByte(color.g);
  const b = clampByte(color.b);
  if (alpha >= 0.999) {
    return `rgb(${r}, ${g}, ${b})`;
  }
  return `rgba(${r}, ${g}, ${b}, ${Number(clampUnit(alpha).toFixed(3))})`;
}

export function rgbChroma(color: RgbLike): number {
  const max = Math.max(color.r, color.g, color.b) / 255;
  const min = Math.min(color.r, color.g, color.b) / 255;
  return clampUnit(max - min);
}

export function rgbToHsl(color: RgbLike): { h: number; s: number; l: number } {
  const r = clampUnit(color.r / 255);
  const g = clampUnit(color.g / 255);
  const b = clampUnit(color.b / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;

  if (max === min) {
    return { h: 0, s: 0, l };
  }

  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) {
    h = (g - b) / d + (g < b ? 6 : 0);
  } else if (max === g) {
    h = (b - r) / d + 2;
  } else {
    h = (r - g) / d + 4;
  }
  h /= 6;
  return { h: h * 360, s, l };
}

export function hslToRgb(hDeg: number, sIn: number, lIn: number): RgbColor {
  const h = (((hDeg % 360) + 360) % 360) / 360;
  const s = clampUnit(sIn);
  const l = clampUnit(lIn);

  if (s === 0) {
    const v = clampByte(l * 255);
    return { r: v, g: v, b: v };
  }

  const hue2rgb = (p: number, q: number, tIn: number) => {
    let t = tIn;
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };

  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  return {
    r: clampByte(hue2rgb(p, q, h + 1 / 3) * 255),
    g: clampByte(hue2rgb(p, q, h) * 255),
    b: clampByte(hue2rgb(p, q, h - 1 / 3) * 255),
  };
}

export function relativeLuminance(color: RgbLike): number {
  const toLinear = (channel: number) => {
    const s = clampUnit(channel / 255);
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(color.r) + 0.7152 * toLinear(color.g) + 0.0722 * toLinear(color.b);
}

interface ColorBucket {
  weight: number;
  chromaWeight: number;
  rSum: number;
  gSum: number;
  bSum: number;
}

/**
 * Builds a complete, accessible incoming/outgoing visual palette from representative
 * dominant and secondary accent colors extracted from a peer's avatar.
 */
export function buildCallPaletteFromColors(
  dominant: RgbColor,
  secondaryAccent: RgbColor,
  key = "custom",
  forceNeutralMode?: "black" | "white" | "grayscale",
): CallVisualPalette {
  const domHsl = rgbToHsl(dominant);
  const domLum = relativeLuminance(dominant);
  const domChroma = rgbChroma(dominant);
  const secHsl = rgbToHsl(secondaryAccent);
  const secChroma = rgbChroma(secondaryAccent);

  const isGrayscale = forceNeutralMode !== undefined
    || (domChroma < 0.08 && secChroma < 0.1);
  const isVeryLight = forceNeutralMode === "white"
    || (forceNeutralMode === undefined && domLum > 0.64 && domHsl.l > 0.78 && domChroma < 0.18);
  const isVeryDark = forceNeutralMode === "black"
    || (!isVeryLight && domLum < 0.055 && domChroma < 0.14);

  if (isVeryLight) {
    // High-key / predominantly white photo -> light alabaster/porcelain atmospheric palette
    // with deep charcoal ink typography for crisp WCAG contrast.
    const subtleHue = domChroma > 0.04 ? domHsl.h : (secChroma > 0.06 ? secHsl.h : 216);
    const subtleSat = Math.min(0.18, Math.max(0.03, domChroma * 0.6));
    const base = hslToRgb(subtleHue, subtleSat, 0.92);
    const deep = hslToRgb(subtleHue, Math.min(0.22, subtleSat + 0.04), 0.81);
    const silk1 = hslToRgb(subtleHue, subtleSat * 0.5, 0.985);
    const silk2 = hslToRgb((subtleHue + 18) % 360, subtleSat + 0.06, 0.87);
    const edge = hslToRgb(subtleHue, Math.min(0.28, subtleSat + 0.08), 0.74);
    const accentRgb = domChroma > 0.12
      ? hslToRgb(domHsl.h, Math.min(0.75, Math.max(0.42, domHsl.s)), 0.42)
      : { r: 29, g: 35, b: 46 };
    const answerThumb = domChroma > 0.14
      ? hslToRgb(domHsl.h, Math.min(0.78, domHsl.s + 0.12), 0.46)
      : { r: 20, g: 24, b: 32 };

    return {
      key,
      isLight: true,
      dominant,
      accent: accentRgb,
      bgBase: rgbToCss(base),
      bgDeep: rgbToCss(deep),
      bgSilkPrimary: rgbToCss(silk1, 0.88),
      bgSilkSecondary: rgbToCss(silk2, 0.76),
      bgAmbientEdge: rgbToCss(edge, 0.62),
      bgAmbientCorner: rgbToCss(silk1, 0.94),
      avatarRingColor: "rgba(255, 255, 255, 0.96)",
      avatarGlowColor: rgbToCss(accentRgb, 0.34),
      avatarGlowSoft: rgbToCss(edge, 0.48),
      avatarHaloShadow: `0 0 0 2px rgba(255, 255, 255, 0.92), 0 0 28px ${rgbToCss(edge, 0.55)}, 0 18px 38px rgba(15, 23, 42, 0.16)`,
      textPrimary: "#14171C",
      textSecondary: "rgba(20, 23, 28, 0.72)",
      textStatus: "rgba(20, 23, 28, 0.68)",
      archGradientStart: rgbToCss(hslToRgb(subtleHue, subtleSat + 0.08, 0.34)),
      archGradientEnd: rgbToCss(hslToRgb(subtleHue, subtleSat + 0.05, 0.62)),
      archPearlColor: "#FFFFFF",
      answerTrackBg: "rgba(20, 24, 32, 0.09)",
      answerTrackBorder: "rgba(20, 24, 32, 0.18)",
      answerThumbBg: rgbToCss(answerThumb),
      answerThumbGlow: rgbToCss(answerThumb, 0.34),
      answerThumbIcon: "#FFFFFF",
      answerLabelColor: "rgba(20, 23, 28, 0.86)",
      rejectTrackBg: "rgba(20, 24, 32, 0.07)",
      rejectTrackBorder: "rgba(20, 24, 32, 0.15)",
      rejectThumbBg: "rgba(255, 255, 255, 0.84)",
      rejectThumbGlow: "rgba(15, 23, 42, 0.12)",
      rejectThumbIcon: "#1F242D",
      rejectLabelColor: "rgba(20, 23, 28, 0.78)",
      messageBtnBg: "rgba(20, 24, 32, 0.09)",
      messageBtnBorder: "rgba(20, 24, 32, 0.16)",
      messageBtnIcon: "#1A1F27",
      messageLabelColor: "rgba(20, 23, 28, 0.78)",
      glassPanelBg: "rgba(255, 255, 255, 0.68)",
      glassPanelBorder: "rgba(20, 24, 32, 0.14)",
      endBtnBg: "#DC2626",
      endBtnGlow: "rgba(220, 38, 38, 0.34)",
      endLabelColor: "#14171C",
    };
  }

  if (isVeryDark || isGrayscale) {
    // Black or neutral grayscale photo -> obsidian / sleek silver-graphite atmospheric palette
    const slateHue = domHsl.s > 0.04 ? domHsl.h : 220;
    const slateSat = isVeryDark ? 0.07 : 0.05;
    const baseL = isVeryDark ? 0.065 : Math.max(0.11, Math.min(0.22, domHsl.l * 0.45));
    const deep = hslToRgb(slateHue, slateSat, Math.max(0.025, baseL - 0.04));
    const base = hslToRgb(slateHue, slateSat, baseL);
    const silk1 = hslToRgb(slateHue, slateSat, Math.min(0.42, baseL + 0.24));
    const silk2 = hslToRgb(slateHue, slateSat, Math.min(0.28, baseL + 0.13));
    const edge = hslToRgb(slateHue, slateSat, Math.min(0.56, baseL + 0.34));
    const silverAccent = hslToRgb(slateHue, slateSat, isVeryDark ? 0.76 : 0.82);

    return {
      key,
      isLight: false,
      dominant,
      accent: silverAccent,
      bgBase: rgbToCss(base),
      bgDeep: rgbToCss(deep),
      bgSilkPrimary: rgbToCss(silk1, 0.72),
      bgSilkSecondary: rgbToCss(silk2, 0.8),
      bgAmbientEdge: rgbToCss(edge, 0.48),
      bgAmbientCorner: rgbToCss(silverAccent, 0.34),
      avatarRingColor: "rgba(242, 245, 250, 0.86)",
      avatarGlowColor: "rgba(226, 232, 240, 0.42)",
      avatarGlowSoft: "rgba(148, 163, 184, 0.28)",
      avatarHaloShadow: "0 0 0 1.5px rgba(242, 245, 250, 0.86), 0 0 34px rgba(226, 232, 240, 0.32), 0 16px 40px rgba(0, 0, 0, 0.55)",
      textPrimary: "#FFFFFF",
      textSecondary: "rgba(255, 255, 255, 0.78)",
      textStatus: "rgba(255, 255, 255, 0.72)",
      archGradientStart: "rgba(92, 100, 114, 0.9)",
      archGradientEnd: "rgba(196, 204, 218, 0.88)",
      archPearlColor: "#FFFFFF",
      answerTrackBg: "rgba(255, 255, 255, 0.13)",
      answerTrackBorder: "rgba(255, 255, 255, 0.24)",
      answerThumbBg: "rgba(241, 245, 249, 0.92)",
      answerThumbGlow: "rgba(255, 255, 255, 0.38)",
      answerThumbIcon: "#111419",
      answerLabelColor: "rgba(255, 255, 255, 0.95)",
      rejectTrackBg: "rgba(255, 255, 255, 0.08)",
      rejectTrackBorder: "rgba(255, 255, 255, 0.16)",
      rejectThumbBg: "rgba(255, 255, 255, 0.18)",
      rejectThumbGlow: "rgba(255, 255, 255, 0.14)",
      rejectThumbIcon: "#FFFFFF",
      rejectLabelColor: "rgba(255, 255, 255, 0.88)",
      messageBtnBg: "rgba(255, 255, 255, 0.13)",
      messageBtnBorder: "rgba(255, 255, 255, 0.22)",
      messageBtnIcon: "#FFFFFF",
      messageLabelColor: "rgba(255, 255, 255, 0.88)",
      glassPanelBg: "rgba(255, 255, 255, 0.1)",
      glassPanelBorder: "rgba(255, 255, 255, 0.2)",
      endBtnBg: "#DC3545",
      endBtnGlow: "rgba(220, 53, 69, 0.44)",
      endLabelColor: "#FFFFFF",
    };
  }

  // Chromatic / colored photo -> rich luminous silk & ambient edge lighting derived from peer hue
  const primaryHue = domHsl.s >= 0.14 ? domHsl.h : secHsl.h;
  const secondaryHue = secHsl.s >= 0.18 ? secHsl.h : (primaryHue + 14) % 360;
  const vibrantSat = clampUnit(Math.max(0.46, Math.min(0.92, Math.max(domHsl.s, secHsl.s) * 1.12)));
  const silkSat = clampUnit(Math.max(0.38, vibrantSat * 0.88));

  const bgDeep = hslToRgb(primaryHue, Math.min(0.74, silkSat), 0.1);
  const bgBase = hslToRgb(primaryHue, Math.min(0.76, silkSat), 0.19);
  const silk1 = hslToRgb(secondaryHue, Math.min(0.86, vibrantSat), 0.47);
  const silk2 = hslToRgb(primaryHue, Math.min(0.82, silkSat), 0.33);
  const ambientEdge = hslToRgb(secondaryHue, Math.min(0.95, vibrantSat + 0.08), 0.62);
  const ambientCorner = hslToRgb((secondaryHue + 8) % 360, Math.min(0.92, vibrantSat + 0.05), 0.72);
  const answerThumb = hslToRgb(secondaryHue, Math.min(0.96, vibrantSat + 0.1), 0.54);
  const archStart = hslToRgb(primaryHue, Math.min(0.68, silkSat), 0.34);
  const archEnd = hslToRgb(secondaryHue, Math.min(0.78, vibrantSat), 0.68);
  const avatarRing = hslToRgb(secondaryHue, 0.9, 0.84);

  return {
    key,
    isLight: false,
    dominant,
    accent: ambientEdge,
    bgBase: rgbToCss(bgBase),
    bgDeep: rgbToCss(bgDeep),
    bgSilkPrimary: rgbToCss(silk1, 0.86),
    bgSilkSecondary: rgbToCss(silk2, 0.82),
    bgAmbientEdge: rgbToCss(ambientEdge, 0.84),
    bgAmbientCorner: rgbToCss(ambientCorner, 0.66),
    avatarRingColor: rgbToCss(avatarRing, 0.92),
    avatarGlowColor: rgbToCss(ambientEdge, 0.78),
    avatarGlowSoft: rgbToCss(ambientCorner, 0.45),
    avatarHaloShadow: `0 0 0 2px ${rgbToCss(avatarRing, 0.9)}, 0 0 32px ${rgbToCss(ambientEdge, 0.74)}, 0 18px 46px ${rgbToCss(bgDeep, 0.72)}`,
    textPrimary: "#FFFFFF",
    textSecondary: "rgba(255, 255, 255, 0.82)",
    textStatus: "rgba(255, 255, 255, 0.78)",
    archGradientStart: rgbToCss(archStart, 0.92),
    archGradientEnd: rgbToCss(archEnd, 0.92),
    archPearlColor: "#FFFFFF",
    answerTrackBg: rgbToCss(ambientEdge, 0.24),
    answerTrackBorder: rgbToCss(avatarRing, 0.38),
    answerThumbBg: rgbToCss(answerThumb),
    answerThumbGlow: rgbToCss(ambientEdge, 0.68),
    answerThumbIcon: "#FFFFFF",
    answerLabelColor: "rgba(255, 255, 255, 0.96)",
    rejectTrackBg: "rgba(255, 255, 255, 0.11)",
    rejectTrackBorder: "rgba(255, 255, 255, 0.2)",
    rejectThumbBg: "rgba(255, 255, 255, 0.18)",
    rejectThumbGlow: "rgba(255, 255, 255, 0.16)",
    rejectThumbIcon: "#FFFFFF",
    rejectLabelColor: "rgba(255, 255, 255, 0.92)",
    messageBtnBg: "rgba(255, 255, 255, 0.15)",
    messageBtnBorder: "rgba(255, 255, 255, 0.24)",
    messageBtnIcon: "#FFFFFF",
    messageLabelColor: "rgba(255, 255, 255, 0.9)",
    glassPanelBg: "rgba(255, 255, 255, 0.12)",
    glassPanelBorder: "rgba(255, 255, 255, 0.22)",
    endBtnBg: "#DC3545",
    endBtnGlow: "rgba(220, 53, 69, 0.48)",
    endLabelColor: "#FFFFFF",
  };
}

/**
 * Extracts a dynamic call theme palette directly from an RGBA pixel buffer
 * (works consistently across real image elements, emojis, and deterministic unit tests).
 */
export function extractPaletteFromRgbaPixels(
  data: Uint8ClampedArray | number[],
  width: number,
  height: number,
  key = "pixels",
): CallVisualPalette {
  const totalPixels = Math.min(Math.floor(data.length / 4), Math.max(0, width * height));
  if (totalPixels <= 0) {
    return buildFallbackCallPalette(key);
  }

  const buckets = new Map<number, ColorBucket>();
  let opaqueCount = 0;
  let chromaticCount = 0;
  let lumSum = 0;
  let satSum = 0;
  let rTotal = 0;
  let gTotal = 0;
  let bTotal = 0;

  // Favor the central 70% portrait/subject zone slightly more than outer framing pixels.
  for (let idx = 0; idx < totalPixels; idx += 1) {
    const offset = idx * 4;
    const a = data[offset + 3] ?? 255;
    if (a < 40) continue;

    const r = data[offset] ?? 0;
    const g = data[offset + 1] ?? 0;
    const b = data[offset + 2] ?? 0;

    const x = width > 0 ? idx % width : 0;
    const y = width > 0 ? Math.floor(idx / width) : 0;
    const nx = width > 1 ? Math.abs((x / (width - 1)) * 2 - 1) : 0;
    const ny = height > 1 ? Math.abs((y / (height - 1)) * 2 - 1) : 0;
    const radialDist = Math.hypot(nx, ny);
    const spatialWeight = radialDist <= 0.7 ? 1.35 : 0.85;

    const hsl = rgbToHsl({ r, g, b });
    const chroma = rgbChroma({ r, g, b });
    const lum = relativeLuminance({ r, g, b });
    opaqueCount += 1;
    if (chroma >= 0.14 && lum >= 0.03 && lum <= 0.9) {
      chromaticCount += 1;
    }
    lumSum += lum;
    satSum += chroma;
    rTotal += r;
    gTotal += g;
    bTotal += b;

    // 3-bit per channel quantization (512 bins) so smooth color gradients cluster cohesively.
    const bucketId = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
    const chromaBoost = chroma >= 0.14 && hsl.l > 0.1 && hsl.l < 0.9
      ? 1.5 + chroma * 4.2 + hsl.s * 1.4
      : 0.45;
    const existing = buckets.get(bucketId);
    if (existing) {
      existing.weight += spatialWeight;
      existing.chromaWeight += spatialWeight * chromaBoost;
      existing.rSum += r * spatialWeight;
      existing.gSum += g * spatialWeight;
      existing.bSum += b * spatialWeight;
    } else {
      buckets.set(bucketId, {
        weight: spatialWeight,
        chromaWeight: spatialWeight * chromaBoost,
        rSum: r * spatialWeight,
        gSum: g * spatialWeight,
        bSum: b * spatialWeight,
      });
    }
  }

  if (opaqueCount === 0 || buckets.size === 0) {
    return buildFallbackCallPalette(key);
  }

  const avgLum = lumSum / opaqueCount;
  const avgChroma = satSum / opaqueCount;
  const chromaticRatio = chromaticCount / opaqueCount;
  const avgColor: RgbColor = {
    r: clampByte(rTotal / opaqueCount),
    g: clampByte(gTotal / opaqueCount),
    b: clampByte(bTotal / opaqueCount),
  };

  if (chromaticRatio < 0.08 && avgLum > 0.72 && avgChroma < 0.16) {
    return buildCallPaletteFromColors(avgColor, avgColor, key, "white");
  }
  if (chromaticRatio < 0.08 && avgLum < 0.055 && avgChroma < 0.14) {
    return buildCallPaletteFromColors(avgColor, avgColor, key, "black");
  }
  if (chromaticRatio < 0.06 && avgChroma < 0.075) {
    return buildCallPaletteFromColors(avgColor, avgColor, key, "grayscale");
  }

  const sortedByArea = Array.from(buckets.values()).sort((a, b) => b.weight - a.weight);
  const sortedByChroma = Array.from(buckets.values()).sort((a, b) => b.chromaWeight - a.chromaWeight);
  const chromaticBuckets = chromaticRatio >= 0.08
    ? sortedByChroma.filter((bucket) => {
        const sample = {
          r: bucket.rSum / bucket.weight,
          g: bucket.gSum / bucket.weight,
          b: bucket.bSum / bucket.weight,
        };
        const lum = relativeLuminance(sample);
        return rgbChroma(sample) >= 0.12 && lum >= 0.03 && lum <= 0.92;
      })
    : [];

  const primaryBucket = chromaticBuckets[0] ?? sortedByChroma[0] ?? sortedByArea[0];
  const dominant: RgbColor = {
    r: clampByte(primaryBucket.rSum / primaryBucket.weight),
    g: clampByte(primaryBucket.gSum / primaryBucket.weight),
    b: clampByte(primaryBucket.bSum / primaryBucket.weight),
  };

  const domHsl = rgbToHsl(dominant);
  let accentBucket = sortedByChroma.find((bucket) => {
    const candidate = {
      r: bucket.rSum / bucket.weight,
      g: bucket.gSum / bucket.weight,
      b: bucket.bSum / bucket.weight,
    };
    const candHsl = rgbToHsl(candidate);
    const hueDiff = Math.min(Math.abs(candHsl.h - domHsl.h), 360 - Math.abs(candHsl.h - domHsl.h));
    return (hueDiff >= 14 || Math.abs(candHsl.l - domHsl.l) >= 0.14) && candHsl.s >= 0.2;
  }) ?? sortedByChroma[0] ?? primaryBucket;

  const accent: RgbColor = {
    r: clampByte(accentBucket.rSum / accentBucket.weight),
    g: clampByte(accentBucket.gSum / accentBucket.weight),
    b: clampByte(accentBucket.bSum / accentBucket.weight),
  };

  return buildCallPaletteFromColors(dominant, accent, key);
}

const FALLBACK_SEEDS: RgbColor[] = [
  { r: 196, g: 132, b: 38 }, // Warm amber-gold
  { r: 198, g: 78, b: 122 }, // Rose silk
  { r: 52, g: 118, b: 204 }, // Deep azure
  { r: 56, g: 146, b: 118 }, // Emerald teal
  { r: 128, g: 92, b: 194 }, // Soft plum
  { r: 186, g: 92, b: 64 }, // Terracotta coral
];

export function buildFallbackCallPalette(seedKey = "default"): CallVisualPalette {
  if (!seedKey || seedKey === "default" || seedKey === "deleted") {
    return buildCallPaletteFromColors({ r: 44, g: 48, b: 56 }, { r: 156, g: 164, b: 178 }, seedKey || "default", "grayscale");
  }
  let hash = 2166136261;
  for (let i = 0; i < seedKey.length; i += 1) {
    hash ^= seedKey.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const picked = FALLBACK_SEEDS[Math.abs(hash) % FALLBACK_SEEDS.length];
  return buildCallPaletteFromColors(picked, picked, seedKey);
}

function sampleEmojiPalette(emoji: string, cacheKey: string): CallVisualPalette {
  if (
    typeof document === "undefined"
    || (typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent))
  ) {
    return buildFallbackCallPalette(emoji || cacheKey);
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = 28;
    canvas.height = 28;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return buildFallbackCallPalette(emoji || cacheKey);
    ctx.clearRect(0, 0, 28, 28);
    ctx.font = "22px 'Apple Color Emoji', 'Segoe UI Emoji', 'Noto Color Emoji', sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(emoji || "🙂", 14, 15);
    const imageData = ctx.getImageData(0, 0, 28, 28);
    let nonEmpty = 0;
    for (let i = 3; i < imageData.data.length; i += 4) {
      if ((imageData.data[i] ?? 0) > 40) nonEmpty += 1;
    }
    if (nonEmpty < 12) {
      return buildFallbackCallPalette(emoji || cacheKey);
    }
    return extractPaletteFromRgbaPixels(imageData.data, 28, 28, cacheKey);
  } catch {
    return buildFallbackCallPalette(emoji || cacheKey);
  }
}

async function loadImageElementCorsSafe(photoUrl: string): Promise<{ image: HTMLImageElement; revoke: () => void }> {
  // Fetch with CORS mode first to avoid cached non-CORS image responses tainting canvas pixels.
  if (typeof fetch === "function" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    try {
      const response = await fetch(photoUrl, { mode: "cors", credentials: "omit" });
      if (response.ok) {
        const blob = await response.blob();
        const objectUrl = URL.createObjectURL(blob);
        try {
          const image = await new Promise<HTMLImageElement>((resolve, reject) => {
            const img = new Image();
            img.decoding = "async";
            img.onload = () => resolve(img);
            img.onerror = () => reject(new Error("blob image decode failed"));
            img.src = objectUrl;
          });
          return { image, revoke: () => URL.revokeObjectURL(objectUrl) };
        } catch (err) {
          URL.revokeObjectURL(objectUrl);
          throw err;
        }
      }
    } catch {
      // Fall back to direct <img crossOrigin="anonymous"> below.
    }
  }

  const image = await new Promise<HTMLImageElement>((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image load failed"));
    img.src = photoUrl;
  });
  return { image, revoke: () => undefined };
}

export async function extractPaletteFromPhotoUrl(
  photoUrl: string,
  fallbackSeed = photoUrl,
): Promise<CallVisualPalette> {
  const cacheKey = `photo:${photoUrl}`;
  const cached = paletteCache.get(cacheKey);
  if (cached) return cached;

  const existing = inFlightExtractions.get(cacheKey);
  if (existing) return existing;

  const job = (async () => {
    if (typeof document === "undefined" || !isValidGooglePhotoUrl(photoUrl)) {
      const fallback = buildFallbackCallPalette(fallbackSeed);
      paletteCache.set(cacheKey, fallback);
      return fallback;
    }

    let cleanup: () => void = () => undefined;
    try {
      const loaded = await loadImageElementCorsSafe(photoUrl);
      cleanup = loaded.revoke;
      const canvas = document.createElement("canvas");
      const targetSize = 40;
      canvas.width = targetSize;
      canvas.height = targetSize;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) {
        const fallback = buildFallbackCallPalette(fallbackSeed);
        paletteCache.set(cacheKey, fallback);
        return fallback;
      }
      ctx.drawImage(loaded.image, 0, 0, targetSize, targetSize);
      const imageData = ctx.getImageData(0, 0, targetSize, targetSize);
      const palette = extractPaletteFromRgbaPixels(imageData.data, targetSize, targetSize, cacheKey);
      paletteCache.set(cacheKey, palette);
      return palette;
    } catch {
      const fallback = buildFallbackCallPalette(fallbackSeed);
      paletteCache.set(cacheKey, fallback);
      return fallback;
    } finally {
      cleanup();
      inFlightExtractions.delete(cacheKey);
    }
  })();

  inFlightExtractions.set(cacheKey, job);
  return job;
}

export function clearCallPaletteCache(): void {
  paletteCache.clear();
  inFlightExtractions.clear();
}

export function toCallPaletteCssVars(palette: CallVisualPalette): CSSProperties {
  return {
    "--call-dyn-base": palette.bgBase,
    "--call-dyn-deep": palette.bgDeep,
    "--call-dyn-silk-1": palette.bgSilkPrimary,
    "--call-dyn-silk-2": palette.bgSilkSecondary,
    "--call-dyn-edge": palette.bgAmbientEdge,
    "--call-dyn-corner": palette.bgAmbientCorner,
    "--call-dyn-avatar-ring": palette.avatarRingColor,
    "--call-dyn-avatar-glow": palette.avatarGlowColor,
    "--call-dyn-avatar-glow-soft": palette.avatarGlowSoft,
    "--call-dyn-avatar-halo": palette.avatarHaloShadow,
    "--call-dyn-text-primary": palette.textPrimary,
    "--call-dyn-text-secondary": palette.textSecondary,
    "--call-dyn-text-status": palette.textStatus,
    "--call-dyn-arch-start": palette.archGradientStart,
    "--call-dyn-arch-end": palette.archGradientEnd,
    "--call-dyn-arch-pearl": palette.archPearlColor,
    "--call-dyn-answer-track-bg": palette.answerTrackBg,
    "--call-dyn-answer-track-border": palette.answerTrackBorder,
    "--call-dyn-answer-thumb-bg": palette.answerThumbBg,
    "--call-dyn-answer-thumb-glow": palette.answerThumbGlow,
    "--call-dyn-answer-thumb-icon": palette.answerThumbIcon,
    "--call-dyn-answer-label": palette.answerLabelColor,
    "--call-dyn-reject-track-bg": palette.rejectTrackBg,
    "--call-dyn-reject-track-border": palette.rejectTrackBorder,
    "--call-dyn-reject-thumb-bg": palette.rejectThumbBg,
    "--call-dyn-reject-thumb-glow": palette.rejectThumbGlow,
    "--call-dyn-reject-thumb-icon": palette.rejectThumbIcon,
    "--call-dyn-reject-label": palette.rejectLabelColor,
    "--call-dyn-msg-bg": palette.messageBtnBg,
    "--call-dyn-msg-border": palette.messageBtnBorder,
    "--call-dyn-msg-icon": palette.messageBtnIcon,
    "--call-dyn-msg-label": palette.messageLabelColor,
    "--call-dyn-glass-bg": palette.glassPanelBg,
    "--call-dyn-glass-border": palette.glassPanelBorder,
    "--call-dyn-end-bg": palette.endBtnBg,
    "--call-dyn-end-glow": palette.endBtnGlow,
    "--call-dyn-end-label": palette.endLabelColor,
  } as CSSProperties;
}

export function useCallThemePalette(
  profile: Partial<Pick<UserProfile, "profileAvatar" | "avatarSource" | "googlePhotoUrl" | "accountStatus">> | null | undefined,
  peerSeed: string,
): CallVisualPalette {
  const effectiveSource = resolveAvatarSource(profile);
  const photoUrl = effectiveSource === "google" && isValidGooglePhotoUrl(profile?.googlePhotoUrl) && profile?.accountStatus !== "deleted"
    ? profile.googlePhotoUrl
    : "";
  const emoji = resolveEmojiAvatar(profile, "🙂");
  const cacheKey = photoUrl
    ? `photo:${photoUrl}`
    : profile?.accountStatus === "deleted"
      ? "deleted"
      : `emoji:${emoji}:${peerSeed}`;

  const [palette, setPalette] = useState<CallVisualPalette>(() => {
    const cached = paletteCache.get(cacheKey);
    if (cached) return cached;
    if (!photoUrl) {
      return profile?.accountStatus === "deleted"
        ? buildFallbackCallPalette("deleted")
        : sampleEmojiPalette(emoji, cacheKey);
    }
    return buildFallbackCallPalette(peerSeed || photoUrl);
  });

  useEffect(() => {
    let cancelled = false;
    const cached = paletteCache.get(cacheKey);
    if (cached) {
      setPalette(cached);
      return undefined;
    }

    if (!photoUrl) {
      const next = profile?.accountStatus === "deleted"
        ? buildFallbackCallPalette("deleted")
        : sampleEmojiPalette(emoji, cacheKey);
      paletteCache.set(cacheKey, next);
      setPalette(next);
      return undefined;
    }

    void extractPaletteFromPhotoUrl(photoUrl, peerSeed || photoUrl).then((resolved) => {
      if (!cancelled) {
        setPalette(resolved);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [cacheKey, emoji, peerSeed, photoUrl, profile?.accountStatus]);

  return palette;
}
