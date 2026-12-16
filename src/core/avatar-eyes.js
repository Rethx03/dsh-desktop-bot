/**
 * 形象眼睛配置的取值域与归一化。
 *
 * Blobmark 的眼睛只认 6 位十六进制颜色；默认使用白色填充（旧版未保存眼睛
 * 设置的用户升级后也会得到这一默认，可在设置里切回镂空或改色）。
 * 工作台、桌宠和服务端共用这一份规则，避免某一边写入引擎不接受的取值。
 */

export const PET_EYE_DEFAULT_COLOR = '#ffffff';

/** 设置里给的眼睛色板；取色器里的自定义颜色同样要求 `#rrggbb`。 */
export const PET_EYE_COLORS = [
  { id: '#ffffff', label: '白色' },
  { id: '#1c1c1e', label: '墨黑' },
  { id: '#ffd166', label: '柠檬黄' },
  { id: '#ff9eb5', label: '蜜桃粉' },
  { id: '#7fd4ff', label: '天青' },
  { id: '#7be0b5', label: '薄荷绿' },
  { id: '#c3a6ff', label: '薰衣草' },
  { id: '#ff8a5b', label: '珊瑚橙' },
];

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/**
 * 眼睛外观归一化：默认填充，镂空时只保留 mode。
 *
 * Blobmark 只认 `#rrggbb`，颜色缺失或非法都会回退成白色；这里提前收敛成合法值。
 */
export function normalizePetEyes(value) {
  if (value?.mode === 'cutout') return { mode: 'cutout' };
  const color = typeof value?.color === 'string' && HEX_COLOR.test(value.color)
    ? value.color.toLowerCase()
    : PET_EYE_DEFAULT_COLOR;
  return { mode: 'fill', color };
}
