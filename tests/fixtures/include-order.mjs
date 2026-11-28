import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { Context } from 'cordis'
import Loader from '@cordisjs/plugin-loader'
import Include from '@cordisjs/plugin-include'

const directory = new URL('.', import.meta.url)
const file = new URL('app.json', directory)
const write = (...ids) => writeFileSync(file, JSON.stringify(ids.map((id) => ({ id, name: 'cordis:fixture' }))))
const read = () => JSON.parse(readFileSync(file, 'utf8')).map((entry) => entry.id)
write('first', 'second', 'third', 'fourth')

const ctx = new Context()
await ctx.plugin(Loader, { baseUrl: directory.href })
ctx.loader.builtins['fixture'] = { apply() {} }
ctx.loader.builtins['include'] = Include
await ctx.loader.root.create({ id: 'app', name: 'cordis:include', config: { path: file.href } })
await ctx.loader.await()
const tree = ctx.loader.resolve('app').subtree
const live = () => tree.root.data.map((entry) => entry.id)

try {
  await tree.update('first', {}, null, 3)
  await tree.flush()
  assert.deepEqual(read(), ['second', 'third', 'fourth', 'first'])

  write('second', 'added', 'third', 'fourth', 'first')
  await tree.update('first', {}, null, 1)
  await tree.flush()
  const merged = ['second', 'added', 'first', 'third', 'fourth']
  assert.deepEqual(read(), merged)
  assert.deepEqual(live(), merged)

  write('first', 'added', 'second', 'third', 'fourth')
  await tree.update('first', {}, null, 4)
  await tree.flush()
  const conflict = ['first', 'added', 'second', 'third', 'fourth']
  assert.deepEqual(read(), conflict)
  assert.deepEqual(live(), conflict)
} finally {
  await ctx.fiber.dispose()
}
