import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isAtLeast } from '../dist/shared/semver.js'
import { isAtLeastText, readPluginFloor } from '../scripts/host-cli.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

test('host-cli semver 与共享实现一致，且不设宿主版本上界', () => {
  const samples = ['0.2.9', '0.3.0-rc.4', '0.3.0-rc.5', '0.3.0-rc.6', '0.3.0-rc.10', '0.3.0', '0.4.0-alpha.1', '1.0.0', '2.5.0', '99.0.0']
  for (const a of samples) {
    for (const b of samples) {
      assert.equal(isAtLeastText(a, b), isAtLeast(a, b), `${a} >= ${b}`)
    }
  }
  assert.equal(isAtLeastText('0.3.0-rc.4', '0.3.0-rc.5'), false)
  assert.equal(isAtLeastText('0.3.0-rc.5', '0.3.0-rc.5'), true)
  assert.equal(isAtLeastText('0.4.0-alpha.1', '0.3.0-rc.5'), true)
  assert.equal(isAtLeastText('99.0.0', '0.3.0-rc.5'), true)
  assert.equal(isAtLeastText('not-a-version', '0.3.0-rc.5'), null)
})

test('host-cli readPluginFloor 读取 engines.dsh 下界并在缺失时回退', () => {
  assert.equal(readPluginFloor(join(ROOT, 'package.json')), '0.3.0-rc.5')
  assert.equal(readPluginFloor(join(ROOT, 'no-such-file.json')), '0.3.0-rc.5')
})