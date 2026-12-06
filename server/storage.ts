import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve, relative, isAbsolute, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'

export const publicDir = fileURLToPath(new URL('../public/', import.meta.url))
const dataDir = resolve(process.env.DATA_DIR || 'data')
function privatePath(path: string) {
  const rel = relative(realpathSync(publicDir), path)
  if (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) throw Error('私有数据目录必须位于 public 目录之外')
}
privatePath(dataDir)
export const imageDir = join(dataDir, 'images')
mkdirSync(imageDir, { recursive: true, mode: 0o700 })
privatePath(realpathSync(dataDir))
privatePath(realpathSync(imageDir))
export const db = new DatabaseSync(join(dataDir, 'tryon.sqlite'))
db.exec(`
 PRAGMA foreign_keys=ON;
 PRAGMA busy_timeout=3000;
 PRAGMA journal_mode=WAL;
 PRAGMA secure_delete=ON;
 CREATE TABLE IF NOT EXISTS sessions (
   id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, consent TEXT,
   demo_viewed INTEGER NOT NULL DEFAULT 0
 );
 CREATE TABLE IF NOT EXISTS images (
   id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions ON DELETE CASCADE,
   kind TEXT NOT NULL, mime TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL, digest TEXT NOT NULL
 );
 CREATE TABLE IF NOT EXISTS jobs (
   id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions ON DELETE CASCADE,
   operation TEXT NOT NULL, fingerprint TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL,
   person_id TEXT NOT NULL, garment_image TEXT NOT NULL, garment_id TEXT, garment_version TEXT, garment_name TEXT NOT NULL,
   external_id TEXT, result_id TEXT, error_code TEXT, error TEXT, viewed INTEGER DEFAULT 0, viewed_at INTEGER,
   helpful TEXT, issue TEXT, feedback_at INTEGER, day TEXT NOT NULL, charged INTEGER NOT NULL DEFAULT 1,
   next_poll INTEGER DEFAULT 0, poll_count INTEGER DEFAULT 0, UNIQUE(session_id,operation)
 );
 CREATE TABLE IF NOT EXISTS daily_quota (day TEXT PRIMARY KEY, used INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS metrics (
   day TEXT NOT NULL, mode TEXT NOT NULL, source TEXT NOT NULL, event TEXT NOT NULL, detail TEXT NOT NULL,
   count INTEGER NOT NULL, PRIMARY KEY(day,mode,source,event,detail)
 );
`)
export function transaction<T>(work: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export type Session = { id: string, expires_at: number }
export type Job = {
  id: string, session_id: string, operation: string, fingerprint: string, status: string, created_at: number,
  person_id: string, garment_image: string, garment_id: string | null, garment_name: string,
  external_id: string | null, result_id: string | null, error_code: string | null, error: string | null,
  viewed: number, helpful: string | null, issue: string | null, feedback_at: number | null, day: string, poll_count: number
}
export function one<T>(sql: string, ...args: SQLInputValue[]) {
  return db.prepare(sql).get(...args) as T | undefined
}
export function session(id: string) {
  return one<Session>('SELECT * FROM sessions WHERE id=? AND expires_at>?', id, Date.now())
}
export function liveJob(id: string) {
  return one<Job>('SELECT j.* FROM jobs j JOIN sessions s ON j.session_id=s.id WHERE j.id=? AND s.expires_at>?', id, Date.now())
}
export const lockTime = 600_000
export const dueTime = 120_000
export function present(job: Job) {
  const active = ['processing', 'submitting', 'uncertain'].includes(job.status)
  const status = active && Date.now() - job.created_at >= dueTime ? 'uncertain' : job.status
  return {
    id: job.id, operationId: job.operation, createdAt: job.created_at, status, personImageId: job.person_id, garmentId: job.garment_id,
    personUrl: '/api/images/' + job.person_id, garmentUrl: '/api/images/' + job.garment_image,
    garmentName: job.garment_name, resultUrl: job.result_id ? '/api/images/' + job.result_id : null,
    error: job.error, errorCode: job.error_code, canCheckStatus: !!job.external_id, retryAt: active ? job.created_at + lockTime : null,
    viewed: !!job.viewed, feedback: job.feedback_at ? { helpful: job.helpful, issue: job.issue } : null
  }
}
export type PreparedImage = { data: Buffer, width: number, height: number, digest: string }
export function saveImage(sid: string, kind: string, img: PreparedImage) {
  const id = randomUUID()
  writeFileSync(join(imageDir, id + '.jpg'), img.data, { flag: 'wx', mode: 0o600 })
  db.prepare('INSERT INTO images VALUES (?,?,?,?,?,?,?)').run(id, sid, kind, 'image/jpeg', img.width, img.height, img.digest)
  return id
}
export function sweep() {
  db.prepare('DELETE FROM sessions WHERE expires_at<=?').run(Date.now())
  const exists = db.prepare('SELECT 1 FROM images WHERE id=?')
  let files: string[]
  try { files = readdirSync(imageDir) } catch { console.warn('private_image_cleanup_pending'); return }
  for (const file of files) {
    if (!/^[a-f0-9-]{36}\.jpg$/.test(file) || exists.get(file.slice(0, -4))) continue
    try { unlinkSync(join(imageDir, file)) } catch { console.warn('private_image_cleanup_pending') }
  }
}
export const testProvider = process.env.NODE_ENV === 'test' && !!process.env.FASHN_BASE_URL
export function utcDay() { return new Date().toISOString().slice(0, 10) }
export function metric(source: string, event: string, detail = '', mode = testProvider ? 'test' : 'real') {
  db.prepare(`INSERT INTO metrics VALUES(?,?,?,?,?,1) ON CONFLICT(day,mode,source,event,detail)
    DO UPDATE SET count=count+1`).run(utcDay(), mode, source, event, detail)
}
export function source(job: Job) { return job.garment_id ? 'catalog' : 'upload' }
export function latency(job: Job) {
  const ms = Date.now() - job.created_at
  metric(source(job), 'latency', ms < 30_000 ? '<30s' : ms < 120_000 ? '30-120s' : ms < lockTime ? '120-600s' : '>=600s')
}
