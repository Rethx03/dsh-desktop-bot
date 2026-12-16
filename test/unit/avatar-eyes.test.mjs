import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PET_EYE_COLORS,
  normalizePetEyes,
} from '../../src/core/avatar-eyes.js';

test('形象眼睛：默认填充、颜色非法回退白色，镂空只保留 mode', () => {
  assert.deepEqual(normalizePetEyes(undefined), { mode: 'fill', color: '#ffffff' });
  assert.deepEqual(normalizePetEyes(null), { mode: 'fill', color: '#ffffff' });
  assert.deepEqual(normalizePetEyes({}), { mode: 'fill', color: '#ffffff' });
  assert.deepEqual(normalizePetEyes({ mode: 'nope' }), { mode: 'fill', color: '#ffffff' });
  assert.deepEqual(normalizePetEyes({ mode: 'fill', color: '#FFD166' }), { mode: 'fill', color: '#ffd166' });
  // Blobmark 只认 6 位十六进制：简写和颜色名都会被它回退成白色，这里提前收敛。
  assert.deepEqual(normalizePetEyes({ mode: 'fill', color: '#fff' }), { mode: 'fill', color: '#ffffff' });
  assert.deepEqual(normalizePetEyes({ mode: 'fill', color: 'red' }), { mode: 'fill', color: '#ffffff' });
  assert.deepEqual(normalizePetEyes({ mode: 'cutout', color: '#ffd166' }), { mode: 'cutout' });
  assert.equal(PET_EYE_COLORS.every((option) => /^#[0-9a-f]{6}$/.test(option.id)), true);
});
