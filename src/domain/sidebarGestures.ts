export type SwipeAxisLock = "pending" | "horizontal" | "vertical";

export const SIDEBAR_SECTION_ORDER = ["messages", "calls", "contacts", "story"] as const;
export type SidebarSectionId = (typeof SIDEBAR_SECTION_ORDER)[number];

export function clampNumber(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function computeHeaderCollapseProgress(
  scrollTop: number,
  collapseDistancePx = 92,
  reducedMotion = false,
): number {
  if (reducedMotion || collapseDistancePx <= 0 || !Number.isFinite(scrollTop)) {
    return 0;
  }
  if (scrollTop <= 2) return 0;
  if (scrollTop >= collapseDistancePx) return 1;
  return Number(clampNumber(scrollTop / collapseDistancePx, 0, 1).toFixed(4));
}

export function resolveTouchAxisLock(dx: number, dy: number, slopPx = 10): SwipeAxisLock {
  const absX = Math.abs(dx);
  const absY = Math.abs(dy);
  if (Math.hypot(absX, absY) < slopPx) {
    return "pending";
  }
  if (absX > absY * 1.18 && absX >= slopPx) {
    return "horizontal";
  }
  return "vertical";
}

export function applySwipeEdgeResistance(
  deltaX: number,
  currentIndex: number,
  sectionCount: number,
  resistanceFactor = 0.28,
): number {
  if ((currentIndex <= 0 && deltaX > 0) || (currentIndex >= sectionCount - 1 && deltaX < 0)) {
    return deltaX * resistanceFactor;
  }
  return deltaX;
}

export function resolveSwipeSectionIndex(input: {
  currentIndex: number;
  sectionCount: number;
  deltaX: number;
  velocityPxPerMs: number;
  containerWidth: number;
}): number {
  const maxIndex = Math.max(0, input.sectionCount - 1);
  const safeCurrent = clampNumber(Math.round(input.currentIndex), 0, maxIndex);
  const width = Math.max(240, input.containerWidth);
  const distanceThreshold = Math.min(88, Math.max(44, width * 0.22));
  const velocityThreshold = 0.35;

  const swipedNext =
    input.deltaX <= -distanceThreshold ||
    (input.deltaX <= -24 && input.velocityPxPerMs <= -velocityThreshold);
  const swipedPrev =
    input.deltaX >= distanceThreshold ||
    (input.deltaX >= 24 && input.velocityPxPerMs >= velocityThreshold);

  if (swipedNext && safeCurrent < maxIndex) {
    return safeCurrent + 1;
  }
  if (swipedPrev && safeCurrent > 0) {
    return safeCurrent - 1;
  }
  return safeCurrent;
}

export function isSwipeOriginExcluded(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== "function") {
    return false;
  }
  const element = target as Element;
  return Boolean(
    element.closest(".cadux-notes-strip, input, textarea, select, [data-swipe-ignore='true']"),
  );
}
