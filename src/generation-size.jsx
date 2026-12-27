import React from 'react';
import { resolveImageSize } from '../server/image-size.js';

const resolutions = ['1k', '2k', '4k'];
const ratios = [
  { value: '1:1', label: '1:1方图（头像/通用正方）' },
  { value: '16:9', label: '16:9横屏（桌面壁纸/视频封面）' },
  { value: '9:16', label: '9:16竖屏（手机壁纸/短视频）' },
  { value: '4:3', label: '4:3横图（经典画幅/插画）' },
  { value: '3:4', label: '3:4竖图（小红书/人像海报）' },
  { value: '3:2', label: '3:2横图（摄影宽幅）' },
  { value: '2:3', label: '2:3竖图（角色立绘/书封）' },
  { value: '21:9', label: '21:9超宽屏（电影宽银幕）' },
  { value: 'original', label: '自定义（跟随原图比例）' }
];

function supportsRatio(provider, generationType, value) {
  if (value === 'original') return generationType === 'image-to-image' && provider?.supportsImageToImage;
  return ratios.some((option) => option.value === value);
}

export function sizeForProvider(form, provider, generationType) {
  return {
    resolution: resolutions.includes(form.resolution) ? form.resolution : '2k',
    ratio: supportsRatio(provider, generationType, form.ratio) ? form.ratio : '1:1'
  };
}

export function validateGenerationSize(form, provider) {
  if (!resolutions.includes(form.resolution)) return '当前模型入口不支持所选分辨率。';
  if (!supportsRatio(provider, form.generationType, form.ratio)) return '当前生成方式不支持所选比例。';
  try {
    resolveImageSize(form, provider, form.generationType, form.inputImages[0]);
  } catch (error) {
    return error.message;
  }
  return '';
}

export function GenerationSizePicker({ form, selected, onChange }) {
  const reference = form.inputImages[0];
  const requestSize = selected && !(selected.magius && form.ratio === 'original') && !validateGenerationSize(form, selected)
    ? resolveImageSize(form, selected, form.generationType, reference).size.replace('x', ' × ')
    : '';

  return (
    <>
      <div className="generation-size-grid">
        <label className="field">
          <span>分辨率</span>
          <select value={form.resolution} onChange={(event) => onChange({ resolution: event.target.value })}>
            {resolutions.map((value) => <option key={value} value={value}>{value.toUpperCase()}</option>)}
          </select>
        </label>
        <label className="field">
          <span>图片比例</span>
          <select value={form.ratio} onChange={(event) => onChange({ ratio: event.target.value })}>
            {ratios.map(({ value, label }) => {
              const usable = supportsRatio(selected, form.generationType, value);
              const displayLabel = value === 'original' && form.generationType !== 'image-to-image'
                ? '自定义（跟随原图比例，仅图生图可用）'
                : label;
              return <option key={value} value={value} disabled={!usable}>{displayLabel}</option>;
            })}
          </select>
        </label>
      </div>
      {requestSize ? <p className="reference-info" aria-live="polite">请求尺寸 {requestSize} 像素</p> : null}
      {selected?.magius ? <p className="reference-info">Magius 会按上游原生画幅出图，实际像素可能与所选分辨率不同。</p> : null}
      {form.ratio === 'original' ? <p className="reference-info" role="status">{reference
        ? (selected?.magius ? '由 Magius 按参考图决定输出比例和尺寸。' : '输出将跟随第一张参考图的比例。')
        : '请上传参考图。'}</p> : null}
    </>
  );
}
