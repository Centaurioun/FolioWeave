export function estimateFrameFit(pixels: { width: number; height: number },
  frame: { width: number; height: number }, mode: 'cover' | 'contain') {
  const x = frame.width / pixels.width, y = frame.height / pixels.height;
  if (![pixels.width, pixels.height, frame.width, frame.height, x, y].every(n => Number.isFinite(n) && n > 0)) return null;
  const scale = mode === 'cover' ? Math.max(x, y) : Math.min(x, y);
  const width = pixels.width * scale, height = pixels.height * scale;
  const ppi = 72 / scale;
  if (![width, height, ppi].every(Number.isFinite)) return null;
  const round = (n: number) => Math.round(n * 100) / 100;
  const difference = round(100 * (1 - Math.min(x, y) / Math.max(x, y)));
  return {
    estimatedPpi: Math.floor(ppi), croppedPercent: mode === 'cover' ? difference : 0,
    emptyPercent: mode === 'contain' ? difference : 0,
    centeredPoints: { left: round((frame.width - width) / 2), top: round((frame.height - height) / 2),
      width: round(width), height: round(height) },
  };
}
