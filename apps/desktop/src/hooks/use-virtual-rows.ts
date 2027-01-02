import { useCallback, useState } from "react";

const OVERSCAN = 600;
const SCROLL_STEP = 200;
const EDGE = 8;

export function useVirtualRows(heights: number[]) {
  const [viewport, setViewport] = useState({ height: 1000, top: 0 });
  const offsets = [0];
  let total = 0;
  for (const height of heights) {
    total += height;
    offsets.push(total);
  }
  const measure = useCallback((scroller: HTMLElement) => {
    const height = scroller.clientHeight;
    const top = Math.floor(scroller.scrollTop / SCROLL_STEP) * SCROLL_STEP;
    setViewport((current) =>
      current.height === height && current.top === top ? current : { height, top },
    );
  }, []);
  const observe = useCallback(
    (scroller: HTMLElement | null) => {
      if (!scroller) {
        return;
      }
      const update = () => measure(scroller);
      const resized = new ResizeObserver(update);
      resized.observe(scroller);
      scroller.addEventListener("scroll", update, { passive: true });
      return () => {
        resized.disconnect();
        scroller.removeEventListener("scroll", update);
      };
    },
    [measure],
  );
  const start = viewport.top - OVERSCAN;
  const end = viewport.top + viewport.height + SCROLL_STEP + OVERSCAN;
  const visible: number[] = [];
  for (const [index, height] of heights.entries()) {
    const top = offsets[index] ?? 0;
    if (top + height > start && top < end) {
      visible.push(index);
    }
  }
  const reveal = (scroller: HTMLElement, index: number) => {
    const top = (offsets[index] ?? 0) - EDGE;
    const bottom = (offsets[index + 1] ?? 0) + EDGE;
    if (top < scroller.scrollTop) {
      scroller.scrollTop = top;
    } else if (bottom > scroller.scrollTop + scroller.clientHeight) {
      scroller.scrollTop = bottom - scroller.clientHeight;
    }
    measure(scroller);
  };
  return { observe, offsets, reveal, total, visible };
}
