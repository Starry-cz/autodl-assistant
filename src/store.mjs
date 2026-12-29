import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fail } from './errors.mjs';
import { SecretStorage } from './credentials.mjs';
import { canReplaceTask, sameTaskResource } from './task-conflicts.mjs';
import { carryRejections, activeCooldowns, REJECTION_KEEP_MS } from './host-cooldown.mjs';
import { emptyMonitor, MONITOR_SAMPLE_LIMIT } from './task-monitor.mjs';
export class Store {
  constructor(dir, { clock = () => Date.now(), secretProtector } = {}) {
    this.secretStorage = new SecretStorage(secretProtector);
    this.clock = clock;
    this.dir = path.resolve(dir); this.file = path.join(this.dir, 'state.json');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(this.file)) {
      try {
        this.data = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^\uFEFF/, ''));
        if (this.data.version !== 1 || !Array.isArray(this.data.tasks) || !Array.isArray(this.data.notifications)) throw new Error('schema');
        if (this.data.deletedReceipts?.some(r => !r || typeof r.instanceId !== 'string')
          || this.data.deletedRejections?.some(r => !r?.config || !Number.isFinite(r.rejection?.at))) throw new Error('deleted');
        this.data.settings ||= {};
        if (typeof this.data.settings !== 'object' || Array.isArray(this.data.settings)) throw new Error('settings');
        const states = new Set(['queued','watching','preparing','submitting','verifying','paused','cancelled','expired','found','attention','reconciling','completed']);
        for (const t of this.data.tasks) {
          if (!t || typeof t.id !== 'string' || !t.config || !['demo','autodl'].includes(t.config.provider)
            || !states.has(t.state) || !Array.isArray(t.logs) || !Number.isFinite(t.deadlineAt) || !Number.isFinite(t.nextCheckAt)) throw new Error('task');
          if (t.operation && !['intent','click_started','accepted'].includes(t.operation.stage)) throw new Error('operation');
          if (t.removedAt != null && (t.state !== 'cancelled' || !['click_started','accepted'].includes(t.operation?.stage))) throw new Error('removed');
        }
        if (this.data.notifications.some(n => !n || typeof n.key !== 'string' || !n.deliveries || typeof n.deliveries !== 'object')) throw new Error('notification');
      } catch { fail('STATE_CORRUPT', '任务状态文件损坏，已停止启动以防重复创建；请保留 .runtime/state.json 并核对 AutoDL 实例'); }
    } else this.data = { version: 1, tasks: [], notifications: [], settings: {}, createdAt: this.clock() };
    // 将旧版本已记住的明文凭据迁移为系统加密；无权限时停止，绝不明文降级。
    let changed=this.secretStorage.restore(this.data);
    // 旧任务没有采样历史时保持空白；重启不能沿用上一次进程未完成的“检查中”。
    for (const task of this.data.tasks) {
      if (!task.monitor) { task.monitor = emptyMonitor(); changed = true; }
      if (task.monitor.checking) { task.monitor.checking = false; changed = true; }
      if (task.monitor.samples.length > MONITOR_SAMPLE_LIMIT) {
        task.monitor.samples = task.monitor.samples.slice(-MONITOR_SAMPLE_LIMIT); changed = true;
      }
    }
    // 保留旧记录和提交回执，只停用旧演练任务；绝不转换成真实任务。
    for (const task of this.data.tasks) if (task.config.provider==='demo' && !task.legacyDisabled) {
      task.legacyDisabled=true; task.legacyState=task.state;
      if (!['completed','cancelled','expired'].includes(task.state)) task.state='cancelled';
      task.updatedAt=this.clock();
      task.logs.push({at:this.clock(),level:'warn',message:'旧版演练任务已停用，记录保留在本机，不再执行或发送通知'});
      task.logs=task.logs.slice(-200); changed=true;
    }
    if (changed) this.save();
  }
  save() {
    if (this.data.deletedRejections?.length) {
      const now = this.clock();
      this.data.deletedRejections = this.data.deletedRejections.filter(r => now - r.rejection.at < REJECTION_KEEP_MS);
    }
    const serialized = JSON.stringify(this.secretStorage.serialize(this.data), null, 2);
    const temp = `${this.file}.tmp`;
    const fd = fs.openSync(temp, 'w', 0o600);
    try { fs.writeFileSync(fd, serialized); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    // Windows 读者短暂占用文件时，只重试原子替换。保持写入同步，提交标记未落盘就不能点击。
    for (let retry = 0; ; retry++) {
      try { fs.renameSync(temp, this.file); break; }
      catch (error) {
        if (retry >= 3 || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * 2 ** retry);
      }
    }
  }
  tasks() { return this.data.tasks; }
  get(id, { removed = false } = {}) {
    const task = this.data.tasks.find(t => t.id === id && (t.removedAt != null) === removed);
    if (!task) fail('NOT_FOUND', '任务不存在', { status: 404 });
    return task;
  }
  remove(task) {
    if (task.config.provider !== 'autodl') fail('PROVIDER_REMOVED', '旧版演练任务已停用', { status: 410 });
    if (task.state === 'submitting') fail('BUSY', '正在提交，请等本次提交返回后再删除', { status: 409 });
    if (this.get(task.id) !== task) fail('TASK_CHANGED', '任务已变化，请刷新后再试', { status: 409 });
    const now = this.clock(), previous = this.data;
    const retained = task.state !== 'completed' && ['click_started','accepted'].includes(task.operation?.stage);
    // 已点击但未核对完的记录只移出队列。引擎仍能排除该次提交及其绑定的目标。
    const stopped = { state: 'cancelled', removedAt: now, updatedAt: now, notifyEpoch: (task.notifyEpoch || 0) + 1 };
    const tasks = retained ? previous.tasks.map(t => t === task ? { ...t, ...stopped } : t)
      : previous.tasks.filter(t => t !== task);
    const next = { ...previous, tasks, notifications: previous.notifications.filter(n => n.taskId !== task.id) };
    // 已完成任务不保留任务正文，但其目标仍不能被同时执行的其他任务误认成本次新建。
    const instanceId = task.operation?.receipt?.instanceId;
    if (!retained && instanceId && !previous.deletedReceipts?.some(r => r.ownerId === task.ownerId && r.instanceId === instanceId))
      next.deletedReceipts = [...(previous.deletedReceipts || []), { ownerId: task.ownerId, instanceId }];
    // 删除再新建也要保留近期被拒绝的点击基线，防止延迟创建后又多租一台。
    const recent = [...(previous.deletedRejections || [])];
    if (!retained) {
      const { provider, mode, sourceId, raceBoot, gpuModel, experimentSlot } = task.config;
      for (const rejection of task.submitRejections || []) if (now - rejection.at < REJECTION_KEEP_MS
        && !recent.some(r => r.ownerId === task.ownerId && r.rejection.operationId === rejection.operationId))
        recent.push({ ownerId: task.ownerId, config: { provider, mode, sourceId, raceBoot, gpuModel, experimentSlot }, rejection });
    }
    if (recent.length) next.deletedRejections = recent;
    this.data = next;
    try { this.save(); }
    catch (error) {
      this.data = previous;
      if (!['queued','watching','preparing','verifying'].includes(task.state)) throw error;
      task.state = 'paused';
      throw new Error('未能删除任务，当前进程已暂停检查。重启可能恢复旧状态，请检查磁盘空间及写入权限。', { cause: error });
    }
    // 旧一轮的异步检查持有原对象。标为停止并更新轮次，使迟到的结果不能继续点击或发出通知。
    Object.assign(task, stopped);
    // 发送中的通知也可能持有旧对象，等当前渠道返回后不能继续把这条消息发往下一个渠道。
    for (const n of previous.notifications) if (n.taskId === task.id) n.removed = true;
    return retained;
  }
  create(config, { balanceCheck = null, replaces = null, ownerId = null, resumeUntil } = {}) {
    if (replaces && (!this.data.tasks.includes(replaces) || !canReplaceTask(replaces) || !sameTaskResource(replaces, config)))
      fail('TASK_CHANGED', '旧任务状态已变化，请重新检查后再重建', { status: 409 });
    const now = this.clock(), previous = replaces ? { ...replaces } : null;
    if (resumeUntil !== undefined && (!replaces || !Number.isFinite(resumeUntil) || resumeUntil !== replaces.deadlineAt
      || resumeUntil <= now || resumeUntil > now + config.timeoutMinutes * 60000))
      fail('TASK_CHANGED', '只能沿用同一资源未过期的原任务截止时间', { status: 409 });
    const prior = (this.data.deletedRejections || []).filter(r => r.ownerId === (ownerId || undefined)
      && now - r.rejection.at < REJECTION_KEEP_MS && sameTaskResource(r, config)).map(r => r.rejection);
    const task = {
      id: randomUUID(), config, state: 'queued', createdAt: now, updatedAt: now,
      // 账号归属与任务一次落盘，切换账号后不会误用另一账号的任务。
      ...(ownerId ? { ownerId } : {}),
      deadlineAt: resumeUntil ?? now + config.timeoutMinutes * 60000, nextCheckAt: now,
      attempts: 0, errors: 0, logs: [{ at: now, level: 'info', message: '任务已建立，等待首次检查' }], operation: null, result: null,
      monitor: emptyMonitor(),
      ...(balanceCheck ? { balanceCheck } : {}), ...(replaces ? { replacesTaskId: replaces.id } : {}),
      // 重建任务沿用旧任务未过期的拒绝证据与暂不选择的主机，延迟创建保护不会因重建而失效。
      ...(replaces ? { submitRejections: carryRejections(replaces, now), hostCooldowns: activeCooldowns(replaces.hostCooldowns, now) }
        : prior.length ? { submitRejections: prior.slice(-5) } : {}),
    };
    if (replaces) Object.assign(replaces, {
      state: 'cancelled', updatedAt: now, replacedBy: task.id,
      logs: [...replaces.logs, { at: now, level: 'info', message: '已按用户选择停止此未提交任务，并用当前配置重建；原配置和日志保留' }].slice(-200),
    });
    this.data.tasks.unshift(task);
    // 新旧记录一次落盘；保存失败时恢复内存，不留下已停止旧任务或半个新任务。
    try { this.save(); }
    catch (error) {
      this.data.tasks.shift();
      if (replaces) { for (const key of Object.keys(replaces)) if (!(key in previous)) delete replaces[key]; Object.assign(replaces, previous); }
      throw error;
    }
    return task;
  }
  patch(task, patch, log = null) {
    // 同一步产生的状态和日志一次持久化。付费意图与点击边界仍各自独立写盘。
    if (log) patch = { ...patch, logs: [...task.logs.slice(-199), { at: this.clock(), ...log }] };
    const previous = { ...task };
    Object.assign(task, patch, { updatedAt: this.clock() });
    try { this.save(); }
    catch (error) {
      // 普通修改失败后仍以已保存状态为准，避免下次无关写盘意外提交此次修改。
      for (const key of Object.keys(patch)) if (!Object.hasOwn(previous, key)) delete task[key];
      Object.assign(task, previous);
      // 点击边界与平台回执是去重证据。一旦出现就留给引擎核对，不能因磁盘故障再点一次。
      if (patch.operation?.stage === 'click_started' || patch.operation?.stage === 'accepted') task.operation = patch.operation;
      if (patch.state === 'paused' || patch.state === 'cancelled') {
        // 停止指令优先；即使无法保存，当前进程也不能因为回滚继续下单。
        task.state = patch.state;
        const action = patch.state === 'paused' ? '暂停' : '取消';
        throw new Error(`本次运行已${action}任务，但状态尚未保存。重启可能恢复旧状态，请检查磁盘空间及写入权限。`, { cause: error });
      }
      throw error;
    }
  }
  log(task, level, message, details) {
    this.patch(task, {}, { level, message, ...(details ? { details } : {}) });
  }
  enqueueNotification(task, event, message) {
    if (task.removedAt != null) return;
    const at = this.clock();
    const key = `${task.id}:${task.notifyEpoch || 0}:${event}` + (event === 'waiting' ? ':' + at : '');
    if (this.data.notifications.some(n => n.key === key)) return;
    this.data.notifications.push({ id: randomUUID(), key, taskId: task.id, event, name: task.config.name,
      message, at, deliveries: {}, attempts: 0, nextAttemptAt: at, read: false });
    // 提醒和计时起点一次落盘。写入失败时 patch 会还原时间，重启也不会重复补发。
    try {
      if (event === 'waiting') this.patch(task, { lastWaitReminderAt: at });
      else this.save();
    }
    catch (error) { this.data.notifications.pop(); throw error; }
  }
  markNotificationsRead(notifications) {
    const unread = notifications.filter(item => !item.read);
    if (!unread.length) return;
    for (const item of unread) item.read = true;
    try { this.save(); }
    catch (error) {
      // 只回滚本次改变的消息；之前已读的和其他账号的记录保持原样。
      for (const item of unread) item.read = false;
      throw error;
    }
  }
  publicState({ tasks = this.data.tasks.filter(t => t.config.provider === 'autodl'), notifications } = {}) {
    if (!notifications) {
      const legacyIds = new Set(this.data.tasks.filter(t => t.config.provider !== 'autodl').map(t => t.id));
      notifications = this.data.notifications.filter(item => !legacyIds.has(item.taskId));
    }
    return {
      notificationSettingsRevision: this.data.notificationSettingsRevision ?? 0,
      tasks: tasks.filter(t => t.removedAt == null).map(t => ({ ...t, logs: t.logs.slice(-80) })),
      removedSubmissions: tasks.filter(t => t.removedAt != null).map(t => ({ id: t.id, name: t.config.name, mode: t.config.mode })),
      notifications: notifications.slice(-100).reverse().map(n => ({ ...n })),
      settings: { waitReminderHours: 1, ...this.data.settings,
        webhookUrl: this.data.settings.webhookUrl ? '***' : '',
        webhookToken: this.data.settings.webhookToken ? '***' : '',
        wechatToken: this.data.settings.wechatToken ? '***' : '' },
    };
  }
}

