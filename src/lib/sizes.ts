/**
 * gpt-image-2 size constraints (from OpenAI image generation guide):
 *  - max edge 3840px
 *  - both edges must be multiples of 16
 *  - aspect ratio must not exceed 3:1 (in either orientation)
 *  - total pixels between 655,360 and 8,294,400
 *
 * We expose named presets so the calling LLM does not have to reason about
 * the multiple-of-16 rule, but still allow a raw "WxH" string for power users.
 */

export const SIZE_PRESETS = {
  square: "1024x1024",
  landscape: "1536x1024",
  portrait: "1024x1536",
  wide_16_9: "2048x1152",
  tall_9_16: "1152x2048",
  uhd_16_9: "3840x2160",
} as const;

export type SizePreset = keyof typeof SIZE_PRESETS;

const MAX_EDGE = 3840;
const MIN_PIXELS = 655_360;
const MAX_PIXELS = 8_294_400;
const MAX_RATIO = 3;

export class SizeError extends Error {}

/**
 * Accepts a preset name or a raw "WIDTHxHEIGHT" string and returns the raw
 * string that the OpenAI API expects. Throws SizeError with an actionable
 * message when the requested size cannot be satisfied.
 */
export function resolveSize(size: string | undefined): string {
  if (!size) return SIZE_PRESETS.square;

  const preset = SIZE_PRESETS[size as SizePreset];
  if (preset) return preset;

  const match = /^(\d{2,4})\s*[x×]\s*(\d{2,4})$/i.exec(size.trim());
  if (!match) {
    throw new SizeError(
      `Unrecognized size "${size}". Use a preset (${Object.keys(SIZE_PRESETS).join(", ")}) ` +
        `or an explicit "WIDTHxHEIGHT" string such as "1536x1024".`,
    );
  }

  const width = Number(match[1]);
  const height = Number(match[2]);
  const problems: string[] = [];

  if (width > MAX_EDGE || height > MAX_EDGE) {
    problems.push(`each edge must be at most ${MAX_EDGE}px`);
  }
  if (width % 16 !== 0 || height % 16 !== 0) {
    problems.push(
      `both edges must be multiples of 16 (nearest valid: ${roundTo16(width)}x${roundTo16(height)})`,
    );
  }
  const ratio = Math.max(width / height, height / width);
  if (ratio > MAX_RATIO) {
    problems.push(`aspect ratio must not exceed 3:1 (got ${ratio.toFixed(2)}:1)`);
  }
  const pixels = width * height;
  if (pixels < MIN_PIXELS) {
    problems.push(`total pixels must be at least ${MIN_PIXELS.toLocaleString()} (got ${pixels.toLocaleString()})`);
  }
  if (pixels > MAX_PIXELS) {
    problems.push(`total pixels must be at most ${MAX_PIXELS.toLocaleString()} (got ${pixels.toLocaleString()})`);
  }

  if (problems.length > 0) {
    throw new SizeError(`Invalid size "${size}": ${problems.join("; ")}.`);
  }

  return `${width}x${height}`;
}

function roundTo16(n: number): number {
  const rounded = Math.round(n / 16) * 16;
  return Math.min(MAX_EDGE, Math.max(16, rounded));
}
