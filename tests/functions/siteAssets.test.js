import { describe, it, expect } from 'vitest'
import crypto from 'node:crypto'
import {
  validateUpload, sniffImageType, isAssetUrl, isValidAssetId, assetHeaders, etagMatches, imageDimensions,
  createUploadAssetHandler, createSiteAssetHandler, ASSET_MAX_BYTES,
} from '../../functions/lib/siteAssets.js'
import { roleCan } from '../../functions/lib/staffAccess.js'
import { createQueryDb, fakeRes } from './helpers/fakeQueryDb.js'

// 最小合法檔頭
const png = (w = 3, h = 2) => {
  const b = Buffer.alloc(40)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0)
  b.writeUInt32BE(13, 8); b.write('IHDR', 12, 'ascii'); b.writeUInt32BE(w, 16); b.writeUInt32BE(h, 20)
  return b
}
const jpeg = (w = 640, h = 480) => Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 0xff, w >> 8, w & 0xff, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
])
const webp = () => {
  const b = Buffer.alloc(32)
  b.write('RIFF', 0, 'ascii'); b.writeUInt32LE(24, 4); b.write('WEBP', 8, 'ascii'); b.write('VP8X', 12, 'ascii')
  b.writeUIntLE(1599, 24, 3); b.writeUIntLE(899, 27, 3)
  return b
}
const b64 = buf => buf.toString('base64')
const ID = 'a'.repeat(64)

describe('validateUpload', () => {
  it('jpeg/png/webp 以 magic bytes 驗證、id＝sha256、讀出寬高', () => {
    const v = validateUpload({ contentType: 'image/png', dataBase64: b64(png(3, 2)), kind: 'floorplan' })
    expect(v).toMatchObject({ ok: true, contentType: 'image/png', width: 3, height: 2, kind: 'floorplan', size: 40 })
    expect(v.id).toBe(crypto.createHash('sha256').update(png(3, 2)).digest('hex'))
    expect(validateUpload({ contentType: 'image/jpeg', dataBase64: b64(jpeg()) })).toMatchObject({ ok: true, width: 640, height: 480, kind: 'other' })
    expect(validateUpload({ dataBase64: 'data:image/webp;base64,' + b64(webp()), kind: 'banner' })).toMatchObject({ ok: true, contentType: 'image/webp', width: 1600, height: 900 })
  })
  it('拒絕：宣告與實際不符、非圖片、SVG/GIF、壞 base64、空、過大', () => {
    expect(validateUpload({ contentType: 'image/jpeg', dataBase64: b64(png()) })).toMatchObject({ ok: false, error: 'content-type-mismatch' })
    expect(validateUpload({ contentType: 'image/png', dataBase64: b64(Buffer.from('<html><script>alert(1)</script></html>')) })).toMatchObject({ ok: false, error: 'not-an-image' })
    expect(validateUpload({ contentType: 'image/svg+xml', dataBase64: b64(Buffer.from('<svg/>')) })).toMatchObject({ ok: false, status: 415 })
    expect(validateUpload({ contentType: 'image/gif', dataBase64: b64(Buffer.from('GIF89a........')) })).toMatchObject({ ok: false, status: 415 })
    expect(validateUpload({ contentType: 'image/png', dataBase64: '@@@@' })).toMatchObject({ ok: false, error: 'invalid-base64' })
    expect(validateUpload({ contentType: 'image/png', dataBase64: '' })).toMatchObject({ ok: false, error: 'missing-data' })
    expect(validateUpload({ contentType: 'image/png', dataBase64: 'data:image/jpeg;base64,' + b64(png()) })).toMatchObject({ ok: false, error: 'content-type-mismatch' })
    const big = Buffer.concat([png(), Buffer.alloc(ASSET_MAX_BYTES)])
    expect(validateUpload({ contentType: 'image/png', dataBase64: b64(big) })).toMatchObject({ ok: false, status: 413 })
    expect(validateUpload()).toMatchObject({ ok: false })
  })
  it('sniff／寬高對壞檔頭不丟錯', () => {
    expect(sniffImageType(Buffer.from('short'))).toBeNull()
    expect(imageDimensions(Buffer.from([0xff, 0xd8, 0xff, 0xff, 0xff]), 'image/jpeg')).toEqual({ width: null, height: null })
  })
})

describe('isAssetUrl', () => {
  it('只收 https://<host>/siteAsset?id=<64 hex>', () => {
    expect(isAssetUrl(`https://us-central1-x.cloudfunctions.net/siteAsset?id=${ID}`)).toBe(true)
    for (const bad of [
      `http://h/siteAsset?id=${ID}`, `https://h/siteAsset?id=${ID.slice(1)}`, `https://h/siteAsset?id=${ID}&x=1`,
      `https://h/other?id=${ID}`, `javascript:alert(1)//siteAsset?id=${ID}`, `https://h"onerror="x/siteAsset?id=${ID}`,
      'data:image/png;base64,AAAA', null, 42,
    ]) expect(isAssetUrl(bad)).toBe(false)
    expect(isValidAssetId(ID)).toBe(true)
    expect(isValidAssetId('A'.repeat(64))).toBe(false)
  })
})

describe('adminUploadAsset handler', () => {
  const build = (role, db) => createUploadAssetHandler({
    db, roleCan, requireStaff: async req => { if (!req.auth) throw Object.assign(Error('missing-auth-token'), { status: 401 }); return { role, email: 'staff@example.test' } },
    publicBaseUrl: () => 'https://fn.example.test',
  })
  const call = async (role, body, { db = createQueryDb().db, auth = true, method = 'POST' } = {}) => {
    const res = fakeRes()
    await build(role, db)({ method, body, auth }, res)
    return res
  }
  it('需要 settings.update：外場／訂位專員／廚房 403，未登入 401', async () => {
    const body = { contentType: 'image/png', dataBase64: b64(png()) }
    for (const role of ['floor', 'host', 'kitchen']) expect((await call(role, body)).code).toBe(403)
    expect((await call('manager', body, { auth: false })).code).toBe(401)
    expect((await call('manager', body, { method: 'GET' })).code).toBe(405)
  })
  it('店長上傳：寫 siteAssets/{sha256}、回 id/url；同一張再傳不重寫', async () => {
    const fake = createQueryDb()
    const body = { contentType: 'image/png', dataBase64: b64(png()), kind: 'banner' }
    const r1 = await call('manager', body, { db: fake.db })
    expect(r1.code).toBe(200)
    expect(r1.body.url).toBe(`https://fn.example.test/siteAsset?id=${r1.body.id}`)
    expect(isAssetUrl(r1.body.url)).toBe(true)
    const doc = fake.store.get('siteAssets').get(r1.body.id)
    expect(Buffer.isBuffer(doc.data)).toBe(true)
    expect(doc).toMatchObject({ contentType: 'image/png', size: 40, kind: 'banner', width: 3, height: 2, createdBy: 'staff@example.test' })
    const r2 = await call('manager', body, { db: fake.db })
    expect(r2.body).toMatchObject({ ok: true, id: r1.body.id, existed: true })
  })
  it('驗證失敗回對應狀態碼、不寫入', async () => {
    const fake = createQueryDb()
    const r = await call('manager', { contentType: 'image/png', dataBase64: b64(Buffer.from('not an image at all')) }, { db: fake.db })
    expect(r.code).toBe(415)
    expect(fake.store.get('siteAssets')?.size || 0).toBe(0)
  })
})

describe('siteAsset GET handler', () => {
  const setup = () => {
    const buf = png()
    const id = crypto.createHash('sha256').update(buf).digest('hex')
    const fake = createQueryDb({ siteAssets: { [id]: { data: buf, contentType: 'image/png', size: buf.length } } })
    return { fake, id, buf, handler: createSiteAssetHandler({ db: fake.db }) }
  }
  const get = async (handler, query, headers = {}, method = 'GET') => {
    const res = fakeRes()
    await handler({ method, query, get: n => headers[n.toLowerCase()] }, res)
    return res
  }
  it('200：圖片內容＋immutable 長快取、ETag、nosniff、CSP', async () => {
    const { handler, id, buf } = setup()
    const r = await get(handler, { id })
    expect(r.code).toBe(200)
    expect(Buffer.compare(r.body, buf)).toBe(0)
    expect(r.headers).toMatchObject({
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=31536000, immutable',
      ETag: `"${id}"`,
      'X-Content-Type-Options': 'nosniff',
    })
    expect(r.headers['Content-Security-Policy']).toContain("default-src 'none'")
  })
  it('If-None-Match 命中 → 304、不讀 Firestore', async () => {
    const { handler, id, fake } = setup()
    const r = await get(handler, { id }, { 'if-none-match': `W/"${id}"` })
    expect(r.code).toBe(304)
    expect(r.ended).toBe(true)
    expect(fake.calls.length).toBe(0)
    expect(r.headers.ETag).toBe(`"${id}"`)
  })
  it('id 不合法 400、查無 404、POST 405', async () => {
    const { handler } = setup()
    expect((await get(handler, { id: '../settings/main' })).code).toBe(400)
    expect((await get(handler, {})).code).toBe(400)
    expect((await get(handler, { id: ID })).code).toBe(404)
    expect((await get(handler, { id: ID }, {}, 'POST')).code).toBe(405)
  })
  it('etagMatches／assetHeaders', () => {
    expect(etagMatches(`"x", "${ID}"`, ID)).toBe(true)
    expect(etagMatches('"other"', ID)).toBe(false)
    expect(etagMatches(undefined, ID)).toBe(false)
    expect(assetHeaders('image/webp', ID)['Cache-Control']).toContain('immutable')
  })
})
