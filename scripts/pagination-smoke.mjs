import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { normalizeConfig } from '../src/config.mjs';

// 离线重现第二页异步加载、先清空旧行和翻页卡住。只测试扫描，不创建任务或提交。
const region = '北京B区', gpuModel = 'RTX 5090';
const config = normalizeConfig({ mode: 'clone', sourceId: 'offline012-abcdef01', regions: [region], gpuModel, gpuCount: 1, pricePolicy: 'official' });
const source = { region, hostNumber: '593机', sourceCuda: '12.8', extraDiskGB: 200 };
const browser = await chromium.launch({ headless: true, executablePath: process.env.AI_TEST_BROWSER,
  args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--no-proxy-server'] });
try {
  const context = await browser.newContext({ offline: true, serviceWorkers: 'block' });
  const adapter = new AutoDLBrowserAdapter('unused-paging'), page = await context.newPage();
  adapter.page = page;
  await page.setContent('<div class="el-pagination"><button class="btn-next">下一页</button></div>'
    + '<div class="el-loading-mask" style="display:none">加载中</div><table><tbody></tbody></table>');
  await page.waitForLoadState('networkidle');
  const run = async (scenario, firstPageOnly = false) => {
    await page.evaluate(scenario => {
      const body = document.querySelector('tbody'), next = document.querySelector('button'), mask = document.querySelector('.el-loading-mask');
      const show = (id, free) => {
        body.innerHTML = '<tr><td><input type="radio" value="' + id + '"></td><td>658机</td><td>RTX 5090</td><td>'
          + free + ' / 8</td><td>CPU：8核</td><td>可扩容：1000GB</td><td>驱动：590 CUDA：12.8</td><td>￥3.08 /时</td></tr>';
      };
      window.clicks = 0; next.disabled = false; show('first', 0);
      next.onclick = () => {
        window.clicks++;
        if (scenario === 'stuck') return;
        if (scenario === 'empty') { body.innerHTML = ''; return; }
        mask.style.display = 'block'; body.innerHTML = '';
        setTimeout(() => show('temporary', 1), 30);
        setTimeout(() => {
          show('next', scenario === 'available' ? 1 : 0);
          next.disabled = true; mask.style.display = 'none';
        }, 160);
      };
    }, scenario);
    const start = performance.now();
    const scan = await adapter.scanHosts(region, { config, source, firstPageOnly, settled: true });
    const ms = Math.round(performance.now() - start);
    assert.equal(await page.evaluate(() => window.clicks), firstPageOnly ? 0 : 1);
    assert.equal(scan.hosts.some(row => row.id === 'temporary'), false);
    if (firstPageOnly || scenario === 'stuck' || scenario === 'empty') {
      assert.equal(scan.exhausted, false); assert.equal(scan.stalled, !firstPageOnly);
      assert.deepEqual(scan.hosts.map(row => row.id), ['first']);
    } else {
      assert.deepEqual(scan.hosts.map(row => row.id), ['first', 'next']);
      assert.equal(!!scan.found, scenario === 'available'); assert.equal(scan.exhausted, scenario !== 'available');
    }
    return ms;
  };
  for (const [name, firstPageOnly] of [['available', true], ['available', false], ['unavailable', false]]) {
    await run(name, firstPageOnly);
    const times = [];
    for (let i = 0; i < 5; i++) times.push(await run(name, firstPageOnly));
    console.log(JSON.stringify({ name, firstPageOnly, times, median: times.slice().sort((a,b) => a-b)[2] }));
  }
  await run('stuck');
  await run('empty');
  console.log('PASS 未刷新、空表都不重复点击或误报已到末页');
} finally { await browser.close(); }
