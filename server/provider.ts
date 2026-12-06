import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { prepare } from './images.ts'
import { volcConfigured, volcPayload, submitVolc, pollVolc } from './volcengine.ts'
import { db, dueTime, imageDir, latency, liveJob, metric, saveImage, source, testProvider, transaction, type Job } from './storage.ts'

export const provider = process.env.TRYON_PROVIDER || 'fashn'
if (!['fashn', 'volcengine'].includes(provider)) throw Error('TRYON_PROVIDER 必须是 fashn 或 volcengine')
const fashnConfigured = !!process.env.FASHN_API_KEY?.trim()
const networkAllowed = process.env.NODE_ENV !== 'test' || testProvider
export const enabled = process.env.TRYON_ENABLED === 'true' && networkAllowed && (provider === 'volcengine' ? volcConfigured : fashnConfigured)
const base = (testProvider ? process.env.FASHN_BASE_URL! : 'https://api.fashn.ai/v1').replace(/\/$/, '')
if (testProvider && !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(base).hostname)) throw Error('测试接口必须运行在本机')
const headers = { Authorization: 'Bearer ' + process.env.FASHN_API_KEY, 'Content-Type': 'application/json' }
const started = new Set<string>()

function classified(raw: unknown, http = 0): [string, string] {
  const text = JSON.stringify(raw || '').slice(0, 2000)
  if (/OutOfCredits|insufficient.*credit|balance/i.test(text) || http === 402) return ['PROVIDER_BALANCE', '当前试穿名额已用完，请稍后再试。']
  if (/rate.?limit|concurrency/i.test(text) || http === 429) return ['PROVIDER_LIMIT', '当前试穿请求较多，请稍后再试。']
  if (http === 401 || http === 403) return ['PROVIDER_AUTH', '真实试穿暂未开放。']
  if (/pose/i.test(text)) return ['PERSON_POSE', '请换一张肩膀和腰部清楚、手臂少遮挡的正面照。']
  if (/moderation|nsfw|content.?policy/i.test(text)) return ['CONTENT_REJECTED', '图片未通过服务审核，请更换图片。']
  if (/garment|product.?image/i.test(text)) return ['GARMENT_INVALID', '无法识别商品图，请更换衣领和下摆完整的正面单品图。']
  if (/model.?image/i.test(text)) return ['PERSON_INVALID', '无法识别我的照片，请更换清晰的正面照。']
  return ['GENERATION_FAILED', '本次生成失败，可检查两张图片后重新试穿。']
}
function fail(id: string, code: string, message: string, release = false) {
  const job = liveJob(id)
  if (!job) return
  transaction(() => {
    db.prepare("UPDATE jobs SET status='failed',error_code=?,error=?,charged=CASE WHEN ? THEN 0 ELSE charged END WHERE id=?")
      .run(code, message, Number(release), id)
    if (release) db.prepare('UPDATE daily_quota SET used=used-1 WHERE day=?').run(job.day)
    metric(source(job), 'failed', code)
    latency(job)
  })
  console.warn('tryon_failed', id, code)
}
function uncertain(id: string) {
  const job = liveJob(id)
  if (!job || job.status === 'uncertain') return
  db.prepare("UPDATE jobs SET status='uncertain',error_code='STATUS_UNKNOWN',error=? WHERE id=?")
    .run('暂时无法确认生成状态。重新生成可能会创建新的任务。', id)
  metric(source(job), 'uncertain')
}
async function submitFashn(payload: string) {
  const res = await fetch(base + '/run', {
    method: 'POST', headers, body: payload, redirect: 'error', signal: AbortSignal.timeout(30_000)
  })
  return { res, body: await res.json().catch(() => null) }
}
export async function submit(id: string) {
  const job = liveJob(id)
  if (!job || job.status !== 'submitting') return
  let payload: string
  try {
    const person = readFileSync(join(imageDir, job.person_id + '.jpg'))
    const garment = readFileSync(join(imageDir, job.garment_image + '.jpg'))
    if (provider === 'volcengine' && Math.max(person.length, garment.length) >= 5_000_000) {
      fail(id, 'IMAGE_TOO_LARGE', '处理后的图片须小于 5 MB，请缩小图片后重试。', true)
      return
    }
    payload = provider === 'volcengine' ? volcPayload(person.toString('base64'), garment.toString('base64')) : JSON.stringify({ model_name: 'tryon-v1.6', inputs: {
      model_image: 'data:image/jpeg;base64,' + person.toString('base64'), garment_image: 'data:image/jpeg;base64,' + garment.toString('base64'), category: 'tops',
      garment_photo_type: 'flat-lay', mode: 'balanced', num_samples: 1, return_base64: true
    } })
  } catch {
    fail(id, 'INPUT_UNAVAILABLE', '输入图片暂时不可用，请重新选图。', true)
    return
  }
  try {
    const { res, body } = provider === 'volcengine' ? await submitVolc(payload) : await submitFashn(payload)
    if (!liveJob(id)) return
    if (res.ok && typeof body?.id === 'string' && body.id.length > 0 && body.id.length <= 256) {
      transaction(() => {
        db.prepare("UPDATE jobs SET status='processing',external_id=?,next_poll=? WHERE id=?").run(body.id, Date.now(), id)
        metric(source(job), 'accepted')
      })
      return
    }
    const declined = provider === 'volcengine' && res.ok && Number.isInteger(body?.code) && body.code !== 10000
    if ((declined || [400, 401, 402, 403, 404, 413, 415, 422, 429].includes(res.status)) && !body?.id) {
      const [code, message] = classified(body, res.status)
      fail(id, code, message, true)
    } else uncertain(id)
  } catch { uncertain(id) }
}
async function poll(job: Job) {
  started.add(job.id)
  const delay = testProvider ? Math.min(1000, 100 * 2 ** Math.min(job.poll_count, 4)) :
    Math.min(30_000, 1500 * 1.5 ** Math.min(job.poll_count, 9))
  db.prepare('UPDATE jobs SET next_poll=?,poll_count=poll_count+1 WHERE id=?').run(Date.now() + delay, job.id)
  try {
    const externalId = job.external_id!
    let body
    if (externalId.startsWith('volc:')) {
      body = await pollVolc(externalId)
    } else {
      const res = await fetch(base + '/status/' + encodeURIComponent(externalId), {
        headers, redirect: 'error', signal: AbortSignal.timeout(20_000)
      })
      if (!res.ok) { await res.body?.cancel(); return }
      body = await res.json()
    }
    if (!liveJob(job.id) || (body.id && body.id !== job.external_id)) return
    if (['failed', 'canceled', 'cancelled'].includes(body.status)) {
      const [code, message] = classified(body.error)
      fail(job.id, code, message)
      return
    }
    if (body.status !== 'completed') return
    const output = body.output?.[0]
    const match = typeof output === 'string' && output.length <= 24 * 1024 * 1024 &&
      /^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(output)
    if (!match) {
      fail(job.id, 'RESULT_INVALID', '生成结果未能读取，请重新试穿。')
      return
    }
    let img
    try { img = await prepare(Buffer.from(match[1], 'base64'), '生成结果') }
    catch { fail(job.id, 'RESULT_INVALID', '生成结果未能读取，请重新试穿。'); return }
    if (!liveJob(job.id)) return
    transaction(() => {
      const result = saveImage(job.session_id, 'result', img)
      db.prepare("UPDATE jobs SET result_id=?,status='succeeded',error=NULL,error_code=NULL WHERE id=?").run(result, job.id)
      metric(source(job), 'succeeded')
      latency(job)
    })
  } catch {
    // A failed status lookup never repeats the paid submission.
  } finally {
    started.delete(job.id)
  }
}
export function startWorker() {
  // A crash between reservation and acknowledgement has an ambiguous billing outcome.
  for (const row of db.prepare("SELECT id FROM jobs WHERE status='submitting'").all()) uncertain(String(row.id))
  if (!networkAllowed || (!fashnConfigured && !volcConfigured)) return
  setInterval(() => {
    const now = Date.now()
    for (const row of db.prepare("SELECT id FROM jobs WHERE status='processing' AND created_at<=?").all(now - dueTime)) uncertain(String(row.id))
    const pending = db.prepare(`SELECT j.* FROM jobs j JOIN sessions s ON j.session_id=s.id WHERE s.expires_at>?
      AND ((? AND j.external_id LIKE 'volc:%') OR (? AND j.external_id NOT LIKE 'volc:%'))
      AND j.status IN ('processing','uncertain') AND next_poll<=? ORDER BY next_poll LIMIT 16`).all(now, Number(volcConfigured), Number(fashnConfigured), now)
    for (const row of pending) if (!started.has(String(row.id))) void poll(row as Job)
  }, testProvider ? 100 : 1000).unref()
}
