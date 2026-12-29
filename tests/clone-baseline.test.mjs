import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { fixture } from './helpers.mjs';

// 全部由离线合成数据构成。显示编号和 API 主机 ID 是两种不同的标识。
const config = { mode: 'clone', raceBoot: true, sourceId: 'offline012-abcdef01', gpuModel: 'RTX 5090', gpuCount: 1,
  regions: ['北京B区'], pricePolicy: 'official', maxGpuHourly: null, maxTotalHourly: null, maxStorageDaily: null };
const row = { uuid: config.sourceId, machine_id: 'offline012', gpu_type_name: null, status: 'shutdown',
  region_name: '北京B区', req_gpu_amount: 1 };
const original = { id: row.uuid, region: row.region_name, hostNumber: '593机', stopped: true, gpuAvailable: null,
  gpuModel: config.gpuModel, gpuCount: 1 };

function setup() {
  const a = new AutoDLBrowserAdapter('synthetic-unused');
  a.page = {}; a.setSession('ready'); a.verifyTaskOwner = async () => {};
  const task = { id: 'test-task', ownerId: 'test-owner', attempts: 2, config };
  const inspection = { row: {}, page: a.page, sourceId: row.uuid, source: original, at: Date.now(),
    taskId: task.id, ownerId: task.ownerId, attempt: task.attempts };
  const response = { result_total: 1, list: [row] };
  a.observatoryInstances = async () => response;
  const open = a.startBaseline.bind(a);
  a.startBaseline = async () => ({ collect: async () => ['dom'], close: async () => {} });
  const read = async (evidence = inspection) => {
    const baseline = await open(config.gpuModel, task, evidence);
    try { return await baseline.collect(); } finally { await baseline.close(); }
  };
  return { a, task, inspection, response, read, open };
}

test('上轮被拒后先查迟到克隆，原机库存未知也保留本轮定位，下一次命中不再重开匹配的列表', async () => {
  const { a, task, read } = setup(), order = [], target = {};
  task.submitRejections = [{ at: Date.now(), baselineIds: [original.id] }];
  a.instances = async () => { order.push('list'); return [original]; };
  a.lateCreation = () => { order.push('late'); };
  a.findInstanceRow = async (id, model, { currentPageOnly }) => {
    assert.equal(id, original.id); assert.equal(currentPageOnly, true); order.push('row');
    return { row: target, info: original };
  };
  const inspection = { taskId: task.id, ownerId: task.ownerId, attempt: task.attempts };
  inspection.source = await a.inspectBoot(task, inspection);
  assert.deepEqual(order, ['list','late','row']); assert.equal(inspection.row, target);
  assert.equal((await read(inspection))[0].gpuModel, original.gpuModel);
});

test('组合克隆单行实例缺型号时，只复用本轮原机行的型号，主键及关机状态来自新查询', async () => {
  const { read, response } = setup();
  const [source] = await read();
  assert.equal(source.gpuModel, original.gpuModel); assert.equal(source.id, original.id); assert.equal(source.stopped, true);
  assert.equal(row.gpu_type_name, null);
  for (const gpu_type_name of [undefined, '', '  ']) {
    response.list = [{ ...row, gpu_type_name }];
    assert.equal((await read())[0].gpuModel, original.gpuModel);
  }
  // 新响应出现明确型号或状态时始终以接口为准，后续 validateCloneSource 会拒绝变化的配置。
  response.list = [{ ...row, gpu_type_name: 'RTX 4090', status: 'running' }];
  const [current] = await read();
  assert.equal(current.gpuModel, 'RTX 4090'); assert.equal(current.running, true);
});

test('缺型号时，实例身份、地区、状态或列表完整性有疑问即回退到完整页面', async () => {
  const { read, response } = setup();
  for (const patch of [{ uuid: 'offline012-abcdef02' }, { machine_id: 'offline013' }, { machine_id: '593' },
    { machine_id: null }, { gpu_type_name: 0 }, { region_name: '北京A区' }, { req_gpu_amount: 2 }, { status: 'running' }, { status: 'starting' }]) {
    response.list = [{ ...row, ...patch }];
    assert.deepEqual(await read(), ['dom'], JSON.stringify(patch));
  }
  response.list = [row]; response.result_total = 2;
  assert.deepEqual(await read(), ['dom']);
  response.list.push({ ...row, uuid: 'offline014-abcdef03', gpu_type_name: config.gpuModel });
  assert.deepEqual(await read(), ['dom']);
});

test('两台已关机实例都缺型号时按本轮页面完整 ID 对齐，顺序无关，移动、运行或遗漏一条均回退', async () => {
  const { a, task, inspection, response, read } = setup();
  const other = { ...row, uuid: 'offline014-abcdef03', machine_id: 'offline014' };
  const second = { ...original, id: other.uuid, hostNumber: '805机' };
  response.list = [other, row]; response.result_total = 2;
  a.findInstanceRow = async () => ({ info: original, row: {}, visible: [original, second] });
  inspection.source = await a.inspectBoot(task, inspection);
  assert.deepEqual((await read()).map(r => [r.id, r.gpuModel]), [[second.id, config.gpuModel], [original.id, config.gpuModel]]);
  assert.equal(response.list[0].gpu_type_name, null);
  for (const patch of [{ status: 'running' }, { machine_id: 'offline017' }, { uuid: 'offline014-abcdef04' },
    { region_name: '北京A区' }, { req_gpu_amount: 2 }, { gpu_type_name: 'RTX 5090D' }]) {
    response.list = [{ ...other, ...patch }, row];
    assert.deepEqual(await read(), ['dom']);
  }
  response.list = [other, row];
  for (const visible of [[original, original], [original], [original, { ...second, stopped: false }],
    [original, { ...second, gpuModel: '' }], [original, { ...second, hostNumber: '' }]]) {
    assert.deepEqual(await read({ ...inspection, visible }), ['dom']);
  }
  assert.deepEqual(await read({ ...inspection, at: Date.now() - 11000 }), ['dom']);
});

test('接口结果不全时提前只读加载，表单提前退出也只开关一次；网络失败不追加请求', async () => {
  for (const abort of [true, false]) {
    const { a, task, inspection, response, open } = setup();
    response.result_total = 2;
    const events = [];
    a.startBaseline = async () => {
      events.push('open');
      return { collect: async () => { events.push('read'); return ['dom']; }, close: async () => events.push('close') };
    };
    const baseline = await open(config.gpuModel, task, inspection);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, ['open']);
    if (!abort) assert.deepEqual(await baseline.collect(), ['dom']);
    await baseline.close();
    assert.deepEqual(events, abort ? ['open', 'close'] : ['open', 'read', 'close']);
    a.observatoryInstances = async () => { throw Error('offline'); };
    await assert.rejects(open(config.gpuModel, task, inspection).then(async item => {
      try { await item.collect(); } finally { await item.close(); }
    }), /offline/);
    assert.equal(events.filter(e => e === 'open').length, 1);
  }
});

test('组合任务零汇总不更新翻页时间，下轮有卡立即查看后页，原机有卡时不再查同区', async t => {
  const f = fixture(t, { ...config, action: 'observe', scanScope: 'first-page', fullScanSeconds: 60, availableAfter: 2 });
  f.adapter.sourceCuda = '12.8'; f.task.lastFullScanAt = f.clock() - 2000;
  const before = f.task.lastFullScanAt, scopes = [], probe = f.adapter.probe.bind(f.adapter);
  f.adapter.inspectBoot = async () => original;
  f.adapter.probe = async (task, options) => {
    scopes.push(options.scope);
    return scopes.length === 1 ? { catalogOnly: true, catalogTotal: 8, source: null, complete: true, scope: options.scope, hosts: [] }
      : probe(task, options);
  };
  await f.engine.step(f.task);
  assert.equal(f.task.lastFullScanAt, before); assert.equal(f.task.state, 'watching');
  await f.engine.step(f.task);
  assert.deepEqual(scopes, ['first-page', 'full']); assert.equal(f.task.state, 'found');
  f.engine.control(f.task, 'resume');
  f.adapter.inspectBoot = async () => ({ ...original, gpuAvailable: true });
  await f.engine.step(f.task);
  assert.equal(f.task.state, 'found'); assert.equal(scopes.length, 2); assert.equal(f.submissions, 0);
});

test('仅同区已绑定的目标与正在克隆的原机可显示占用，相同容量不是完成证据', async () => {
  const { task, a } = setup(), id = 'offline014-abcdef03', used = 80 * 2 ** 30;
  task.operation = { stage: 'accepted', sourceId: config.sourceId, quote: { copyDataDisk: true }, receipt: { instanceId: id } };
  const target = { ...original, id, stopped: false, running: true, hostNumber: '748机', copyComplete: false };
  a.instances = async () => [original, target];
  const usage_info = { data_disk_used_size: used, data_disk_total_size: 250 * 2 ** 30 };
  const from = { ...row, status: 'shutdown_cloning', usage_info }, to = { ...row, uuid: id, status: 'running', usage_info };
  const data = { result_total: 2, list: [from, to] };
  a.observatoryInstances = async () => data;
  const { instance } = await a.reconcile(task);
  assert.equal(instance.progress, '数据盘复制中'); assert.equal(instance.copyComplete, false);
  assert.deepEqual(instance.copyActivity, { sourceBytes: used, targetBytes: used });
  for (const patch of [{ uuid: 'offline015-abcdef07' }, { status: 'shutdown' }, { start_mode: 'non_gpu' },
    { region_name: '北京A区' }, { req_gpu_amount: 2 }]) {
    data.list = [from, { ...to, ...patch }];
    assert.equal((await a.reconcile(task)).instance.copyActivity, undefined);
  }
  data.list = [{ ...from, status: 'shutdown' }, to];
  assert.equal((await a.reconcile(task)).instance.copyComplete, false);
  data.list = [from, to]; data.result_total = 3;
  assert.equal((await a.reconcile(task)).instance.copyActivity, undefined);
  task.operation.quote.copyDataDisk = false;
  a.observatoryInstances = async () => assert.fail('未复制数据盘时无需额外查询');
  await a.reconcile(task);
});

test('大盘复制进展仅刷新核验窗口，停滞仍提醒，恢复后继续同一回执不延长授权或重复创建', async t => {
  const f = fixture(t, { mode: 'clone', pollSeconds: 3, copyDataDisk: true });
  await f.engine.tick();
  const op = f.task.operation, id = op.receipt.instanceId, deadline = f.task.deadlineAt;
  let gib = 57;
  f.adapter.reconcile = async () => ({ instance: { id, running: true, gpuVerified: true, copyComplete: false,
    progress: '数据盘复制中', copyActivity: { sourceBytes: 246 * 2 ** 30, targetBytes: gib * 2 ** 30 } } });
  await f.due(12 * 60000);
  assert.equal(f.task.nextCheckAt, f.clock() + 30000);
  gib = 180; await f.due(20 * 60000);
  assert.match(f.task.lastProgress, /目标已用 180.0 GiB/); assert.equal(f.task.state, 'verifying');
  const lastChange = f.task.verifySince;
  gib = 175; await f.due(20 * 60000);
  assert.equal(f.task.verifySince, lastChange);
  gib = 180; await f.due(11 * 60000);
  assert.equal(f.task.state, 'attention');
  f.engine.control(f.task, 'resume'); assert.equal(f.task.deadlineAt, deadline);
  gib = 246; await f.engine.tick(); assert.equal(f.task.state, 'verifying');
  f.adapter.reconcile = async () => ({ instance: { id, running: true, gpuVerified: true, copyComplete: true } });
  await f.due(31000);
  assert.equal(f.task.state, 'completed'); assert.equal(f.task.operation.id, op.id); assert.equal(f.submissions, 1);
  assert.equal(f.task.logs.filter(log => log.message === '数据盘复制完成，目标 GPU 实例已运行').length, 1);
  assert.equal(f.store.data.notifications.filter(note => note.event === 'completed').length, 1);
});

test('非组合、换账号、换页面、跨轮及未绑定行均无法补型号，表单准备期间过期也回退', async () => {
  const { read, task, inspection, open } = setup();
  for (const patch of [{ row: null }, { page: {} }, { ownerId: 'another' }, { taskId: 'another' }, { attempt: 1 },
    { sourceId: 'offline012-abcdef02' }, { source: null }, { at: Date.now() + 60000 }]) {
    assert.deepEqual(await read({ ...inspection, ...patch }), ['dom']);
  }
  for (const patch of [{ id: 'offline012-abcdef02' }, { stopped: false }, { gpuModel: 'RTX 4090' }, { gpuCount: 2 },
    { region: '北京A区' }, { hostNumber: '' }, { gpuAvailable: true }]) {
    assert.deepEqual(await read({ ...inspection, source: { ...original, ...patch } }), ['dom']);
  }
  const baseline = await open(config.gpuModel, task, inspection);
  inspection.at -= 10000;
  assert.deepEqual(await baseline.collect(), ['dom']); await baseline.close();
  task.config = { ...config, raceBoot: false };
  assert.deepEqual(await read({ ...inspection, at: Date.now() }), ['dom']);
});

test('引擎只在本轮把绑定原机行的证据传给扫描和准备，预检结果不复用旧定位', async t => {
  const f = fixture(t, { ...config, action: 'observe', availableAfter: 2 });
  f.task.ownerId = 'test-owner'; f.adapter.sourceCuda = '12.8';
  const calls = [], probe = f.adapter.probe.bind(f.adapter), prepare = f.adapter.prepare.bind(f.adapter);
  f.adapter.inspectBoot = async (task, inspection) => {
    Object.assign(inspection, { page: {}, row: {}, at: Date.now(), sourceId: task.config.sourceId });
    return original;
  };
  f.adapter.probe = async (task, options) => { calls.push(options.inspection); return probe(task, options); };
  f.adapter.prepare = async (task, host, source, evidence) => { calls.push(evidence); return prepare(task, host, source); };
  await f.engine.step(f.task);
  assert.equal(calls[0].source, original); assert.equal(calls[0].attempt, 1); assert.equal(calls[0].ownerId, f.task.ownerId);
  await f.engine.step(f.task, { precheck: { kind: 'boot', verdict: 'empty', checkedAt: f.clock(),
    instance: { ...original, gpuAvailable: false } } });
  assert.equal(f.task.state, 'found'); assert.deepEqual(calls.slice(1), [undefined, undefined]);
  f.engine.control(f.task, 'resume');
  await f.engine.step(f.task);
  assert.equal(f.task.state, 'found'); assert.equal(calls[3].taskId, f.task.id);
  assert.equal(calls[3], calls[4]); assert.notEqual(calls[0], calls[3]);
});
