import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';

const person = '试衣素材/正面试衣人像.jpg';
const printed = 'catalog/poppy-tee.jpg';

test('访客通过浏览器完成试衣、恢复结果和清除资料', {timeout: 120_000}, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'fitting-browser-'));
  let submissions = 0;
  let releaseResult = false;
  // A deterministic HTTP stand-in exercises the real app; these images never go to a paid service.
  const provider = createServer(async (req, res) => {
    for await (const _ of req) { /* drain the test request */ }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/run') {
      submissions += 1;
      res.end(JSON.stringify({ id: 'browser-' + submissions }));
    } else {
      res.end(JSON.stringify(releaseResult
        ? { status: 'completed', output: ['data:image/jpeg;base64,' + readFileSync(printed).toString('base64')] }
        : { status: 'processing' }));
    }
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const reserve = createServer();
  reserve.listen(0, '127.0.0.1');
  await once(reserve, 'listening');
  const port = (reserve.address() as {port:number}).port;
  await new Promise<void>(resolve => reserve.close(() => resolve()));
  const base = 'http://127.0.0.1:' + port;
  const server = spawn(process.execPath, ['server/index.ts'], {
    windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: directory,
      NODE_ENV: 'test', TRYON_ENABLED: 'true', DAILY_LIMIT: '8', SESSION_DAILY_LIMIT: '4',
      FASHN_API_KEY: 'local-test', FASHN_BASE_URL: 'http://127.0.0.1:' + (provider.address() as {port:number}).port + '/v1' }
  });
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const stopped = once(server, 'exit'); server.kill(); await stopped;
    }
    rmSync(directory, {recursive:true, force:true, maxRetries:5, retryDelay:100});
  });
  for (let i = 0; ; i++) {
    const ready = await fetch(base + '/api/garments').then(r => r.ok, () => false);
    if (ready) break;
    if (i === 80 || server.exitCode !== null) throw Error('应用未能启动');
    await delay(150);
  }
  const executablePath = [
    process.env.BROWSER_PATH, chromium.executablePath(),
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find(path => path && existsSync(path));
  if (!executablePath) throw Error('请设置 BROWSER_PATH 指向已安装的 Chromium、Chrome 或 Edge');
  const browser = await chromium.launch({executablePath, headless:true});
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  type SessionJob = { id: string; viewed: boolean; personImageId: string; garmentId: string | null; resultUrl: string };
  async function waitForJob(matches: (job: SessionJob | null) => boolean) {
    const deadline = Date.now() + 35_000;
    while (Date.now() < deadline) {
      const { job } = await (await page.request.get(base + '/api/session')).json();
      if (matches(job)) return job as SessionJob | null;
      await delay(150);
    }
    throw Error('浏览器会话未到达预期的任务状态');
  }
  const errors: string[] = [];
  page.on('pageerror', e => errors.push(e.message));
  const shots = process.env.SCREENSHOT_DIR;
  if (shots) mkdirSync(shots, {recursive:true});
  await page.goto(base);
  await page.locator('#catalog button').first().waitFor();
  const widths = [360, 390, 1280];
  for (const width of widths) {
    await page.setViewportSize({width, height: 850});
    await page.evaluate(async () => {
      await Promise.all(Array.from(document.images).map(img => img.decode().catch(() => {})));
    });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, '横向溢出 ' + width);
    for (const id of ['#catalog-tab','#upload-tab']) {
      const box = await page.locator(id).boundingBox();
      assert.ok(box && box.y + box.height <= 850, width + 'px 首屏应能切换商品来源');
    }
    if (shots) await page.screenshot({path: join(shots, width + '.png'), fullPage:true});
  }
  await page.locator('#guide-btn').focus();
  await page.keyboard.press('Enter');
  await page.locator('dialog[open]').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#guide-btn').evaluate(el => el === document.activeElement), true);
  await page.locator('#catalog button').nth(1).click();
  await page.locator('#person-file').setInputFiles(person);
  await page.locator('#selected-person').waitFor();
  assert.equal(await page.locator('#generate').isDisabled(), true);
  await page.locator('#consent').check();
  assert.equal(submissions, 0);
  await page.locator('#generate').click();
  await waitForJob(job => Boolean(job?.id));
  await page.reload();
  releaseResult = true;
  const first = await waitForJob(job => Boolean(job?.viewed));
  assert.ok(first);
  assert.equal(submissions, 1);
  await page.locator('#feedback').waitFor();
  assert.equal(await page.locator('#stage img').first().evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), true);
  await page.getByRole('button', {name:'我的原照', exact:true}).click();
  await page.route(base + first.resultUrl, route => route.abort(), { times: 1 });
  await page.getByRole('button', {name:'试穿效果', exact:true}).click();
  await page.getByRole('button', {name:'重新加载图片'}).click();
  await page.getByRole('button', {name:/放大本次/}).waitFor();
  assert.equal(submissions, 1);
  await page.locator('#feedback').getByRole('button', {name:'有帮助', exact:true}).click();
  await page.locator('#feedback').getByRole('button', {name:'图案失真', exact:true}).click();
  await page.getByRole('button', {name:'保存反馈'}).click();
  await page.getByText('反馈已保存，可继续修改。').waitFor();
  await page.locator('#upload-tab').click();
  await page.locator('#garment-file').setInputFiles(printed);
  await page.locator('#selected-garment').getByText('我上传的 T 恤', {exact:false}).first().waitFor();
  await page.locator('#garment-file').setInputFiles([]);
  await page.locator('#garment-file').setInputFiles({name:'other.heic', mimeType:'image/heic', buffer:Buffer.from('example')});
  await page.locator('#garment-error').getByText(/导出为 JPG/).waitFor();
  assert.match(await page.locator('#selected-garment').innerText(), /我上传的 T 恤/);
  await page.locator('#consent').check();
  await page.locator('#generate').click();
  const latest = await waitForJob(job => Boolean(job && job.id !== first.id && job.viewed));
  assert.ok(latest);
  assert.equal(latest.personImageId, first.personImageId);
  assert.equal(latest.garmentId, null);
  assert.equal(submissions, 2);
  await page.locator('#clear-btn').click();
  await page.locator('dialog[open]').getByRole('button', {name:/确认清除|确定清除|清除资料|清除全部/}).last().click();
  await waitForJob(job => job === null);
  assert.equal((await page.request.get(base + latest.resultUrl)).ok(), false);
  // The empty catalog still accepts a personal image first, followed by a garment upload.
  await page.route('**/api/garments', route => route.fulfill({json:{garments:[],demoAvailable:false}}));
  await page.reload();
  await page.locator('#garment-choose').waitFor();
  await page.locator('#person-file').setInputFiles(person);
  await page.locator('#selected-person').waitFor();
  await page.locator('#garment-file').setInputFiles(printed);
  await page.locator('#selected-garment').waitFor();
  await page.locator('#consent').check();
  await page.locator('#generate').click();
  await waitForJob(job => Boolean(job?.viewed && job.garmentId === null));
  assert.equal(submissions, 3);
  await page.route('**/api/session', route => route.fulfill({json:{
    job:null, live:false, consentVersion:'offline-test', expiresAt:Date.now()+60_000
  }}));
  await page.reload();
  await page.locator('#service-notice').waitFor();
  await page.locator('#person-file').setInputFiles(person);
  await page.locator('#selected-person').waitFor();
  await page.locator('#garment-file').setInputFiles(printed);
  await page.locator('#selected-garment').waitFor();
  await page.locator('#consent').check();
  assert.equal(await page.getByRole('button',{name:'生成服务未接通'}).isDisabled(), true);
  assert.equal(submissions, 3);
  assert.deepEqual(errors, []);
});
