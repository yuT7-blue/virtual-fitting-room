import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = fileURLToPath(new URL('../', import.meta.url));
const jpeg = (name: string) => readFile(join(root, '试衣素材', name));
const portrait = await jpeg('正面试衣人像.jpg');
const shirt = await jpeg('白色-单品.jpg');
const output = await jpeg('黑色-单品.jpg');
const file = (bytes: Buffer, type = 'image/jpeg') => new Blob([new Uint8Array(bytes)], { type });
const originHost = '127.0.0.1';

async function listen(server: Server) {
  server.listen(0, originHost);
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return address.port;
}

async function close(server: Server) {
  if (!server.listening) return;
  const stopped = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await stopped;
}

async function until<T>(probe: () => Promise<T>, accepts: (value: T) => boolean, label: string) {
  const deadline = Date.now() + 12_000;
  let value: T;
  do {
    value = await probe();
    if (accepts(value)) return value;
    await delay(60);
  } while (Date.now() < deadline);
  assert.fail(label + '（最后状态 ' + JSON.stringify(value).slice(0, 400) + '）');
}

type Behavior = 'complete' | 'wait' | 'holdResult' | 'dropSubmission' | 'pose' | 'balance' | 'moderation';
type Prediction = { id: string; behavior: Behavior; polls: number; release?: () => void };
type Call = { model_name: string; inputs: Record<string, any> };

async function provider() {
  const calls: Call[] = [];
  const predictions: Prediction[] = [];
  const fixture = { behavior: 'complete' as Behavior, calls, predictions };
  const server = createServer(async (req, res) => {
    const json = (code: number, body: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url?.startsWith('/?Action=')) {
      const action = new URL(req.url, 'http://localhost').searchParams.get('Action');
      if (!req.headers.authorization?.startsWith('HMAC-SHA256 Credential=test-ak/') || !req.headers['x-content-sha256']) return json(401, {});
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const data = JSON.parse(Buffer.concat(chunks).toString());
      if (data.req_key !== 'dressing_diffusionV2') return json(400, {});
      if (action === 'CVSubmitTask') {
        calls.push(data);
        return json(200, {code:10000, data:{task_id:'volc-test-1'}});
      }
      if (action === 'CVGetResult' && data.task_id === 'volc-test-1' && JSON.parse(data.req_json).return_url === false) {
        return json(200, {code:10000, data:{status:'done', binary_data_base64:[output.toString('base64')]}});
      }
      return json(400, {});
    }
    if (req.headers.authorization !== 'Bearer test-only-key') return json(401, {});
    if (req.url === '/v1/run' && req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      calls.push(JSON.parse(Buffer.concat(chunks).toString()));
      if (fixture.behavior === 'dropSubmission') return req.socket.destroy();
      if (fixture.behavior === 'balance') return json(402, { error: 'OutOfCredits', detail: 'Insufficient credits' });
      const id = 'prediction-' + randomUUID();
      predictions.push({ id, behavior: fixture.behavior, polls: 0 });
      return json(200, { id, error: null });
    }
    const prediction = predictions.find(p => req.url === '/v1/status/' + p.id);
    if (!prediction || req.method !== 'GET') return json(404, {});
    prediction.polls++;
    if (prediction.behavior === 'wait') return json(200, { id: prediction.id, status: 'processing' });
    if (prediction.behavior === 'pose' || prediction.behavior === 'moderation') {
      const name = prediction.behavior === 'pose' ? 'PoseError' : 'ContentModerationError';
      return json(200, { id: prediction.id, status: 'failed', error: { name, message: name } });
    }
    if (prediction.behavior === 'holdResult') {
      await new Promise<void>(resolve => { prediction.release = resolve; });
    }
    json(200, { id: prediction.id, status: 'completed', output: ['data:image/jpeg;base64,' + output.toString('base64')] });
  });
  return { fixture, server, port: await listen(server) };
}

async function app(t: TestContext, overrides: Record<string, string> = {}) {
  const mock = await provider();
  const data = await mkdtemp(join(tmpdir(), 'tryon-api-'));
  const reservation = createServer();
  const port = await listen(reservation);
  await close(reservation);
  const url = 'http://' + originHost + ':' + port;
  let child: ChildProcess | undefined;
  let logs = '';
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
  async function start() {
    child = spawn(process.execPath, ['server/index.ts'], {
      cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env, NODE_ENV: 'test', HOST: originHost, PORT: String(port), DATA_DIR: data,
        TRYON_ENABLED: 'true', FASHN_API_KEY: 'test-only-key', DAILY_LIMIT: '20', SESSION_DAILY_LIMIT: '10',
        FASHN_BASE_URL: 'http://' + originHost + ':' + mock.port + '/v1', ...overrides,
      },
    });
    child.stdout?.on('data', chunk => { logs += chunk; });
    child.stderr?.on('data', chunk => { logs += chunk; });
    await until(async () => {
      assert.equal(child?.exitCode, null, '服务启动失败 ' + logs.slice(-1200));
      try { return (await fetch(url + '/api/session')).ok; } catch { return false; }
    }, Boolean, '服务未就绪');
  }
  t.after(async () => {
    for (const p of mock.fixture.predictions) p.release?.();
    await stop();
    await close(mock.server);
    await rm(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await start();
  async function session() {
    const res = await fetch(url + '/api/session');
    assert.equal(res.status, 200);
    const cookie = res.headers.getSetCookie()[0];
    assert.match(cookie, /HttpOnly/i);
    const info = await res.json();
    const headers = { Cookie: cookie.split(';')[0] };
    const request = (path: string, init: RequestInit = {}) => fetch(url + path, {
      ...init, headers: { ...headers, ...init.headers },
    });
    return { request, info, cookie };
  }
  function dbUpdate(sql: string, ...args: (string | number)[]) {
    const db = new DatabaseSync(join(data, 'tryon.sqlite'));
    try { return db.prepare(sql).run(...args); } finally { db.close(); }
  }
  async function imageFiles() {
    return (await readdir(join(data, 'images'), { recursive: true, withFileTypes: true })).filter(e => e.isFile()).length;
  }
  return { session, url, data, dbUpdate, imageFiles, stop, start, mock: mock.fixture, logs: () => logs };
}

type Visitor = Awaited<ReturnType<Awaited<ReturnType<typeof app>>['session']>>;
type Fields = Record<string, string | Blob | null>;
async function submit(guest: Visitor, fields: Fields = {}) {
  const data = new FormData();
  for (const [key, value] of Object.entries({
    operationId: randomUUID(), consentVersion: guest.info.consentVersion,
    person: file(portrait), garment: file(shirt), ...fields,
  })) {
    if (value === null) continue;
    if (value instanceof Blob) data.set(key, value, 'PRIVATE-filename-never-publish.jpg');
    else data.set(key, value);
  }
  return guest.request('/api/tryons', { method: 'POST', body: data });
}

async function created(res: Response) {
  const body = await res.json();
  assert.equal(res.status, 202, JSON.stringify(body));
  assert.ok(body.job?.id);
  return body.job;
}

async function job(guest: Visitor, id: string) {
  const res = await guest.request('/api/tryons/' + id);
  assert.equal(res.status, 200);
  return (await res.json()).job;
}

async function state(guest: Visitor, id: string, expected: string) {
  return until(() => job(guest, id), j => j.status === expected, '任务没有进入 ' + expected);
}

async function denied(res: Response) {
  assert.ok([401, 403, 404, 410].includes(res.status), '越权资源响应 ' + res.status);
  assert.doesNotMatch(res.headers.get('Content-Type') || '', /^image\//);
  const body = await res.text();
  assert.doesNotMatch(body, /personImageId|resultUrl|PRIVATE-filename-never-publish/);
}

const feedback = (body: unknown) => ({
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

test('两种来源冻结正确输入，照片可复用，浏览与反馈受会话和加载状态保护', async t => {
  const a = await app(t);
  const owner = await a.session();
  const other = await a.session();
  const list = await (await owner.request('/api/garments')).json();
  const selected = list.garments.find((g: {color: string}) => /蓝/.test(g.color));
  assert.ok(selected, '本地灰蓝款可选');
  const first = await created(await submit(owner, { garment: null, garmentId: selected.id }));
  const result = await state(owner, first.id, 'succeeded');
  assert.equal(result.garmentId, selected.id);
  const second = await created(await submit(owner, { person: null, personImageId: result.personImageId }));
  const uploaded = await state(owner, second.id, 'succeeded');
  assert.equal(uploaded.personImageId, result.personImageId);
  assert.equal(uploaded.garmentName, '我上传的 T 恤');
  assert.notEqual(uploaded.garmentUrl, result.garmentUrl);
  assert.equal((await job(owner, first.id)).resultUrl, result.resultUrl);
  assert.equal((await (await owner.request('/api/session')).json()).job.id, second.id);
  assert.deepEqual((await (await other.request('/api/garments')).json()).garments, list.garments);
  assert.equal(a.mock.calls.length, 2);
  const [curated, custom] = a.mock.calls;
  assert.equal(curated.model_name, 'tryon-v1.6');
  for (const [k, v] of Object.entries({
    category: 'tops', garment_photo_type: 'flat-lay', mode: 'balanced', num_samples: 1, return_base64: true,
  })) assert.equal(custom.inputs[k], v, k);
  assert.match(custom.inputs.model_image, /^data:image\//);
  assert.match(custom.inputs.garment_image, /^data:image\//);
  assert.equal(curated.inputs.model_image, custom.inputs.model_image);
  assert.notEqual(curated.inputs.garment_image, custom.inputs.garment_image);

  const path = '/api/tryons/' + second.id;
  await denied(await other.request(path));
  for (const image of [uploaded.personUrl, uploaded.garmentUrl, uploaded.resultUrl]) {
    assert.match(image, /^\/api\/images\//);
    const res = await owner.request(image);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('Cache-Control') || '', /no-store/i);
    assert.match(res.headers.get('Content-Type') || '', /^image\//);
    assert.ok((await res.arrayBuffer()).byteLength > 0);
    await denied(await other.request(image));
  }
  const answer = feedback({ helpful: '有帮助', issue: '图案失真' });
  await denied(await other.request(path + '/viewed', { method: 'POST' }));
  await denied(await other.request(path + '/feedback', answer));
  assert.equal(Boolean((await job(owner, second.id)).viewed), false);
  assert.equal((await owner.request(path + '/feedback', answer)).ok, false);
  for (let i = 0; i < 2; i++) assert.ok((await owner.request(path + '/viewed', { method: 'POST' })).ok);
  assert.ok((await owner.request(path + '/feedback', answer)).ok);
  assert.equal((await job(owner, second.id)).feedback.issue, '图案失真');
  assert.ok((await owner.request(path + '/feedback', feedback({ helpful: '还说不准', issue: null }))).ok);
  assert.equal((await job(owner, second.id)).feedback.helpful, '还说不准');
  assert.equal((await owner.request(path + '/feedback', feedback({ helpful: '自由输入' }))).ok, false);
  assert.equal(a.mock.calls.length, 2);
  assert.doesNotMatch(a.logs(), /PRIVATE-filename-never-publish|test-only-key|data:image\//);
});

test('火山引擎使用独立授权版本，签名提交上衣和人像并查询原任务', async t => {
  const a = await app(t, {TRYON_PROVIDER:'volcengine', VOLC_ACCESS_KEY_ID:'test-ak', VOLC_SECRET_ACCESS_KEY:'test-sk', FASHN_API_KEY:''});
  const owner = await a.session();
  assert.equal(owner.info.provider, 'volcengine');
  assert.equal(owner.info.live, true);
  assert.equal((await submit(owner, {consentVersion:'2026-12-05-v1'})).status, 400);
  const task = await created(await submit(owner));
  const result = await state(owner, task.id, 'succeeded');
  assert.ok((await owner.request(result.resultUrl)).ok);
  assert.equal(a.mock.calls.length, 1);
  const payload = a.mock.calls[0] as unknown as {garment:unknown;binary_data_base64:string[];req_image_store_type:number};
  assert.deepEqual(payload.garment, {data:[{type:'upper'}]});
  assert.equal(payload.req_image_store_type, 0);
  assert.equal(payload.binary_data_base64.length, 2);
  for (const img of payload.binary_data_base64) assert.match(img, /^\/9j\//);
});

test('拒绝损坏、伪装、HEIC、文件与解码尺寸超限；合法旋转照片缩放并去除元数据', async t => {
  const a = await app(t);
  const guest = await a.session();
  const large = await sharp({ create: { width: 5000, height: 4900, channels: 3, background: '#abc' } }).png().toBuffer();
  const invalid: [Fields, RegExp][] = [
    [{ person: file(Buffer.from('<html>')) }, /我的照片|本人|人像/],
    [{ garment: file(shirt.subarray(0, 140)) }, /商品/],
    [{ garment: file(Buffer.from('0000ftypheic0000000000'), 'image/heic') }, /JPG|JPEG|PNG/i],
    [{ person: file(Buffer.alloc(10 * 1024 * 1024 + 1)) }, /10\s*(MiB|MB)|大小|过大/i],
    [{ garment: file(large, 'image/png') }, /像素|尺寸|分辨率/],
  ];
  for (const [fields, message] of invalid) {
    const res = await submit(guest, fields);
    assert.ok(res.status >= 400 && res.status < 500);
    const { error, code } = await res.json();
    assert.ok(code);
    assert.match(error, message);
  }
  for (const invalidFields of [{ consentVersion: 'expired' }, { person: null }, { garmentId: 'unknown-with-file' }]) {
    const res = await submit(guest, invalidFields);
    assert.ok(res.status >= 400 && res.status < 500);
  }
  assert.equal(a.mock.calls.length, 0);
  const rotated = await sharp({ create: { width: 2800, height: 1400, channels: 3, background: '#abc' } })
    .withMetadata({ orientation: 6 }).jpeg().toBuffer();
  const task = await created(await submit(guest, { person: file(rotated) }));
  const result = await state(guest, task.id, 'succeeded');
  const saved = await (await guest.request(result.personUrl)).arrayBuffer();
  const meta = await sharp(Buffer.from(saved)).metadata();
  assert.equal(meta.height, 2048);
  assert.equal(meta.width, 1024);
  assert.equal(meta.exif, undefined);
});

test('同时重复提交只接单一次，同标识换图冲突，活跃任务与会话每日额度互相独立', async t => {
  const a = await app(t, { SESSION_DAILY_LIMIT: '2' });
  const guest = await a.session();
  a.mock.behavior = 'wait';
  const operationId = randomUUID();
  const replies = await Promise.all([submit(guest, { operationId }), submit(guest, { operationId })]);
  const tasks = [];
  for (const res of replies) {
    const body = await res.json();
    assert.ok([200, 202].includes(res.status), JSON.stringify(body));
    tasks.push(body.job);
  }
  assert.equal(tasks[0].id, tasks[1].id);
  await state(guest, tasks[0].id, 'processing');
  assert.equal((await submit(guest, { operationId, garment: file(output) })).status, 409);
  assert.equal((await submit(guest)).status, 409);
  assert.equal(a.mock.calls.length, 1);
  a.mock.predictions[0].behavior = 'complete';
  a.mock.behavior = 'complete';
  await state(guest, tasks[0].id, 'succeeded');
  const retry = await submit(guest, { operationId });
  assert.equal((await retry.json()).job.id, tasks[0].id);
  const next = await created(await submit(guest));
  await state(guest, next.id, 'succeeded');
  assert.equal((await submit(guest)).status, 429);
  assert.equal(a.mock.calls.length, 2);
});

test('不同访客竞争同一个全站剩余名额，清除会话后仍遵守全站上限', async t => {
  const a = await app(t, { DAILY_LIMIT: '1' });
  const first = await a.session();
  const second = await a.session();
  const responses = await Promise.all([submit(first), submit(second)]);
  assert.deepEqual(responses.map(r => r.status).sort(), [202, 429]);
  const i = responses.findIndex(r => r.status === 202);
  const winner = [first, second][i];
  const task = (await responses[i].json()).job;
  await state(winner, task.id, 'succeeded');
  assert.ok((await winner.request('/api/session', { method: 'DELETE' })).ok);
  assert.equal((await submit(await a.session())).status, 429);
  assert.equal(a.mock.calls.length, 1);
});

test('清除时供应商结果在途，迟到响应不能重新创建私有文件、任务或会话反馈', async t => {
  const a = await app(t);
  const guest = await a.session();
  a.mock.behavior = 'holdResult';
  const task = await created(await submit(guest));
  await until(async () => {
    await job(guest, task.id);
    return Boolean(a.mock.predictions[0]?.release);
  }, Boolean, '未收到供应商状态查询');
  const current = await job(guest, task.id);
  for (let i = 0; i < 2; i++) assert.ok((await guest.request('/api/session', { method: 'DELETE' })).ok);
  a.mock.predictions[0].release!();
  await denied(await guest.request('/api/tryons/' + task.id));
  for (const path of [current.personUrl, current.garmentUrl]) await denied(await guest.request(path));
  await until(a.imageFiles, n => n === 0, '手动清除后仍留有图片');
  await delay(250);
  assert.equal(await a.imageFiles(), 0);
  assert.equal((await (await guest.request('/api/session')).json()).job, null);
  assert.equal(a.mock.calls.length, 1);
});

test('重启后继续查询已接单任务；会话过期立即撤销访问，重启清理私有图片', async t => {
  const a = await app(t);
  const guest = await a.session();
  a.mock.behavior = 'wait';
  const task = await created(await submit(guest));
  await state(guest, task.id, 'processing');
  await a.stop();
  a.mock.predictions[0].behavior = 'complete';
  await a.start();
  const recovered = (await (await guest.request('/api/session')).json()).job;
  assert.equal(recovered.id, task.id);
  const result = await state(guest, task.id, 'succeeded');
  assert.equal(a.mock.calls.length, 1);
  assert.ok(await a.imageFiles() > 0);
  a.dbUpdate('UPDATE sessions SET expires_at = ?', Date.now() - 3_600_000);
  await denied(await guest.request(result.resultUrl));
  await denied(await guest.request('/api/tryons/' + task.id));
  await a.stop();
  await a.start();
  await until(a.imageFiles, n => n === 0, '到期文件在重启后仍可发现');
  assert.equal((await (await guest.request('/api/session')).json()).job, null);
});

test('提交后响应丢失保留原操作；重启及重复查询都不再向供应商发送，未知接单保守占用额度', async t => {
  const a = await app(t, { DAILY_LIMIT: '1' });
  const guest = await a.session();
  a.mock.behavior = 'dropSubmission';
  const operationId = randomUUID();
  const task = await created(await submit(guest, { operationId }));
  await state(guest, task.id, 'uncertain');
  await a.stop();
  await a.start();
  const retry = await submit(guest, { operationId });
  assert.equal((await retry.json()).job.id, task.id);
  assert.equal((await job(guest, task.id)).status, 'uncertain');
  assert.equal((await submit(await a.session())).status, 429);
  assert.equal(a.mock.calls.length, 1);
});

test('已接单长时间等待仍可跟踪；释放占位后旧任务完成不覆盖较新任务', async t => {
  const a = await app(t);
  const guest = await a.session();
  a.mock.behavior = 'wait';
  const first = await created(await submit(guest));
  await state(guest, first.id, 'processing');
  a.dbUpdate('UPDATE jobs SET created_at = ? WHERE id = ?', Date.now() - 130_000, first.id);
  await state(guest, first.id, 'uncertain');
  assert.equal((await submit(guest)).status, 409);
  a.dbUpdate('UPDATE jobs SET created_at = ? WHERE id = ?', Date.now() - 610_000, first.id);
  a.mock.behavior = 'complete';
  const second = await created(await submit(guest));
  await state(guest, second.id, 'succeeded');
  a.mock.predictions[0].behavior = 'complete';
  await state(guest, first.id, 'succeeded');
  assert.equal((await (await guest.request('/api/session')).json()).job.id, second.id);
  assert.equal(a.mock.calls.length, 2);
});

test('姿势、内容审核、余额失败提示不同，失败的任务不能记为已展示', async t => {
  const a = await app(t);
  const guest = await a.session();
  const codes = new Set();
  for (const [behavior, expected] of [
    ['pose', /正面|姿势|肩膀/], ['moderation', /审核|内容/], ['balance', /名额|余额|额度/],
  ] as const) {
    a.mock.behavior = behavior;
    const task = await created(await submit(guest));
    const failed = await state(guest, task.id, 'failed');
    assert.match(failed.error, expected);
    assert.ok(failed.errorCode);
    codes.add(failed.errorCode);
    assert.equal(failed.resultUrl, null);
    assert.equal((await guest.request('/api/tryons/' + task.id + '/viewed', { method: 'POST' })).ok, false);
  }
  assert.equal(codes.size, 3);
  assert.equal(a.mock.calls.length, 3);
});

test('无密钥时明确拒绝真实生成，发布环境只允许公开素材和受保护 Cookie', async t => {
  const local = await app(t, { FASHN_API_KEY: '' });
  const visitor = await local.session();
  assert.equal(visitor.info.live, false);
  const disabled = await submit(visitor);
  assert.equal(disabled.status, 503);
  assert.match((await disabled.json()).error, /未开放|未配置/);
  assert.equal(local.mock.calls.length, 0);
  const localList = await (await visitor.request('/api/garments')).json();
  assert.ok(localList.demoAvailable);
  const prod = await app(t, { NODE_ENV: 'production', FASHN_API_KEY: '', TRYON_ENABLED: 'false' });
  const released = await prod.session();
  assert.match(released.cookie, /;\s*Secure/i);
  const list = await (await released.request('/api/garments')).json();
  assert.equal(list.demoAvailable, false);
  const publicIds = new Set(list.garments.map((g: {id: string}) => g.id));
  const localOnly = localList.garments.filter((g: {id: string}) => !publicIds.has(g.id));
  assert.ok(localOnly.length >= 3);
  for (const g of localOnly) {
    const res = await released.request(g.image);
    assert.ok([403, 404].includes(res.status), g.id);
  }
  const raw = await released.request('/' + encodeURIComponent('试衣素材') + '/' + encodeURIComponent('正面试衣人像.jpg'));
  assert.ok([403, 404].includes(raw.status));
  assert.equal(prod.mock.calls.length, 0);
});
