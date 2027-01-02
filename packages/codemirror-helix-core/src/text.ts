export function nextGraphemeBreak(text: string, offset: number): number {
  const start = Math.max(0, Math.min(text.length, offset));
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const segment of segmenter.segment(text.slice(start))) {
    if (segment.index > 0) {
      return start + segment.index;
    }
  }
  return text.length;
}

export function previousGraphemeBreak(text: string, offset: number): number {
  const end = Math.max(0, Math.min(text.length, offset));
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  let previous = 0;
  for (const segment of segmenter.segment(text.slice(0, end))) {
    if (segment.index >= end) {
      break;
    }
    previous = segment.index;
  }
  return previous;
}
