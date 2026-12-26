import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { AppError } from '../src/errors.mjs';
import { testConfig } from './fixtures/config.mjs';
import { fixture as engineFixture, gate } from './helpers.mjs';
import { fakeCheckbox, fakeLabels } from './fixtures/fake-checkbox.mjs';

const row = (id, { model = 'RTX 4090', available = 2, price = 1 } = {}) => ({ id,
  cells: ['', '101机', model, available + ' / 8', 'CPU：8核', '合成 CPU', '可扩容：1000GB', '驱动：550 CUDA：12.8', `￥${price} /时`] });

// 内存中的分页列表和准备表单：使用真实 prepare/locateHost/scanHosts，不启动浏览器或点击付费按钮。
function fixture(mode, pages, index = 1) {
  const adapter = new AutoDLBrowserAdapter('unused-isolated-prepare-profile');
  const config = testConfig({ mode, action: 'execute', paidConsent: true, copyDataDisk: false });
  const task = { id: 'synthetic-task', config };
  const source = { id: config.sourceId, region: '北京B区', gpuModel: 'RTX 4090', gpuCount: 1,
    stopped: true, extraDiskGB: 0, sourceCuda: '12.1' };
  const view = { index, firstClicks: 0, nextClicks: 0, selected: [], baselineClosed: 0, reads: 0, settles: 0 };
  const visible = () => pages[view.index];
  adapter.settle = async () => { view.settles++; };
  adapter.selectModel = async () => {};
  adapter.radio = async name => { if (name === 'target') view.selected.push(name); };
  adapter.canReuseProbe = () => true;
  adapter.startBaseline = async () => ({ collect: async () => mode === 'clone' ? [source] : [],
    close: async () => { view.baselineClosed++; } });
  adapter.checkbox = async (_control, checked) => { assert.equal(checked, false); };
  adapter.checkGpuCountKept = async count => { assert.equal(count, 1); };
  adapter.selectImage = async () => config.imagePath.join(' / ');
  adapter.submitButton = async () => ({ isEnabled: async () => true, click: async () => assert.fail('准备测试不能提交') });
  adapter.radioLabel = id => ({ count: async () => visible().some(item => item.id === id) ? 1 : 0, scrollIntoViewIfNeeded: async () => {} });
  adapter.page = {
    url: () => mode === 'clone' ? 'https://www.autodl.com/cloneInstance?id=synthetic-source&copy_data_disk=&use_address=' : 'https://www.autodl.com/create',
    locator(selector) {
      if (selector === 'table tbody tr') return { evaluateAll: async () => { view.reads++; return visible(); } };
      if (selector === '.el-pagination .btn-next:visible') return { count: async () => pages.length > 1 ? 1 : 0,
        isEnabled: async () => view.index < pages.length - 1,
        click: async () => { view.nextClicks++; view.index++; } };
      if (selector === '.el-pagination .number') return { filter: () => ({ count: async () => 1,
        first: () => ({ click: async () => { view.firstClicks++; view.index = 0; } }) }) };
      if (selector === '.el-table__body-wrapper') return { evaluateAll: async () => false };
      if (selector === 'label.el-checkbox') return { filter: () => ({}) };
      if (selector === 'body') return { innerText: async () => '配置费用：￥1.00/时\n日常费用：￥0.00/日' };
      throw Error('unexpected synthetic locator: ' + selector);
    },
  };
  return { adapter, task, source, view, prepare: () => adapter.prepare(task, { id: 'target', region: '北京B区' }, mode === 'clone' ? source : null) };
}

test('新建与克隆候选移到前页时仍能准确找回并完成报价准备', async () => {
  for (const mode of ['create', 'clone']) {
    const f = fixture(mode, [[row('target')], [row('other')]]);
    const quote = await f.prepare();
    assert.equal(quote.host.id, 'target'); assert.equal(quote.host.available, 2);
    assert.equal(quote.hourly, 1); assert.equal(quote.imageVerified, true);
    assert.equal(f.view.firstClicks, 1); assert.equal(f.view.nextClicks, 0);
    assert.equal(f.view.reads, 1); assert.deepEqual(f.view.selected, ['target']);
    assert.equal(f.view.baselineClosed, 1);
  }
});

test('当前页候选不回第一页；移到后页也只选择目标主机', async () => {
  const current = fixture('create', [[row('other')], [row('target')]]);
  assert.equal((await current.prepare()).host.id, 'target');
  assert.equal(current.view.firstClicks, 0); assert.equal(current.view.nextClicks, 0);
  // 当前页已精确命中时，只保留最终表单加载等待，不再完整扫描同一页。
  assert.equal(current.view.settles, 1); assert.equal(current.view.reads, 1);
  const later = fixture('create', [[row('other0')], [row('other1')], [row('target')]]);
  assert.equal((await later.prepare()).host.id, 'target');
  assert.deepEqual(later.view.selected, ['target']); assert.equal(later.view.nextClicks, 2);
});

test('命中后基线开页与复用表单核验并行，主标签恢复后重读候选，按发起导航时刻计算基线年龄', async () => {
  for (const mode of ['create', 'clone']) {
    const f = fixture(mode, [[row('target')]], 0), opening = gate();
    const original = f.adapter.startBaseline, listedAt = Date.now() - 16000;
    f.adapter.startBaseline = async () => { await opening.promise; return { ...await original(), listedAt }; };
    let checked = false;
    const radio = f.adapter.radio;
    f.adapter.radio = async name => { if (name === '按量计费') checked = true; await radio(name); };
    const pending = f.prepare();
    await new Promise(resolve => setImmediate(resolve));
    const during = { checked, reads: f.view.reads, selected: [...f.view.selected] };
    opening.resolve();
    await pending;
    assert.deepEqual(during, { checked: true, reads: 0, selected: [] });
    assert.deepEqual(f.view.selected, ['target']);
    assert.equal(f.adapter.prepared.sourceCheckedAt, mode === 'clone' ? listedAt : null);
    assert.equal(f.view.baselineClosed, 1);
  }
});

test('主表提前失败仍等基线开页并关闭，基线初始化失败也关闭标签且不继续选主机', async () => {
  const f = fixture('create', [[row('target')]], 0), opening = gate();
  const original = f.adapter.startBaseline;
  f.adapter.startBaseline = async () => { await opening.promise; return original(); };
  f.adapter.radio = async () => { throw new Error('合成表单错误'); };
  const pending = assert.rejects(f.prepare(), /合成表单错误/);
  await new Promise(resolve => setImmediate(resolve));
  opening.resolve(); await pending;
  assert.equal(f.view.baselineClosed, 1);
  const g = fixture('clone', [[row('target')]], 0);
  delete g.adapter.startBaseline;
  g.adapter.context = { newPage: async () => ({
    setDefaultTimeout: () => { throw new Error('合成标签初始化失败'); },
    close: async () => { g.view.baselineClosed++; },
  }) };
  await assert.rejects(g.prepare(), /合成标签初始化失败/);
  assert.equal(g.view.baselineClosed, 1);
  assert.deepEqual(g.view.selected, []);
  assert.equal(g.adapter.prepared, null);
});

test('主机已选且扩容值一致时不重复填表，主机、扩容值变化或新租需等结算', async () => {
  for (const [mode, checked, disk, waits, initial = disk, hostChanged = false] of [
    ['clone', false, 0, 0], ['clone', true, 0, 1], ['clone', true, 200, 0],
    ['clone', true, 200, 1, 100], ['clone', true, 200, 1, 200, true], ['create', false, 0, 1]]) {
    const f = fixture(mode, [[row('target')]], 0), box = fakeCheckbox('需要扩容', { checked });
    f.task.config.extraDiskGB = disk;
    f.adapter.checkbox = (_control, want) => AutoDLBrowserAdapter.prototype.checkbox.call(f.adapter, fakeLabels([box]), want);
    let value = String(initial), fills = 0;
    f.adapter.radio = async name => name === 'target' && hostChanged;
    f.adapter.page.getByRole = () => ({ count: async () => 1, fill: async next => { value = next; fills++; }, blur: async () => {}, inputValue: async () => value });
    const quote = await f.prepare();
    assert.equal(quote.extraDiskGB, disk);
    assert.equal(fills, Number(disk !== initial));
    assert.equal(f.view.settles, waits);
    assert.equal(box.clicks, Number(checked !== (disk > 0)));
  }
});

test('本轮全量单页才可作为基线，缺项、空表、重复主键或分页均重新读取页面', async () => {
  const a = new AutoDLBrowserAdapter('unused-isolated-prepare-profile');
  const row = { uuid: 'synthetic01-abc123', region_name: '北京B区', gpu_type_name: 'RTX 5090', req_gpu_amount: 1, status: 'shutdown' };
  a.setSession('ready'); a.verifyTaskOwner = async () => {};
  const t = { ownerId: 'owner', config: { mode: 'clone', sourceId: row.uuid } };
  let page = { list: [row], result_total: 1 }, fallback = 0, closed = 0, queries = 0;
  a.observatoryInstances = async params => {
    assert.deepEqual(params, { pageIndex: 1, pageSize: 100 });
    queries++; return page;
  };
  const open = a.startBaseline.bind(a);
  a.startBaseline = async () => {
    fallback++;
    return { collect: async () => ['dom'], close: async () => { closed++; } };
  };
  const read = async () => {
    const pending = await open('RTX 5090', t);
    try { return await pending.collect(); } finally { await pending.close(); }
  };
  const first = await read();
  assert.equal(first[0].id, row.uuid); assert.equal(first[0].stopped, true);
  page = { list: [{ ...row, status: 'running' }], result_total: 1 };
  assert.equal((await read())[0].running, true); assert.equal(queries, 2); assert.equal(fallback, 0);
  const bad = [{ list: [row] }, { list: [], result_total: 0 }, { list: [row], result_total: 10 },
    { list: [row, row], result_total: 2 }, { list: [{ ...row, uuid: 'invalid' }], result_total: 1 },
    { list: [{ ...row, uuid: 'synthetic02-abc123' }], result_total: 1 },
    { list: [{ ...row, req_gpu_amount: null }], result_total: 1 }];
  for (page of bad) assert.deepEqual(await read(), ['dom']);
  assert.equal(fallback, bad.length); assert.equal(closed, bad.length);
  for (const code of ['OBSERVATORY_AUTH', 'OBSERVATORY_UNAVAILABLE', 'LOGIN_CHECK_REQUIRED']) {
    a.observatoryInstances = async () => { throw new AppError(code, '合成异常'); };
    await assert.rejects(read(), { code });
  }
  assert.equal(fallback, bad.length);
});

test('候选已消失或前页库存/型号/价格变差时仍拒绝，不选择替代主机', async () => {
  for (const mode of ['create', 'clone']) for (const candidate of [null, row('target', { available: 0 }),
    row('target', { model: 'RTX 4090D' }), row('target', { price: 100 })]) {
    const f = fixture(mode, [[candidate || row('other0')], [row('other1')]]);
    await assert.rejects(f.prepare(), error => error.code === 'RESOURCE_GONE');
    assert.deepEqual(f.view.selected, []); assert.equal(f.adapter.prepared, null);
    assert.equal(f.view.baselineClosed, 1);
  }
});

test('新租与克隆准备时地区、型号、卡数或候选主机转为禁用，均按竞争失败继续监测', async () => {
  for (const mode of ['create', 'clone']) for (const blocked of ['北京B区', 'RTX 4090', '1', 'target']) {
    const f = fixture(mode, [[row('target')]], 0);
    f.adapter.radio = f.adapter.selectModel = async name => {
      if (name === blocked) throw new AppError('OPTION_DISABLED', '选项已变灰');
    };
    await assert.rejects(f.prepare, error => error.code === 'RESOURCE_GONE' && error.race === true);
    assert.equal(f.adapter.prepared, null);
    assert.equal(f.view.baselineClosed, 1);
  }
});

test('计费方式、镜像不可用或选项身份不明不能归为普通缺卡', async () => {
  for (const [step, code] of [['radio', 'OPTION_DISABLED'], ['selectImage', 'OPTION_DISABLED'], ['selectModel', 'DOM_CHANGED']]) {
    const f = fixture('create', [[row('target')]], 0);
    f.adapter[step] = async () => { throw new AppError(code, '需要核对设置'); };
    await assert.rejects(f.prepare, error => error.code === code && !error.race);
    assert.equal(f.view.baselineClosed, 1);
  }
});

// 使用真实 prepare/locateHost 的异常进入任务引擎，确认普通库存竞争不会触发错误退避。
test('准备时确认候选消失属于普通竞争，不增加错误计数或翻倍等待', async t => {
  const gone = fixture('create', [[row('other0')], [row('other1')]]);
  const f = engineFixture(t, { mode: 'create', availableAfter: 0, pollSeconds: 10 });
  f.adapter.prepare = () => gone.prepare();
  const started = f.clock();
  await f.engine.tick();
  assert.equal(f.task.state, 'watching'); assert.equal(f.task.errors, 0);
  assert.equal(f.task.raceLosses, 1); assert.equal(f.task.nextCheckAt, started + 10000);
  assert.equal(f.submissions, 0); assert.deepEqual(gone.view.selected, []);
});
