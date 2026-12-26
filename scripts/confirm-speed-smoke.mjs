import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { normalizeConfig } from '../src/config.mjs';

// 离线测量已命中主机到页面收到点击的时间。域名解析与外部请求禁用，不接触真实账号和订单。
const samples = Number(process.argv[2] || 5);
assert.ok(Number.isInteger(samples) && samples >= 1 && samples <= 50);
const id = 'synthetic01-abc123', region = '北京B区', model = 'RTX 5090';
const config = normalizeConfig({ provider: 'autodl', mode: 'clone', raceBoot: true, sourceId: id,
  regions: [region], gpuModel: model, gpuCount: 1, action: 'execute', paidConsent: true, pricePolicy: 'official', copyDataDisk: true });
const task = { id: 'synthetic-combined', ownerId: 'synthetic-owner', config };
const source = { id, region, gpuModel: model, gpuCount: 1, hostNumber: '101机', stopped: true, sourceCuda: '12.8', extraDiskGB: 200 };
const url = 'https://www.autodl.com/cloneInstance?id=' + id + '&copy_data_disk=1&use_address=&image_cuda=12.8';
const list = '<!doctype html><meta charset="utf-8"><h2>容器实例</h2><div class="el-table">'
  + '<div class="el-table__header-wrapper"><table><thead><tr><th>实例ID/名称</th><th>配置</th><th>状态</th></tr></thead></table></div>'
  + '<table><tbody><tr><td><div style="cursor:pointer">' + id + '</div></td><td>北京B区<br>RTX 5090 × 1<br>101机</td><td>已关机</td></tr></tbody></table></div>';
const radio = (name, checked = true) => '<label role="radio"><input type="radio" value="' + name + '" ' + (checked ? 'checked' : '') + '>' + name + '</label>';
const form = '<!doctype html><meta charset="utf-8"><body>' + radio('按量计费') + radio(region) + radio('1')
  + '<label class="el-checkbox"><input type="checkbox" checked>RTX 5090 (1/8)</label><table><tbody><tr><td>'
  + radio('target', false) + '</td><td>658机</td><td>RTX 5090</td><td>1 / 8</td><td>CPU：8核</td><td>可扩容：1000GB</td>'
  + '<td>驱动：590 CUDA：12.8</td><td>￥3.08 /时</td></tr></tbody></table>'
  + '<label class="el-checkbox"><input id="expand" type="checkbox" checked>需要扩容</label><input type="number" value="200">'
  + '<div>配置费用：￥3.08/时</div><div>日常费用：￥1.33/日</div><button>创建并开机</button>'
  + '<script>localStorage.setItem("token","offline");window.clicks=[];document.querySelector("button").onclick=()=>clicks.push(Date.now());</script>';
const browser = await chromium.launch({ headless: true, executablePath: process.env.AI_TEST_BROWSER, args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
try {
  const context = await browser.newContext({ serviceWorkers: 'block' }), blocked = [];
  await context.route('**/*', async route => {
    const req = route.request(), { pathname } = new URL(req.url());
    if (req.url() === url) return route.fulfill({ contentType: 'text/html', body: form });
    await delay(140);
    if (pathname === '/console/instance/list') return route.fulfill({ contentType: 'text/html', body: list });
    if (pathname === '/api/v1/instance' && req.method() === 'POST') return route.fulfill({ json: { code: 'Success',
      data: { result_total: 1, list: [{ uuid: id, status: 'shutdown', gpu_type_name: model, req_gpu_amount: 1, region_name: region }] } } });
    blocked.push(pathname); return route.abort();
  });
  const a = new AutoDLBrowserAdapter('unused-synthetic-speed');
  a.page = await context.newPage(); a.context = context; a.setSession('ready');
  a.verifyTaskOwner = async () => delay(120);
  a.clickOutcome = async () => ({ kind: 'accepted' });
  a.scanInstances = async function (...args) {
    return this === a ? [] : AutoDLBrowserAdapter.prototype.scanInstances.apply(this, args);
  };
  const times = [];
  for (const preset of [true, false]) {
    for (let i = 0; i <= samples; i++) {
      await a.page.goto(url, { waitUntil: 'networkidle' });
      if (!preset) await a.page.locator('input[type=number]').fill('100');
      const candidate = (await a.readHosts(region, model))[0];
      const start = Date.now();
      a.probed = { taskId: task.id, page: a.page, region, url, at: start };
      const quote = await a.prepare(task, candidate, source);
      assert.deepEqual(quote.baselineIds, [id]); assert.equal(quote.extraDiskGB, 200);
      let marks = 0;
      await a.submit(task, quote, () => marks++);
      const timesClicked = await a.page.evaluate(() => window.clicks);
      assert.equal(marks, 1); assert.equal(timesClicked.length, 1); assert.equal(context.pages().length, 1);
      if (i) times.push({ preset, ms: timesClicked[0] - start });
    }
    const ms = times.filter(x => x.preset === preset).map(x => x.ms).sort((a, b) => a - b);
    console.log(JSON.stringify({ preset, ms, median: ms[Math.floor(ms.length / 2)] }));
  }
  assert.deepEqual(blocked, []);
} finally { await browser.close(); }
