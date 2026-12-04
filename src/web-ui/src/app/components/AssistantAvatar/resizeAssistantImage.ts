const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const AVATAR_PIXELS = 256;

async function loadImage(file: File): Promise<{ source: CanvasImageSource; width: number; height: number; cleanup: () => void }> {
  if ('createImageBitmap' in globalThis) {
    const bitmap = await createImageBitmap(file);
    return { source: bitmap, width: bitmap.width, height: bitmap.height, cleanup: () => bitmap.close() };
  }
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return { source: image, width: image.naturalWidth, height: image.naturalHeight, cleanup: () => URL.revokeObjectURL(url) };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}

/** Center-crops and bounds persisted avatars to one square 256px data URL. */
export async function resizeAssistantImage(file: File): Promise<string> {
  if (!file.type.startsWith('image/') || file.size > MAX_IMAGE_BYTES) {
    throw new Error('Unsupported assistant avatar image');
  }
  const image = await loadImage(file);
  try {
    const side = Math.min(image.width, image.height);
    if (!side) throw new Error('Invalid image');
    const canvas = document.createElement('canvas');
    canvas.width = AVATAR_PIXELS;
    canvas.height = AVATAR_PIXELS;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas is unavailable');
    context.drawImage(
      image.source,
      (image.width - side) / 2,
      (image.height - side) / 2,
      side,
      side,
      0,
      0,
      AVATAR_PIXELS,
      AVATAR_PIXELS,
    );
    return canvas.toDataURL('image/webp', 0.86);
  } finally {
    image.cleanup();
  }
}
