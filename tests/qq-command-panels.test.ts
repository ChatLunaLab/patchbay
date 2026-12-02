import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { patchPath } from '../src/manifest.ts'
import { applyPatchText } from '../src/patch.ts'

function writeShim(dir: string, name: string, code: string): void {
  const pkgDir = join(dir, 'node_modules', name)
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, main: 'index.cjs' }))
  writeFileSync(join(pkgDir, 'index.cjs'), code)
}

test('@satorijs/adapter-qq: syncCommandPanels and getGuildMemberList tolerate omitted proto3 list fields', { timeout: 30_000 }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'patchbay-qq-panels-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const target = join(dir, 'pkg')
  mkdirSync(target)
  const archive = execFileSync('npm', ['pack', '@satorijs/adapter-qq@4.14.1', '--pack-destination', dir, '--silent'], { encoding: 'utf8' }).trim()
  execFileSync('tar', ['-xzf', join(dir, archive), '-C', target, '--strip-components=1'])
  applyPatchText(target, readFileSync(patchPath({ name: '@satorijs/adapter-qq', version: '4.14.1' }), 'utf8'))

  writeShim(target, '@satorijs/core', `
    const chain = () => new Proxy(() => chain(), { get: () => () => chain() })
    class Bot {}
    class Adapter {}
    Adapter.WsClient = class WsClient {}
    class MessageEncoder {}
    const makeArray = (value) => Array.isArray(value) ? value : value == null ? [] : [value]
    module.exports = {
      Adapter,
      Binary: { fromHex: (s) => Buffer.from(s, 'hex') },
      Bot,
      MessageEncoder,
      Schema: chain(),
      Universal: { Channel: { Type: { DIRECT: 1 } } },
      h: Object.assign(() => ({}), {}),
      makeArray,
    }
  `)

  const runner = join(dir, 'run.cjs')
  writeFileSync(runner, `
    const assert = require('node:assert/strict')
    const { QQBot } = require(${JSON.stringify(join(target, 'lib/index.cjs'))})

    function makeBot(internal) {
      const warnings = []
      const bot = Object.create(QQBot.prototype)
      bot.config = { id: 'app-1' }
      bot.http = { isError: () => false }
      bot.logger = { warn: (...args) => warnings.push(args) }
      bot.internal = internal
      return { bot, warnings }
    }

    ;(async () => {
      // 1. Empty proto3 responses (omitted records and next_cursor) do not throw and create managed panels.
      const created = []
      {
        const { bot, warnings } = makeBot({
          async getPanels() { return { is_end: true } },
          async createPanel(payload) { created.push(payload); return { panel_id: 'p-new' } },
          async updatePanel() { throw new Error('unexpected updatePanel') },
          async deletePanel() { throw new Error('unexpected deletePanel') },
        })
        await bot.updateCommands([{ name: 'help', description: { '': 'Show help' } }])
        assert.deepEqual(warnings, [])
        assert.equal(created.length, 2)
        assert.deepEqual(created.map((p) => p.scope), ['group', 'c2c'])
        assert.deepEqual(created[0].panel, {
          items: [{ name: 'help', desc: 'Show help', type: 'command' }],
          remark: QQBot.panelRemark,
        })
      }

      // 2. Empty command list with {} response makes no writes and logs no warnings.
      {
        const { bot, warnings } = makeBot({
          async getPanels() { return {} },
          async createPanel() { throw new Error('unexpected createPanel') },
          async updatePanel() { throw new Error('unexpected updatePanel') },
          async deletePanel() { throw new Error('unexpected deletePanel') },
        })
        await bot.updateCommands([])
        assert.deepEqual(warnings, [])
      }

      // 3. Pagination honors next_cursor + is_end, ignores foreign/empty-panel records, skips unchanged
      //    panels regardless of key order or extra server fields, and deletes surplus managed panels.
      {
        const calls = { pages: [], updated: [], deleted: [], created: [] }
        const { bot, warnings } = makeBot({
          async getPanels({ scope, cursor }) {
            calls.pages.push({ scope, cursor })
            if (!cursor) {
              return {
                records: [
                  { panel_id: 'foreign-empty', scope, target_type: 'all' },
                  { panel_id: 'foreign-user', scope, target_type: 'all', panel: { remark: 'manual', items: [] } },
                  {
                    panel_id: 'managed-unchanged',
                    scope,
                    target_type: 'all',
                    panel: {
                      remark: QQBot.panelRemark,
                      items: [{ type: 'command', name: 'help', desc: 'Show help', only_admin: false }],
                    },
                  },
                ],
                next_cursor: 'page-2',
                is_end: false,
              }
            }
            return {
              records: [
                { panel_id: 'managed-surplus', scope, target_type: 'all', panel: { remark: QQBot.panelRemark, items: [] } },
              ],
              next_cursor: 'ignored-because-is-end',
              is_end: true,
            }
          },
          async updatePanel(id, payload) { calls.updated.push({ id, payload }); return { version: 2 } },
          async deletePanel(id) { calls.deleted.push(id) },
          async createPanel(payload) { calls.created.push(payload); return { panel_id: 'p-extra' } },
        })
        await bot.updateCommands([{ name: 'help', description: { '': 'Show help' } }])
        assert.deepEqual(warnings, [])
        assert.equal(calls.pages.length, 4)
        assert.deepEqual(calls.updated, [])
        assert.deepEqual(calls.created, [])
        assert.deepEqual(calls.deleted, ['managed-surplus', 'managed-surplus'])
      }

      // 4. Changed managed panel is updated in place without recreating.
      {
        const updated = []
        const { bot, warnings } = makeBot({
          async getPanels({ scope }) {
            return {
              records: [
                {
                  panel_id: 'managed-1',
                  scope,
                  target_type: 'all',
                  panel: { remark: QQBot.panelRemark, items: [{ type: 'command', name: 'old', desc: '' }] },
                },
              ],
              is_end: true,
            }
          },
          async updatePanel(id, payload) { updated.push({ id, payload }); return { version: 2 } },
          async deletePanel() { throw new Error('unexpected deletePanel') },
          async createPanel() { throw new Error('unexpected createPanel') },
        })
        await bot.updateCommands([{ name: 'help', description: { '': 'Show help' } }])
        assert.deepEqual(warnings, [])
        assert.equal(updated.length, 2)
        assert.deepEqual(updated[0], {
          id: 'managed-1',
          payload: { panel: { items: [{ name: 'help', desc: 'Show help', type: 'command' }], remark: QQBot.panelRemark } },
        })
      }

      // 5. getGuildMemberList tolerates omitted members/next_cursor.
      {
        const { bot } = makeBot({
          async getGuildMembers() { return {} },
        })
        assert.deepEqual(await bot.getGuildMemberList('g-1'), { data: [], next: undefined })
      }
    })().catch((error) => {
      console.error(error)
      process.exit(1)
    })
  `)

  execFileSync(process.execPath, [runner], { stdio: 'inherit' })
})
