import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { demoAvailable, garments, publicAssets } from './catalog.ts'
import { fileLimit, hash, InputError, prepare, uploaded } from './images.ts'
import { enabled, provider, startWorker, submit } from './provider.ts'
import { db, imageDir, liveJob, lockTime, metric, one, present, publicDir, saveImage, session, source, sweep,
  transaction, utcDay, type Job, type PreparedImage } from './storage.ts'

const consentVersion = provider === 'volcengine' ? 'volcengine-v1' : '2026-12-05-v1'
const notFound = () => new InputError(404, 'NOT_FOUND', '资料不存在或已过期。')
const sessionEnded = () => new InputError(401, 'SESSION_EXPIRED', '会话已结束，请刷新后重新选图。')
const production = process.env.NODE_ENV === 'production'
function quota(value: string | undefined, fallback: number) {
  if (value === undefined) return fallback
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error('每日名额必须为非负整数')
  return Number(value)
}
const dailyLimit = quota(process.env.DAILY_LIMIT, production ? 0 : 10)
const sessionLimit = quota(process.env.SESSION_DAILY_LIMIT, 3)
const cookieAttrs = '; Path=/; HttpOnly; SameSite=Lax' + (production ? '; Secure' : '')
function json(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value))
}
async function readBody(req: IncomingMessage, limit: number) {
  const huge = () => new InputError(413, 'BODY_LIMIT', '上传内容过大，请选择每张不超过 10 MiB 的图片。')
  if (Number(req.headers['content-length']) > limit) throw huge()
  let length = 0
  const chunks: Buffer[] = []
  for await (const part of req) {
    length += part.length
    if (length > limit) throw huge()
    chunks.push(part)
  }
  return Buffer.concat(chunks, length)
}
async function form(req: IncomingMessage) {
  const type = req.headers['content-type'] || ''
  if (!/^multipart\/form-data\s*;/i.test(type)) throw new InputError(415, 'FORM_REQUIRED', '请使用图片上传表单。')
  const data = await readBody(req, fileLimit * 2 + 65536)
  try {
    const body = await new Response(new Uint8Array(data), { headers: { 'Content-Type': type } }).formData()
    for (const key of body.keys()) if (body.getAll(key).length > 1) throw Error()
    return body
  } catch { throw new InputError(400, 'INVALID_FORM', '图片上传表单不完整，请重新选择。') }
}
type StoredInput = { id: string, digest: string }
async function createJob(sid: string, body: FormData) {
  const op = body.get('operationId')
  if (typeof op !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(op)) throw new InputError(400, 'INVALID_OPERATION', '请重新发起这次试穿。')
  if (body.get('consentVersion') !== consentVersion) throw new InputError(400, 'CONSENT_REQUIRED', '请阅读当前处理说明并确认图片使用权。')
  const personFile = body.get('person')
  const personRef = body.get('personImageId')
  const garmentFile = body.get('garment')
  const garmentRef = body.get('garmentId')
  if ((personFile instanceof File) === (typeof personRef === 'string' && !!personRef)) {
    throw new InputError(400, 'PERSON_REQUIRED', '请选择一张我的照片。')
  }
  if ((garmentFile instanceof File) === (typeof garmentRef === 'string' && !!garmentRef)) {
    throw new InputError(400, 'GARMENT_REQUIRED', '请选择一件精选商品或上传一张商品图。')
  }
  let personImage: PreparedImage | undefined
  let reusable: StoredInput | undefined
  if (personFile instanceof File) personImage = await uploaded(personFile, '我的照片')
  else {
    reusable = one<StoredInput>("SELECT id,digest FROM images WHERE id=? AND session_id=? AND kind='person'", String(personRef), sid)
    if (!reusable) throw notFound()
  }
  const upload = garmentFile instanceof File ? await uploaded(garmentFile, '商品图') : null
  const item = garments.find(g => g.id === garmentRef)
  // A retried catalog selection still refers to its original snapshot after a catalog edit.
  const fingerprint = hash(JSON.stringify([personImage?.digest || reusable!.digest,
    upload ? ['upload', upload.digest] : ['catalog', garmentRef]]))
  function previousJob() {
    if (!session(sid)) throw sessionEnded()
    const job = one<Job>('SELECT * FROM jobs WHERE session_id=? AND operation=?', sid, String(op))
    if (job && job.fingerprint !== fingerprint) throw new InputError(409, 'OPERATION_CONFLICT', '这次操作对应的图片已改变，请重新发起试穿。')
    return job
  }
  const existing = previousJob()
  if (existing) return { job: existing, fresh: false }
  if (!upload && !item) throw new InputError(400, 'GARMENT_UNAVAILABLE', '这件商品暂不可试穿，请重新选衣。')
  const garmentImage = upload || await prepare(readFileSync(publicAssets.get(item!.image)!), '商品图')
  const result = transaction(() => {
    const previous = previousJob()
    if (previous) return { job: previous, fresh: false }
    if (!enabled) {
      throw new InputError(503, 'SERVICE_DISABLED', '真实试穿暂未开放。')
    }
    const now = Date.now()
    const active = one<Job>(`SELECT * FROM jobs WHERE session_id=? AND created_at>? AND status IN ('submitting','processing','uncertain')`, sid, now - lockTime)
    if (active) throw new InputError(409, 'ACTIVE_JOB', '已有试穿正在处理，请先查看当前任务。')
    const day = utcDay()
    const used = one<{ used: number }>('SELECT used FROM daily_quota WHERE day=?', day)?.used || 0
    if (used >= dailyLimit) throw new InputError(429, 'DAILY_LIMIT', '当前试穿名额已用完，请明天再试。')
    const count = one<{ n: number }>('SELECT coalesce(sum(charged),0) AS n FROM jobs WHERE session_id=? AND day=?', sid, day)!.n
    if (count >= sessionLimit) throw new InputError(429, 'SESSION_LIMIT', '本会话今天的试穿名额已用完，请明天再试。')
    const id = randomUUID()
    const personId = reusable?.id || saveImage(sid, 'person', personImage!)
    const garmentId = saveImage(sid, 'garment', garmentImage)
    const name = item ? (item.name.includes(item.color) ? item.name : item.name + ' · ' + item.color) : '我上传的 T 恤'
    db.prepare(`INSERT INTO jobs(id,session_id,operation,fingerprint,status,created_at,person_id,garment_image,garment_id,
      garment_version,garment_name,day) VALUES(?,?,?,?,'submitting',?,?,?,?,?,?,?)`)
      .run(id, sid, op, fingerprint, now, personId, garmentId, item?.id || null, item?.version || null, name, day)
    db.prepare('UPDATE sessions SET consent=? WHERE id=?').run(consentVersion, sid)
    db.prepare('INSERT INTO daily_quota VALUES(?,1) ON CONFLICT(day) DO UPDATE SET used=used+1').run(day)
    metric(item ? 'catalog' : 'upload', 'submitted')
    const job = liveJob(id)
    if (!job) throw sessionEnded()
    return { job, fresh: true }
  })
  if (result.fresh) setImmediate(() => { void submit(result.job.id) })
  return result
}
const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.woff': 'font/woff' }
function staticFile(path: string, res: ServerResponse, head: boolean) {
  let file = publicAssets.get(path)
  if (!file) {
    if (path.startsWith('/assets/') || path.includes('\\') || path.includes(':') || path.split('/').some(p => p.startsWith('.'))) throw notFound()
    try {
      file = realpathSync(resolve(publicDir, '.' + (path === '/' ? '/index.html' : path)))
      const rel = relative(realpathSync(publicDir), file)
      if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw notFound()
    } catch { throw notFound() }
  }
  const type = mime[extname(file).toLowerCase()]
  if (!type || !statSync(file, { throwIfNoEntry: false })?.isFile()) throw notFound()
  res.setHeader('Content-Type', type)
  res.end(head ? undefined : readFileSync(file))
}
const helpful = ['有帮助', '没帮助', '还说不准']
const issues = ['颜色偏差', '领口或袖型不符', '图案失真', '人物变化', '其他']
async function route(req: IncomingMessage, res: ServerResponse) {
  const method = req.method
  let path: string
  try { path = decodeURIComponent((req.url || '/').split('?')[0]) } catch { throw notFound() }
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  res.setHeader('Cache-Control', 'no-store')
  if (!path.startsWith('/api/')) {
    if (method !== 'GET' && method !== 'HEAD') throw notFound()
    return staticFile(path, res, method === 'HEAD')
  }
  if (method !== 'GET' && method !== 'HEAD' && (req.headers['sec-fetch-site'] === 'cross-site' ||
      (req.headers.origin && ![`http://${req.headers.host}`, `https://${req.headers.host}`].includes(req.headers.origin)))) {
    throw new InputError(403, 'ORIGIN_DENIED', '请在试衣间页面内操作。')
  }
  if (path === '/api/garments' && method === 'GET') return json(res, 200, { garments, demoAvailable })
  const sid = /(?:^|;\s*)tryon_session=([a-f0-9-]{36})(?:;|$)/.exec(req.headers.cookie || '')?.[1] || ''
  let owner = session(sid)
  if (path === '/api/session' && method === 'GET') {
    if (!owner) {
      const id = randomUUID()
      const now = Date.now()
      db.prepare('INSERT INTO sessions(id,created_at,expires_at) VALUES(?,?,?)').run(id, now, now + 86_400_000)
      res.setHeader('Set-Cookie', 'tryon_session=' + id + '; Max-Age=86400' + cookieAttrs)
      owner = session(id)!
    }
    const job = one<Job>('SELECT * FROM jobs WHERE session_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1', owner.id)
    return json(res, 200, { job: job ? present(job) : null, expiresAt: owner.expires_at, live: enabled, consentVersion, provider })
  }
  if (path === '/api/session' && method === 'DELETE') {
    if (sid) db.prepare('DELETE FROM sessions WHERE id=?').run(sid)
    sweep()
    res.setHeader('Set-Cookie', 'tryon_session=; Max-Age=0' + cookieAttrs)
    return res.writeHead(204).end()
  }
  if (!owner) throw method === 'POST' && path === '/api/tryons' ? sessionEnded() : notFound()
  if (path === '/api/demo/viewed' && method === 'POST' && demoAvailable) {
    transaction(() => {
      if (db.prepare('UPDATE sessions SET demo_viewed=1 WHERE id=? AND demo_viewed=0').run(sid).changes) metric('catalog', 'viewed', '', 'demo')
    })
    return res.writeHead(204).end()
  }
  if (path === '/api/tryons' && method === 'POST') {
    const result = await createJob(sid, await form(req))
    return json(res, result.fresh ? 202 : 200, { job: present(result.job) })
  }
  const image = /^\/api\/images\/([a-f0-9-]{36})$/.exec(path)
  if (image && method === 'GET') {
    if (!one('SELECT id FROM images WHERE id=? AND session_id=?', image[1], sid)) throw notFound()
    res.setHeader('Content-Type', 'image/jpeg')
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    return res.end(readFileSync(join(imageDir, image[1] + '.jpg')))
  }
  const match = /^\/api\/tryons\/([a-f0-9-]{36})(?:\/(viewed|feedback))?$/.exec(path)
  if (!match) throw notFound()
  const job = liveJob(match[1])
  if (!job || job.session_id !== sid) throw notFound()
  if (method === 'GET' && !match[2]) return json(res, 200, { job: present(job) })
  if (method === 'POST' && match[2] === 'viewed') {
    if (job.status !== 'succeeded') throw new InputError(409, 'RESULT_REQUIRED', '请先查看生成结果。')
    transaction(() => {
      const changed = db.prepare('UPDATE jobs SET viewed=1,viewed_at=? WHERE id=? AND viewed=0').run(Date.now(), job.id)
      if (changed.changes) metric(source(job), 'viewed')
    })
  } else if (method === 'PUT' && match[2] === 'feedback') {
    if (!job.viewed || job.status !== 'succeeded') throw new InputError(409, 'VIEW_REQUIRED', '请先查看生成结果。')
    const raw = await readBody(req, 2048)
    let value
    try { value = JSON.parse(raw.toString('utf8')) } catch { throw new InputError(400, 'INVALID_JSON', '反馈格式有误。') }
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !['helpful','issue'].includes(k)) ||
        (value.helpful != null && !helpful.includes(value.helpful)) || (value.issue != null && !issues.includes(value.issue))) {
      throw new InputError(400, 'INVALID_FEEDBACK', '请选择已有的反馈选项。')
    }
    if (!liveJob(job.id)) throw notFound()
    db.prepare('UPDATE jobs SET helpful=?,issue=?,feedback_at=? WHERE id=?').run(value.helpful ?? null, value.issue ?? null,
      value.helpful || value.issue ? Date.now() : null, job.id)
  } else throw notFound()
  const updated = liveJob(job.id)
  if (!updated) throw notFound()
  return json(res, 200, { job: present(updated) })
}
sweep()
setInterval(sweep, 15 * 60_000).unref()
startWorker()
if (!enabled) console.info('tryon_offline', provider, process.env.TRYON_ENABLED !== 'true' ? 'switch_off' : 'credentials_or_test_endpoint_missing')
const server = createServer((req, res) => {
  route(req, res).catch(error => {
    if (error instanceof InputError) return json(res, error.status, { error: error.message, code: error.code })
    console.error('request_failed')
    json(res, 500, { error: '暂时无法处理请求，请稍后再试。', code: 'INTERNAL' })
  })
})
const host = process.env.HOST || '127.0.0.1'
server.listen(Number(process.env.PORT ?? 4173), host, () => {
  const address = server.address()
  console.log('虚拟试衣间 http://' + host + ':' + (typeof address === 'object' ? address?.port : address))
})
