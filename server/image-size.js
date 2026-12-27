const ratios = new Set(['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9']);
const longEdges = { '1k': 1024, '2k': 2048, '4k': 3840 };
const minPixels = 655360;
const maxPixels = 8294400;
const unit = 16;

export function resolveImageSize(payload, provider, generationType, reference) {
  const ratio = payload.ratio || '1:1';
  if (payload.resolution == null && ratio !== 'original') {
    return { size: legacySize(payload), ratio };
  }
  const resolution = String(payload.resolution || '1k').toLowerCase();
  if (!Object.hasOwn(longEdges, resolution)) throw new Error('请选择 1K、2K 或 4K 分辨率。');
  if (!ratios.has(ratio) && ratio !== 'original') throw new Error('请选择支持的画幅比例。');
  if (provider.provider === 'xai' && (resolution === '4k' || ratio === 'original')) {
    throw new Error('请为 4K 或原图比例选择 GPT。');
  }
  if (ratio === 'original' && provider.magius && generationType === 'image-to-image' && reference) {
    return { resolution, ratio, size: 'auto' };
  }
  const [width, height] = ratio === 'original' ? [reference?.width, reference?.height] : ratio.split(':').map(Number);
  if (ratio === 'original' && (generationType !== 'image-to-image' || !width || !height)) {
    throw new Error('跟随原图比例需要上传至少一张有效参考图。');
  }
  if (![width, height].every((side) => Number.isSafeInteger(side) && side > 0) || width / height > 3 || height / width > 3) {
    throw new Error('原图比例需在 1:3 到 3:1 之间。');
  }
  const shape = Math.max(width, height) / Math.min(width, height);
  const pixelTarget = Math.min(3840, Math.max(longEdges[resolution], Math.sqrt(minPixels * shape)));
  const long = Math.min(Math.floor(Math.sqrt(maxPixels * shape) / unit) * unit, Math.ceil(pixelTarget / unit) * unit);
  const idealShort = Math.round(long / shape / unit) * unit;
  const minShort = Math.ceil(Math.max(long / 3, minPixels / long) / unit) * unit;
  const maxShort = Math.floor(Math.min(long, maxPixels / long) / unit) * unit;
  const short = Math.min(Math.max(idealShort, minShort), maxShort);
  const size = width >= height ? long + 'x' + short : short + 'x' + long;
  return { resolution, ratio, size };
}

function legacySize({ size, ratio }) {
  if (/^\d{2,4}x\d{2,4}$/.test(size || '')) return size;
  if (ratio === '16:9') return '1536x864';
  if (ratio === '9:16') return '864x1536';
  if (ratio === '4:3') return '1280x960';
  return '1024x1024';
}

export function xaiImageSizeParams(job) {
  if (job.resolution) return { resolution: job.resolution, aspect_ratio: job.ratio };
  const [width, height] = legacySize(job).split('x').map(Number);
  const knownRatio = [...ratios].find((ratio) => {
    const [w, h] = ratio.split(':').map(Number);
    return width * h === height * w;
  });
  return { aspect_ratio: knownRatio || (width > height ? '16:9' : '9:16'), resolution: Math.max(width, height) >= 1800 ? '2k' : '1k' };
}
