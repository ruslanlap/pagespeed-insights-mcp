import { parseDataUriImage } from "./formatters.js";
import type { BoundingRect, ElementNode, ScreenshotData } from "./types.js";

export async function annotateFullPageScreenshot(
  fullPage: { screenshot: ScreenshotData; nodes: Record<string, unknown> } | null,
  lcp: ElementNode | null,
  shifts: ElementNode[]
): Promise<{ type: "image"; data: string; mimeType: string } | null> {
  if (!fullPage) return null;
  const { screenshot, nodes } = fullPage;
  // Lighthouse's full-page node map is keyed by lhId. Audit boundingRect values
  // can be from a different layout or frame; never use them as a fallback here.
  const mappedRect = (node: ElementNode | null): Partial<BoundingRect> | undefined => {
    const id = node?.lhId;
    return id && Object.hasOwn(nodes, id) ? nodes[id] as Partial<BoundingRect> : undefined;
  };
  const regions = [
    { rect: mappedRect(lcp), color: "#00ff00" },
    ...shifts.map(node => ({ rect: mappedRect(node), color: "#ff0000" })),
  ];
  if (!regions.some(({ rect }) => rect)) return null;
  const image = parseDataUriImage(screenshot.data);
  if (!image || !/^image\/(jpeg|png|webp)$/.test(image.mimeType)) return null;
  const { width: cssWidth, height: cssHeight } = screenshot;
  if (!Number.isFinite(cssWidth) || !Number.isFinite(cssHeight) || cssWidth <= 0 || cssHeight <= 0) return null;

  // Only the optional overlay needs a working native decoder. Keep the original
  // final screenshot if the platform, source image or coordinate space is unsupported.
  try {
    const { default: sharp } = await import("sharp");
    const raster = sharp(Buffer.from(image.data, "base64"), { limitInputPixels: 25_000_000 });
    const { width, height, format, orientation } = await raster.metadata();
    if (`image/${format}` !== image.mimeType || (orientation && orientation !== 1)) return null;
    const scaleX = width / cssWidth;
    const scaleY = height / cssHeight;
    if (Math.abs(cssHeight * scaleX - height) > 1) return null;

    const boxes = regions.flatMap(({ rect, color }) => {
      const { left, top, width: w, height: h } = rect ?? {};
      if (typeof left !== "number" || typeof top !== "number" || typeof w !== "number" || typeof h !== "number"
        || ![left, top, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return [];
      const x1 = Math.max(0, Math.floor(left * scaleX));
      const y1 = Math.max(0, Math.floor(top * scaleY));
      const x2 = Math.min(width, Math.ceil((left + w) * scaleX));
      const y2 = Math.min(height, Math.ceil((top + h) * scaleY));
      if (x1 >= x2 || y1 >= y2) return [];
      return `<rect x="${x1}" y="${y1}" width="${x2 - x1}" height="${y2 - y1}" stroke="${color}"/>`;
    });
    if (!boxes.length) return null;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" fill="none" stroke-width="2">${boxes.join("")}</svg>`;
    const output = await raster.composite([{ input: Buffer.from(svg) }]).png().toBuffer();
    return { type: "image", data: output.toString("base64"), mimeType: "image/png" };
  } catch {
    return null; // undecodable image or sharp unavailable on this platform
  }
}
