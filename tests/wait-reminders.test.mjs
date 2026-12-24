import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers.mjs';
import { Store } from '../src/store.mjs';
import { Engine } from '../src/engine.mjs';
import { Notifier } from '../src/notifications.mjs';

// 只推进隔离任务的模拟时钟，不等待真实小时，也不连接平台。
const hour = 3600000;
const original = { id: 'synthetic-source', region: '北京B区', gpuModel: 'RTX 4090', gpuCount: 1, stopped: true, gpuAvailable: false };
const modes = [
  ['新租', { mode: 'create' }],
  ['原实例开机', { mode: 'boot' }],
  ['同区克隆', { mode: 'clone' }],
  ['组合', { mode: 'clone', raceBoot: true, pricePolicy: 'official', balanceGuard: false,
    maxGpuHourly: null, maxTotalHourly: null, maxStorageDaily: null }],
];

for (const [label, input] of modes) test(label + '按小时提醒，继续检查，有卡后只提交一次', async t => {
  const f = fixture(t, { ...input, availableAfter: Infinity, pollSeconds: 10 });
  const deadline = f.task.deadlineAt;
  let clicks = 0;
  f.adapter.inspectBoot = async () => original;
  f.adapter.boot = async (_task, mark) => { mark(); clicks++; return {}; };
  await f.engine.tick();
  await f.due(hour - 10000);
  assert.equal(f.store.data.notifications.length, 0);
  await f.due(10000);
  assert.equal(f.task.state, 'watching');
  assert.equal(f.task.nextCheckAt, f.clock() + 10000);
  assert.equal(f.task.deadlineAt, deadline);
  assert.equal(f.store.data.notifications.length, 1);
  assert.match(f.store.data.notifications[0].message, /1 小时.*仍在监测/);
  await f.due(10000); await f.due(hour - 10000);
  const notes = f.store.data.notifications;
  assert.deepEqual(notes.map(n => n.event), ['waiting', 'waiting']);
  assert.notEqual(notes[0].key, notes[1].key);
  assert.equal(f.submissions + clicks, 0);
  f.adapter.availableAfter = 1;
  f.adapter.inspectBoot = async () => ({ ...original, gpuAvailable: true });
  await f.due(hour);
  assert.equal(f.task.state, 'verifying');
  await f.due(10000);
  assert.equal(f.submissions + clicks, 1);
  assert.equal(notes.filter(n => n.event === 'waiting').length, 2);
});

test('两小时提醒跨重启去重，休眠不补发，手动恢复重新计时，关闭后仍监测', async t => {
  const f = fixture(t, { action: 'observe', availableAfter: Infinity });
  f.store.data.settings.waitReminderHours = 2;
  await f.due(hour); assert.equal(f.store.data.notifications.length, 0);
  await f.due(hour); assert.equal(f.store.data.notifications.length, 1);
  await f.engine.stop();
  const store = new Store(f.dir, { clock: f.clock }), task = store.get(f.task.id);
  const engine = new Engine(store, { autodl: f.adapter }, f.notifier, { clock: f.clock, random: () => 0 });
  t.after(() => engine.stop());
  await engine.tick(); assert.equal(store.data.notifications.length, 1);
  f.advance(5 * hour); await engine.tick(); assert.equal(store.data.notifications.length, 2);
  engine.control(task, 'pause'); f.advance(3 * hour); await engine.tick();
  engine.control(task, 'resume'); await engine.tick();
  f.advance(hour); await engine.tick(); assert.equal(store.data.notifications.length, 2);
  f.advance(hour); await engine.tick(); assert.equal(store.data.notifications.length, 3);
  store.data.settings.waitReminderHours = 0;
  f.advance(4 * hour); await engine.tick(); assert.equal(store.data.notifications.length, 3);
  assert.equal(task.state, 'watching');
  f.adapter.availableAfter = 1;
  f.advance(30000); await engine.tick();
  assert.equal(task.state, 'found'); assert.equal(store.data.notifications.at(-1).event, 'found');
});

test('等待提醒写盘失败仍按时检查，下一轮可重试，达到用户时限只收到到期通知', async t => {
  const f = fixture(t, { mode: 'boot', timeoutMinutes: 120 });
  f.adapter.inspectBoot = async () => ({ ...original, gpuAvailable: null });
  f.adapter.boot = async () => ({ noStock: true, message: '主机空闲 GPU 不足' });
  const save = f.store.save.bind(f.store);
  f.store.save = () => { if (f.task.lastWaitReminderAt) throw Error('合成提醒写入失败'); save(); };
  const report = t.mock.method(console, 'error', () => {});
  await f.due(hour);
  assert.equal(report.mock.callCount(), 1);
  assert.equal(f.task.state, 'watching'); assert.equal(f.task.operation, null);
  assert.equal(f.task.nextCheckAt, f.clock() + 20000);
  assert.equal(f.task.lastWaitReminderAt, undefined); assert.equal(f.store.data.notifications.length, 0);
  f.store.save = save;
  await f.due(20000); await f.due(hour - 20000);
  assert.equal(f.task.state, 'expired');
  assert.deepEqual(f.store.data.notifications.map(n => n.event), ['waiting', 'boot-timeout']);
});

test('重新启用外部渠道时不补发过期或已停止的等待提醒', async t => {
  const f = fixture(t, { availableAfter: Infinity });
  await f.due(hour); await f.due(hour);
  const sent = [];
  const notifier = new Notifier(f.store, { clock: f.clock, fetchImpl: async (_url, init) => {
    sent.push(JSON.parse(init.body)); return new Response('{}');
  } });
  f.store.data.settings = { webhookEnabled: true, webhookUrl: 'https://synthetic.invalid', rememberCredentials: false };
  await notifier.flush();
  assert.equal(sent.length, 1); assert.match(sent[0].content, /2 小时/);
  await f.due(hour); f.engine.control(f.task, 'pause'); await notifier.flush();
  assert.equal(sent.length, 1);
});
