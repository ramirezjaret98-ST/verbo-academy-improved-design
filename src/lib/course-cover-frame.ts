export type CourseCoverFrame = {
  fit: "cover" | "contain";
  x: number;
  y: number;
  zoom: number;
};

export const DEFAULT_COURSE_COVER_FRAME: CourseCoverFrame = { fit: "cover", x: 50, y: 50, zoom: 1 };

export function readCourseCoverFrame(value: unknown): CourseCoverFrame | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { fit, x, y, zoom } = value as Partial<CourseCoverFrame>;
  const inRange = (number: unknown, min: number, max: number): number is number =>
    typeof number === "number" && Number.isFinite(number) && number >= min && number <= max;
  if ((fit === "cover" || fit === "contain") && inRange(x, 0, 100) && inRange(y, 0, 100) && inRange(zoom, 1, 3)) {
    return { fit, x, y, zoom };
  }
  return undefined;
}

export function courseCoverImageStyle(frame = DEFAULT_COURSE_COVER_FRAME) {
  const position = `${frame.x}% ${frame.y}%`;
  return { objectFit: frame.fit, objectPosition: position, transformOrigin: position, transform: `scale(${frame.zoom})` };
}
