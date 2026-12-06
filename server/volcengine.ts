import { createHash, createHmac } from 'node:crypto'

const reqKey = 'dressing_diffusionV2'
export const volcConfigured = Boolean(process.env.VOLC_ACCESS_KEY_ID?.trim() && process.env.VOLC_SECRET_ACCESS_KEY?.trim())
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex')
const mac = (key: string | Buffer, value: string) => createHmac('sha256', key).update(value).digest()

async function call(action: string, body: string) {
  const url = new URL('https://visual.volcengineapi.com/')
  if (process.env.NODE_ENV === 'test') {
    const mock = new URL(process.env.FASHN_BASE_URL || 'about:blank')
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(mock.hostname)) throw Error('缺少本地测试端点')
    url.protocol = mock.protocol
    url.host = mock.host
  }
  const query = 'Action=' + action + '&Version=2022-08-31'
  url.search = query
  const timestamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '')
  const day = timestamp.slice(0, 8)
  const scope = day + '/cn-north-1/cv/request'
  const digest = sha256(body)
  const signed = 'content-type;host;x-content-sha256;x-date'
  const canonicalHeaders = ['content-type:application/json', 'host:' + url.host, 'x-content-sha256:' + digest, 'x-date:' + timestamp, ''].join('\n')
  const canonical = ['POST', '/', query, canonicalHeaders, signed, digest].join('\n')
  const key = mac(mac(mac(mac(process.env.VOLC_SECRET_ACCESS_KEY!, day), 'cn-north-1'), 'cv'), 'request')
  const signature = mac(key, ['HMAC-SHA256', timestamp, scope, sha256(canonical)].join('\n')).toString('hex')
  const res = await fetch(url, { method: 'POST', body, redirect: 'error', signal: AbortSignal.timeout(30_000),
    headers: { 'Content-Type': 'application/json', 'X-Date': timestamp, 'X-Content-Sha256': digest,
      Authorization: `HMAC-SHA256 Credential=${process.env.VOLC_ACCESS_KEY_ID}/${scope}, SignedHeaders=${signed}, Signature=${signature}` } })
  return { res, data: await res.json().catch(() => null) }
}

export function volcPayload(person: string, garment: string) {
  return JSON.stringify({ req_key: reqKey, req_image_store_type: 0, binary_data_base64: [person, garment],
    garment: { data: [{ type: 'upper' }] } })
}
export async function submitVolc(payload: string) {
  const { res, data } = await call('CVSubmitTask', payload)
  const id = data?.code === 10000 && data?.data?.task_id
  return { res, body: { id: typeof id === 'string' && id ? 'volc:' + id : null, error: data?.message, code: data?.code } }
}
export async function pollVolc(id: string) {
  const { res, data } = await call('CVGetResult', JSON.stringify({ req_key: reqKey, task_id: id.slice(5),
    req_json: JSON.stringify({ return_url: false }) }))
  const details = data?.data
  if (['expired', 'not_found'].includes(details?.status) || (details?.status === 'done' && data.code !== 10000)) {
    return { status: 'failed', error: data.message }
  }
  if (!res.ok || data?.code !== 10000 || details?.status !== 'done') return { status: 'processing' }
  const image = details.binary_data_base64?.[0]
  return { status: 'completed', output: typeof image === 'string' ? ['data:image/png;base64,' + image] : [] }
}
