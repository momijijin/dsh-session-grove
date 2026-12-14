import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { readBoundedBody } from '../../src/host/http/wire.js'

test('bounded reader preserves request bytes across chunks when opted in', async () => {
  const chunks = [Buffer.from([0xef]), Buffer.from([0xbf, 0xbd, 0xff])]
  assert.deepEqual(await readBoundedBody(Readable.from(chunks), 4, { raw: true }), {
    bytes: Buffer.from([0xef, 0xbf, 0xbd, 0xff]),
  })
  assert.deepEqual(await readBoundedBody(Readable.from(chunks), 3, { raw: true }), { tooLarge: true })
  assert.deepEqual(await readBoundedBody(Readable.from(chunks), 4), { text: '\uFFFD\uFFFD' })
})
