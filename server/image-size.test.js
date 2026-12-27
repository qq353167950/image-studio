import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveImageSize, xaiImageSizeParams } from './image-size.js';

const gpt = { provider: 'openai' };
const grok = { provider: 'xai' };
const generate = (resolution, ratio, provider = gpt) => resolveImageSize({ resolution, ratio }, provider, 'text-to-image');

const presets = {
  '1:1': 1,
  '16:9': 16 / 9,
  '9:16': 9 / 16,
  '4:3': 4 / 3,
  '3:4': 3 / 4,
  '3:2': 3 / 2,
  '2:3': 2 / 3,
  '21:9': 21 / 9
};

for (const [ratio, expected] of Object.entries(presets)) {
  test('按三档分辨率生成合规尺寸 ' + ratio, () => {
    let previousPixels = 0;
    for (const resolution of ['1k', '2k', '4k']) {
      const result = generate(resolution, ratio);
      assert.equal(result.resolution, resolution);
      assert.equal(result.ratio, ratio);
      const [width, height] = result.size.split('x').map(Number);
      assert.equal(width % 16, 0);
      assert.equal(height % 16, 0);
      assert.ok(Math.max(width, height) <= 3840);
      const pixels = width * height;
      assert.ok(pixels >= 655360 && pixels <= 8294400);
      assert.ok(pixels > previousPixels);
      assert.ok(Math.abs((width / height) / expected - 1) < 0.02);
      previousPixels = pixels;
    }
  });
}

test('保留常用尺寸和大写分辨率输入', () => {
  assert.equal(generate('1K', '1:1').size, '1024x1024');
  assert.equal(generate('2k', '16:9').size, '2048x1152');
  assert.equal(generate('4k', '16:9').size, '3840x2160');
  assert.equal(generate('4k', '9:16').size, '2160x3840');
});

test('原图比例使用第一张参考图宽高', () => {
  const result = resolveImageSize({ resolution: '4k', ratio: 'original' }, gpt, 'image-to-image', { width: 3200, height: 1800 });
  assert.deepEqual(result, { resolution: '4k', ratio: 'original', size: '3840x2160' });
});

test('拒绝无效分辨率、比例或参考图尺寸', () => {
  assert.throws(() => generate('8k', '1:1'), /分辨率/);
  assert.throws(() => generate('2k', 'toString'), /比例/);
  assert.throws(() => generate('2k', 'original'), /参考图/);
  const payload = { resolution: '2k', ratio: 'original' };
  assert.throws(() => resolveImageSize(payload, gpt, 'image-to-image'), /参考图/);
  assert.throws(() => resolveImageSize(payload, gpt, 'image-to-image', { width: 400, height: 100 }), /1:3 到 3:1/);
});

test('Grok 使用独立的分辨率和比例字段', () => {
  assert.deepEqual(xaiImageSizeParams(generate('2k', '3:4', grok)), { resolution: '2k', aspect_ratio: '3:4' });
  assert.throws(() => generate('4k', '1:1', grok), /GPT/);
  assert.deepEqual(xaiImageSizeParams(generate('2k', '21:9', grok)), { resolution: '2k', aspect_ratio: '21:9' });
  assert.throws(() => generate('2k', 'original', grok), /GPT/);
});

test('保留旧尺寸请求的兼容入口', () => {
  assert.equal(resolveImageSize({ size: '1024x1024' }, gpt, 'text-to-image').size, '1024x1024');
});
