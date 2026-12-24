export interface AccountMenuAnchorRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface AccountMenuLayoutInput {
  anchor: AccountMenuAnchorRect;
  viewportWidth: number;
  viewportHeight: number;
  menuWidth: number;
  menuHeight: number;
  compactViewport: boolean;
  safeInsets?: {
    top?: number;
    right?: number;
    bottom?: number;
    left?: number;
  };
}

export interface AccountMenuPosition {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  placement: "below" | "above" | "rail-right";
}

const EDGE_MARGIN_PX = 10;
const POPOVER_GAP_PX = 8;
const PREFERRED_DESKTOP_WIDTH_PX = 290;
const PREFERRED_COMPACT_WIDTH_PX = 276;

export function computeAccountMenuPosition(input: AccountMenuLayoutInput): AccountMenuPosition {
  const safeTop = Math.max(0, input.safeInsets?.top ?? 0);
  const safeRight = Math.max(0, input.safeInsets?.right ?? 0);
  const safeBottom = Math.max(0, input.safeInsets?.bottom ?? 0);
  const safeLeft = Math.max(0, input.safeInsets?.left ?? 0);

  const vw = Math.max(240, input.viewportWidth);
  const vh = Math.max(240, input.viewportHeight);

  const minLeft = safeLeft + EDGE_MARGIN_PX;
  const maxRight = vw - safeRight - EDGE_MARGIN_PX;
  const minTop = safeTop + EDGE_MARGIN_PX;
  const maxBottom = vh - safeBottom - EDGE_MARGIN_PX;

  const availableWidth = Math.max(180, maxRight - minLeft);
  const availableHeight = Math.max(160, maxBottom - minTop);

  const preferredWidth = input.compactViewport ? PREFERRED_COMPACT_WIDTH_PX : PREFERRED_DESKTOP_WIDTH_PX;
  const width = Math.min(preferredWidth, availableWidth);
  const effectiveMenuWidth = Math.min(width, Math.max(180, input.menuWidth || width));
  const menuHeight = Math.max(120, Math.min(availableHeight, input.menuHeight || 320));

  const clampLeft = (candidateLeft: number) =>
    Math.round(Math.max(minLeft, Math.min(candidateLeft, maxRight - effectiveMenuWidth)));
  const clampTop = (candidateTop: number) =>
    Math.round(Math.max(minTop, Math.min(candidateTop, maxBottom - menuHeight)));

  // Desktop left-rail trigger sits near bottom-left edge: open to the right of the rail.
  if (!input.compactViewport && input.anchor.left < vw * 0.25 && input.anchor.right + 14 + effectiveMenuWidth <= maxRight) {
    const railLeft = clampLeft(input.anchor.right + 14);
    const railTop = clampTop(input.anchor.bottom - menuHeight);
    return {
      left: railLeft,
      top: railTop,
      width: Math.round(width),
      maxHeight: Math.round(availableHeight),
      placement: "rail-right",
    };
  }

  // Compact header / mobile trigger: align popover's right edge with avatar button's right edge,
  // then clamp inside [minLeft, maxRight - menuWidth] so narrow viewports never clip on left/right.
  const alignedLeft = input.anchor.right - effectiveMenuWidth;
  const left = clampLeft(alignedLeft);

  const spaceBelow = maxBottom - (input.anchor.bottom + POPOVER_GAP_PX);
  const spaceAbove = (input.anchor.top - POPOVER_GAP_PX) - minTop;

  if (spaceBelow >= menuHeight || spaceBelow >= spaceAbove) {
    const top = clampTop(input.anchor.bottom + POPOVER_GAP_PX);
    const maxHeight = Math.max(160, Math.round(maxBottom - top));
    return {
      left,
      top,
      width: Math.round(width),
      maxHeight,
      placement: "below",
    };
  }

  const top = clampTop(input.anchor.top - POPOVER_GAP_PX - menuHeight);
  const maxHeight = Math.max(160, Math.round((input.anchor.top - POPOVER_GAP_PX) - minTop));
  return {
    left,
    top,
    width: Math.round(width),
    maxHeight,
    placement: "above",
  };
}
