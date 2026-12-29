'use strict';
const $ = (selector, root=document) => root.querySelector(selector);
const $$ = (selector, root=document) => [...root.querySelectorAll(selector)];
const token = $('meta[name="local-token"]').content;
const esc = value => String(value ?? '').replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const time = (n, full=false) => n ? new Date(n).toLocaleString('zh-CN', full ? {hour12:false} : {hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}) : '—';
const STATES = {queued:'等待首次检查',watching:'监测库存',preparing:'核对配置',submitting:'提交中',verifying:'验证实例与数据',reconciling:'等待核对',paused:'已暂停',found:'已找到资源',completed:'已完成',attention:'需要处理',expired:'监测已到期',cancelled:'已停止'};
const modeLabel = mode => ({create:'新建实例',boot:'原实例开机',clone:'迁移克隆'}[mode] || mode);
// 一条组合任务可以命中任一分支；收据及后续核验只跟随已选中的操作。
const raceEnabled = () => currentMode === 'clone' && $('#task-form').elements.raceBoot.checked;
const hasExperimentSlots = () => appState.meta?.maxExperimentSlots >= 3;
const experimentLabel = config => config.mode === 'create' && hasExperimentSlots() ? '实验 ' + (Number(config.experimentSlot) || 1) : '';
const winningBranch = t => t.config.raceBoot ? (t.operation?.kind || t.raceWinner || '') : t.config.mode;
const taskModeLabel = t => t.config.raceBoot ? (winningBranch(t) === 'boot' ? '组合 · 原实例开机' : winningBranch(t) === 'clone' ? '组合 · 同区克隆' : '原实例开机或同区克隆') : [modeLabel(t.config.mode),experimentLabel(t.config)].filter(Boolean).join(' · ');
const scanLabel = c => c.mode==='boot'?'检查原实例状态':c.scanScope==='first-page'?`首页优先，约每 ${c.fullScanSeconds}s 完整翻页`:'每轮完整翻页';
const ACTIVE = ['queued','watching','preparing','submitting','verifying'];
// 已停止但请求已发送的原实例任务，只允许继续核对同一实例的结果。
const canReconcileBoot = t => winningBranch(t)==='boot'&&t.state==='cancelled'&&t.operation?.receipt?.instanceId===t.config.sourceId;
// 保留已发出的提交，恢复时由后台继续只读核对，不要求用户输入实例 ID。
const canResumeCheck = t => ['paused','attention','reconciling'].includes(t.state)&&['click_started','accepted'].includes(t.operation?.stage)&&(winningBranch(t)!=='boot'||!!t.operation.receipt?.instanceId);
const canResumeTask = t => canReconcileBoot(t)||canResumeCheck(t)||(['paused','attention','found','expired'].includes(t.state)&&(!t.operation||t.operation.receipt||(t.config.raceBoot&&t.operation.stage==='intent')));
let appState = {tasks:[],notifications:[],settings:{}}, currentMode='create', detailId=null, initialSettings=false, seenNotifications=null, toastTimer=null, fetching=false, browserAction=null, modelCatalogSignature=null;
const CUSTOM_GPU_MODEL = '__custom__';
let pendingConflict = null, conflictBusy = false, accountRevision = 0;
let savingSchedule = null, scheduleRevision = 0, taskRevision = 0;
const changingTasks = new Set();
const pollInput = $('#poll-seconds');
// 旧后台没有范围元数据时，沿用其页面原先支持的输入范围。
const legacyPoll = {min:Number(pollInput.min), max:Number(pollInput.max), default:Number(pollInput.defaultValue)};
function selectPollPreset() {
  for (const button of $$('#poll-presets button')) button.setAttribute('aria-pressed', String(button.value === pollInput.value));
}
function renderPollSettings() {
  const limits = appState.meta?.pollSeconds, {min, max, default:normal} = limits || legacyPoll;
  const presets = $('#poll-presets'), signature = [Boolean(limits), min, max, normal].join('/');
  if (presets.dataset.limits === signature) return;
  presets.dataset.limits = signature;
  const pristine = pollInput.value === pollInput.defaultValue;
  pollInput.min = min; pollInput.max = max; pollInput.defaultValue = normal;
  if (pristine) pollInput.value = normal;
  $('#poll-unit').textContent = min + '–' + max + ' 秒';
  presets.replaceChildren();
  if (limits) for (const seconds of new Set([3, 5, normal])) {
    if (seconds < min || seconds > max) continue;
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'text-button'; button.value = String(seconds);
    button.textContent = seconds + ' 秒'; button.setAttribute('aria-controls', 'poll-seconds');
    presets.append(button);
  }
  presets.hidden = !presets.childElementCount;
  selectPollPreset();
}
pollInput.addEventListener('input', selectPollPreset);
$('#poll-presets').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  pollInput.value = button.value;
  pollInput.dispatchEvent(new Event('input', {bubbles:true}));
});
function renderSchedule(connected = true) {
  const scheduler = appState.scheduler, field = $('#scheduler-mode'), limit = $('#scheduler-limit'), status = $('#scheduler-status');
  const selected = savingSchedule || scheduler;
  const adjustable = scheduler?.maxSupportedParallel >= 3;
  field.disabled = !connected || !scheduler || savingSchedule !== null;
  field.value = selected?.mode || '';
  $('#scheduler-limit-field').hidden = !adjustable || selected?.mode !== 'parallel';
  limit.disabled = field.disabled || !adjustable || selected?.mode !== 'parallel';
  if (selected?.maxParallel) limit.value = String(selected.maxParallel);
  const message = !connected ? '本地服务已断开' : !scheduler ? '当前后台不支持切换' : savingSchedule ? '正在保存…'
    : scheduler.mode === 'serial' ? '按顺序逐个查库存。'
    : `最多 ${scheduler.maxParallel} 项同时查库存，自动下单依次执行。`;
  if (status.textContent !== message) status.textContent = message;
}
async function saveSchedule(event) {
  const scheduler = appState.scheduler;
  if (savingSchedule || !scheduler) return;
  const mode = $('#scheduler-mode').value;
  const maxParallel = event.target.id === 'scheduler-limit' ? Number(event.target.value) : scheduler.maxParallel;
  // 串行时保留已选并行数；固定双路的旧后台只接收原先的模式字段。
  savingSchedule = {mode, maxParallel}; scheduleRevision++; renderSchedule();
  try {
    const result = await api('/api/scheduler', scheduler.maxSupportedParallel >= 3 ? savingSchedule : {mode});
    appState.scheduler = result.scheduler;
  } catch (error) { toast('调度方式保存失败：' + error.message, true); }
  finally { savingSchedule = null; scheduleRevision++; renderSchedule($('#connection').textContent === '已连接'); }
}
$('#scheduler-mode').addEventListener('change', saveSchedule);
$('#scheduler-limit').addEventListener('change', saveSchedule);
async function api(url, data) {
  const response=await fetch(url,{method:data===undefined?'GET':'POST',headers:{'X-Local-Token':token,...(data===undefined?{}:{'Content-Type':'application/json'})},...(data===undefined?{}:{body:JSON.stringify(data)})});
  const result=await response.json();
  if(!response.ok){
    const missingInterface=response.status===404&&result.error==='NOT_FOUND'&&result.message==='接口不存在';
    const message=missingInterface?'后台版本不匹配，请正常退出并重新启动助手。':result.message||'请求失败';
    const error=new Error(message);error.status=response.status;error.code=result.error;error.conflict=result.conflict;throw error;
  }
  return result;
}
function toast(message,error=false){clearTimeout(toastTimer);const node=$('#toast');node.textContent=message;node.classList.toggle('error',error);node.classList.remove('hidden');toastTimer=setTimeout(()=>node.classList.add('hidden'),6500);}
// 暂停、到期和等待状态使用灰色，避免与成功/可用状态混淆。
function badge(state,mode){const style=['attention','reconciling'].includes(state)?'warning':['cancelled','paused','expired','queued'].includes(state)?'neutral':'';return `<span class="badge ${style}">${esc(mode==='boot'?({watching:'等待原实例空卡',preparing:'核对原实例',verifying:'确认有卡运行',found:'原实例 GPU 可用'}[state]||STATES[state]||state):(STATES[state]||state))}</span>`;}
function regions(names=['北京B区']) {
  const all=appState.regions || ['北京B区','西北B区','重庆A区','内蒙B区','北京A区','佛山区'];
  if(currentMode!=='create')names=names.slice(0,1);
  $('#regions').innerHTML=all.map(r=>`<label><input type="${currentMode!=='create'?'radio':'checkbox'}" name="region" value="${esc(r)}"${names.includes(r)?' checked':''}>${esc(r)}</label>`).join('');
  $('#region-label').innerHTML=currentMode==='clone'?'源实例地区 <small>仅同地区迁移</small>':'监测地区 <small>可多选</small>';
  renderModelCatalog();
}
function selectedGpuModel(){
  const form=$('#task-form');
  return form.elements.gpuModel.value===CUSTOM_GPU_MODEL ? form.elements.customGpuModel.value.trim() : form.elements.gpuModel.value;
}
function updateGpuSelection(){
  const form=$('#task-form'),custom=currentMode!=='boot'&&form.elements.gpuModel.value===CUSTOM_GPU_MODEL,model=selectedGpuModel();
  $('#custom-gpu-field').classList.toggle('hidden',!custom);
  form.elements.customGpuModel.disabled=!custom;form.elements.customGpuModel.required=custom;
  // 克隆：型号和数量默认取源实例的规格，可以更换；源实例本身只读取。
  const source=currentMode==='clone'?window.pickedSource?.():null;
  const same=!!source&&gpuIdentity(model)===gpuIdentity(source.gpuModel)&&form.elements.gpuCount.value===String(source.gpuCount);
  $('#gpu-model-title').textContent=currentMode!=='clone'?'GPU 精确型号':source?(raceEnabled()?'原实例 GPU 型号':'目标 GPU 型号（可更换）'):'目标 GPU 型号';
  $('#metric-gpu-model').textContent=model || '尚未选择';
  $('#metric-gpu-model').classList.toggle('long-model',model.length>22);
  $('#metric-gpu-detail').textContent=model ? form.elements.gpuCount.value+' 张 · '+(currentMode==='boot'?'原实例开机':currentMode!=='clone'?'新建实例':raceEnabled()?'开机或同区克隆':!source||same?'同源型号克隆':'克隆到其他型号') : '';
  renderGpuCatalogStatus();
}
// 任务的环境 CUDA：新建取所选镜像；克隆取首次检查时从源实例读到的 CUDA。
const taskCuda=t=>winningBranch(t)==='boot'?'保留原环境':t.config.mode==='clone'?(t.source?.sourceCuda?'CUDA '+t.source.sourceCuda+'（源实例）':'CUDA 跟随源实例'):'CUDA '+t.config.cuda;
// 型号目录来自 AutoDL 创建页的“GPU 型号”筛选（按地区同步，括号内为同步时的空闲/总数）；只列所选地区有的型号。
const checkedRegions=()=>$$('input[name=region]:checked').map(n=>n.value);
const gpuIdentity=value=>String(value||'').toUpperCase().replace(/[\s_-]/g,'');
function catalogModels(){
  const catalog=appState.gpuCatalog,picked=checkedRegions(),models=new Map();
  for(const row of catalog?.regions||[]){
    if(!picked.includes(row.region))continue;
    for(const item of row.models){
      const entry=models.get(item.model)||{model:item.model,regions:[]};
      entry.regions.push({region:row.region,available:item.available,total:item.total,disabled:item.disabled});
      models.set(item.model,entry);
    }
  }
  return [...models.values()];
}
function catalogLabel(entry,multi){
  const stock=r=>Number.isInteger(r.available)&&Number.isInteger(r.total)?r.available+'/'+r.total:'';
  const parts=entry.regions.map(r=>(multi?r.region+' ':'')+stock(r)).map(s=>s.trim()).filter(Boolean);
  return entry.model+(parts.length?'（'+parts.join('，')+'）':'')+(entry.regions.every(r=>r.disabled)?'（当前不可选）':'');
}
// 当前选择不在列表中时保留为单独一项（例如换了地区或克隆源的型号），不悄悄换成别的卡；其他临时项删除。
function keepGpuModel(value,note){
  const select=$('#task-form').elements.gpuModel;
  for(const option of [...select.options])if(option.dataset.extra&&option.value!==value)option.remove();
  if(value&&value!==CUSTOM_GPU_MODEL){
    let option=[...select.options].find(o=>o.value===value);
    if(!option){option=new Option(value,'');option.value=value;option.dataset.extra='1';select.insertBefore(option,select.querySelector('option[value="'+CUSTOM_GPU_MODEL+'"]'));}
    if(option.dataset.extra&&note)option.textContent=value+'（'+note+'）';
  }
  select.value=value;
}
function renderModelCatalog(){
  const catalog=appState.gpuCatalog,entries=catalogModels(),multi=checkedRegions().length>1;
  const rows=entries.map(entry=>[entry.model,catalogLabel(entry,multi)]);
  const prompt=!catalog?'请先点“同步 AutoDL 型号”':!checkedRegions().length?'请先选择地区':rows.length?'请选择 GPU 型号':'所选地区没有同步到型号';
  const signature=JSON.stringify([prompt,rows]);
  if(signature!==modelCatalogSignature){
    modelCatalogSignature=signature;
    const form=$('#task-form'),select=form.elements.gpuModel,selected=select.value;
    const placeholder=new Option(prompt,'');placeholder.disabled=true;
    select.replaceChildren(placeholder,...rows.map(([value,label])=>new Option(label,value)),new Option('其他型号（精确填写）',CUSTOM_GPU_MODEL));
    keepGpuModel(selected,rows.some(([value])=>value===selected)?'':'所选地区当前未列出');
    updateGpuSelection();
  }
  renderGpuCatalogStatus();
}
let gpuSyncing=false,gpuSyncError='',gpuAutoFor=null;
// 同步时间与快照含义一起显示，避免将目录数值误认为即时库存。
function renderGpuCatalogStatus(){
  const catalog=appState.gpuCatalog,ready=!!window.accountReady?.(),button=$('#sync-gpus');
  // 后台会等当前一轮监测结束再读取，监测任务运行时也可以同步。
  button.disabled=gpuSyncing||!ready;
  button.textContent=gpuSyncing?'正在同步…':'同步 AutoDL 型号';
  const picked=checkedRegions(),issues=[];
  for(const region of catalog?picked:[]){
    const row=catalog.regions.find(item=>item.region===region);
    if(!row)issues.push(region+'未同步');
    else if(row.error)issues.push(region+'读取失败');
    else if(row.missing)issues.push(region+'页面上没有此地区');
    else if(row.disabled)issues.push(region+'当前不可选');
    else if(!row.models.length)issues.push(region+'没有型号');
  }
  const value=$('#task-form').elements.gpuModel.value,key=gpuIdentity(value),clone=currentMode==='clone';
  // 与监测时选型号的规则一致：忽略大小写、空格、横线和下划线。
  const unlisted=!!value&&value!==CUSTOM_GPU_MODEL&&!catalogModels().some(entry=>gpuIdentity(entry.model)===key);
  // 常态仅显示同步时间；读取异常和型号不匹配仍直接展示，避免重要状态被长说明淹没。
  const text=gpuSyncing?'正在同步各地区 GPU 型号与库存…'
    :gpuSyncError?'同步失败：'+gpuSyncError
    :!catalog?(ready?'同步后选择所需 GPU 型号。':'连接账号后同步 GPU 型号。')
    :'同步于 '+time(catalog.checkedAt,true)+' · 空闲 / 总数'+(issues.length?' · '+issues.join('、')+'，请重新同步。':'')
      +(unlisted?(clone?'源实例型号未列出，请重新同步核对。':'所选型号未列出，请核对地区或重新同步。'):'');
  const hint=$('#gpu-model-hint');
  if(hint.textContent!==text)hint.textContent=text;
  hint.classList.toggle('error',!!gpuSyncError);
}
async function syncGpuCatalog({auto=false}={}){
  if(gpuSyncing)return;gpuSyncing=true;gpuSyncError='';renderGpuCatalogStatus();
  const revision=accountRevision;
  try{
    const catalog=await api('/api/autodl/gpus',{});
    // 另一窗口已换号时，丢弃原账号的在途库存响应和同步提示。
    if(revision!==accountRevision)return;
    appState.gpuCatalog=catalog;
    const failed=catalog.regions.filter(row=>row.error||row.missing||row.disabled).map(row=>row.region);
    if(!auto||failed.length)toast('已同步 '+catalog.regions.filter(row=>row.models.length).length+' 个地区的 AutoDL 型号'+(failed.length?'；'+failed.join('、')+' 未读到，可重新同步':''),failed.length>0);
  }catch(error){if(revision!==accountRevision)return;gpuSyncError=(auto?'登录后自动刷新没有完成（'+error.message+'），可稍后点“同步 AutoDL 型号”':error.message);if(!auto)toast('同步 AutoDL 型号失败：'+error.message,true);}
  finally{gpuSyncing=false;renderModelCatalog();await refresh();}
}
function renderExperimentField() {
  const form = $('#task-form'), field = form.elements.experimentSlot, enabled = currentMode === 'create' && hasExperimentSlots();
  if (!hasExperimentSlots() && field.value !== '1') {
    // 旧后台没有实验编号；原来勾选的费用授权不能用于另一个实验。
    field.value = '1'; form.elements.paidConsent.checked = false;
  }
  $('#experiment-slot-field').hidden = !enabled;
  field.disabled = !enabled;
  const consent = $('#consent-text');
  const text = enabled ? '我授权为实验 ' + field.value + ' 按 AutoDL 提交时报价新租并开机 1 台。各实验分别计费，运行后需自行关机。'
    : raceEnabled() ? '我同意只执行一项：原实例开机并沿原方式计费，或按提交时报价新建同区克隆并开机。克隆后原实例保留，运行费用自理，需自行关机。'
    : currentMode === 'boot' ? '我授权为选中的原实例自动有卡开机，沿用原计费方式并产生费用。运行后需在 AutoDL 自行关机。'
    : '我授权按提交时 AutoDL 报价自动创建或克隆并开机，费用由本人承担。预览不锁价，运行后需自行关机。';
  if (consent.textContent !== text) consent.textContent = text;
}
$('#task-form').elements.experimentSlot.addEventListener('change', () => {
  $('#task-form').elements.paidConsent.checked = false;
  renderExperimentField();
});
// 登录后的首次同步由账号页统一串行安排，避免多个页面同时争用专用浏览器。
function updateScanSummary(){
  const {scanScope,fullScanSeconds}=$('#task-form').elements;
  $('#scan-options summary small').textContent=scanScope.value==='full'?'每轮完整翻页':
    fullScanSeconds.validity.valid&&fullScanSeconds.value?`首页优先 · 约每 ${fullScanSeconds.value} 秒完整翻页`:'首页优先';
}
function updateForm(){
  const form=$('#task-form'),execute=form.elements.action.value==='execute',boot=currentMode==='boot';
  $('#consent-label').classList.toggle('hidden',!execute);
  form.elements.paidConsent.required=execute;
  form.elements.sourceId.required=currentMode!=='create';
  form.elements.imagePath.required=currentMode==='create';
  $('#create-fields').classList.toggle('hidden',currentMode!=='create');
  $('#clone-fields').classList.toggle('hidden',currentMode==='create');
  $('#clone-options').classList.toggle('hidden',currentMode!=='clone');
  $('#boot-or-clone').hidden=!boot;
  const race = raceEnabled();
  $('#pricing-heading').textContent = race ? '克隆费用预览' : '费用预览';
  $('.flow-card').classList.toggle('hidden',currentMode!=='clone');
  $('#source-label').textContent=boot?'选择要开机的原实例':'选择源实例';
  // 开机沿用原实例配置，隐藏并禁用只属于新租/克隆的控件，避免必填项挡住提交。
  for(const id of ['resource-fields','pricing-fields','balance-fields','scan-fields']) {
    const block=$('#'+id), unavailable=boot||(race && id==='balance-fields');
    block.classList.toggle('hidden',unavailable);
    for(const input of $$('input,select,button',block))input.disabled=unavailable;
  }
  form.elements.gpuModel.required=!boot;
  form.elements.action.options[0].textContent=boot?'自动为原实例有卡开机':currentMode==='clone'?'自动克隆并开机':'自动创建并开机';
  form.elements.action.options[1].textContent=boot?'只通知原实例 GPU 可用':'只通知，停在提交之前';
  for(const choice of $$('[data-action-choice]')) {
    const selected=choice.dataset.actionChoice===form.elements.action.value;
    choice.classList.toggle('selected',selected);choice.setAttribute('aria-pressed',String(selected));
  }
  $('#action-execute-title').textContent=race?'自动抢一台':boot?'自动开机':currentMode==='clone'?'自动克隆并开机':'自动新租';
  $('#action-execute-description').textContent=race?'同一轮都有卡时，优先开原实例':boot?'原主机有卡后开机':currentMode==='clone'?'克隆环境并开机':'创建实例并开机';
  $('#action-notify-description').textContent=race?'任一处有卡时通知，不开机或克隆':boot?'有卡时通知，不开机':'有卡时通知，不创建实例';
  renderExperimentField();
  $('#submit-task').innerHTML=(boot?(execute?'开始监测并开机':'监测原实例 GPU'):(execute?'开始抢卡':'开始库存监测'))+' <span>→</span>';
  $('#task-footnote').textContent=boot?'暂停监测不会关闭云端实例。':'';
  form.elements.fullScanSeconds.disabled=boot||form.elements.scanScope.value!=='first-page';
  updateScanSummary();
  updateGpuSelection();
  window.updateAccountForm?.();
  window.renderAccount?.();
  window.updateImageForm?.();
  renderBrowser();
}
function renderServer(){
  // 磁盘代码已更新而后台仍在运行旧版本时提示；旧版后台的状态里没有 server 字段。
  const node=$('#stale-backend'),server=appState.server,stale=!server||server.codeChanged===true;
  node.hidden=!stale;
  const text=!server?'后台版本不匹配。请等待任务提交或核对完成，再正常退出并重新启动助手。'
    :'请重启以加载修改。桌面版从托盘“停止并退出”；网页版运行“停止抢卡助手.cmd”后重新启动。';
  if(stale&&node.textContent!==text)node.textContent=text;
}
function renderBrowser(){
  const session=appState.browser?.session || {state:'not_open',label:'未打开登录',message:'先打开专用浏览器，在 AutoDL 官方页面完成登录。',browserOpen:false};
  const ready=session.state==='ready'&&session.browserOpen&&(!appState.account?.enabled||!!appState.account.identity), checking=session.state==='checking';
  const busy=!!browserAction||checking, card=$('#autodl-connection'), badge=$('#browser-session-badge');
  card.dataset.session=session.state;
  badge.textContent=session.label;badge.className='badge'+(ready?'': ['expired','human_required','network_blocked','error','unknown','login_required'].includes(session.state)?' warning':' neutral');
  if(session.state==='ready'&&!ready)badge.textContent='账号待确认';
  // 已连接状态由徽标展示，错误和待登录原因继续直接显示。
  $('#browser-status').hidden=ready;
  if($('#browser-status').textContent!==session.message)$('#browser-status').textContent=session.message;
  $('#browser-checked-at').textContent=session.checkedAt?'最近核验：'+time(session.checkedAt,true):'尚未检查登录';
  $('#open-browser').disabled=busy;
  $('#open-browser').textContent=browserAction==='open'?'正在连接…':ready?'重新连接账号':['expired','login_required'].includes(session.state)?'重新登录':session.state==='human_required'?'处理人工验证':session.state==='network_blocked'?'重试打开登录':'打开登录';
  $('#check-browser').disabled=busy||!session.browserOpen;
  $('#check-browser').textContent=browserAction==='check'||checking?'正在检查…':'检查登录状态';
  $('#logout-browser').disabled=busy||!!appState.browser?.busy;
  $('#logout-browser').textContent=browserAction==='logout'?'正在退出…':'退出 AutoDL';
  $('#account-menu-logout').disabled=$('#logout-browser').disabled || (!ready&&!session.browserOpen);
  $('#check-browser').title=session.browserOpen?'检查账号连接状态':'请先打开专用浏览器';
  $('#browser-busy').classList.toggle('hidden',!appState.browser?.busy||!!browserAction||checking);
  // 账号已连接时不重复解释表单；保留开机前提和未登录指引。
  $('#live-note').hidden=ready&&currentMode!=='boot';
  $('#live-note').textContent=ready?'无卡运行的实例，请先在官网关机。':'点击左下角头像连接 AutoDL 账号。';
}
function focusLogin(){
  $('.nav-item[data-view="profile"]').click();
  $('#autodl-connection').scrollIntoView({behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth',block:'center'});
  (appState.browser?.session?.browserOpen?$('#check-browser'):$('#open-browser')).focus({preventScroll:true});
}
async function browserCommand(action,data={}){
  if(browserAction)return;
  browserAction=action;renderBrowser();
  try{
    const result=await api('/api/browser/'+action,data);
    if(result.session)appState.browser={...appState.browser,session:result.session};
    window.clearPricing?.();
    if(action==='logout'){initialSettings=false;window.resetAccountState?.();$('#logout-dialog').close();}
    toast(result.message,action==='check'&&result.session?.state!=='ready');
  }catch(error){toast(error.message,true);}
  finally{browserAction=null;renderBrowser();await refresh();if(action==='logout')window.aiRenderState?.(true);}
}
function taskActions(t, detail=false){
  const id=esc(t.id), style=detail?'button small':'text-button';
  const action=(command,label,extra='')=>`<button type="button" class="${style}${extra}" data-command="${command}" data-id="${id}">${label}</button>`;
  const buttons=[];
  if(ACTIVE.includes(t.state))buttons.push(action('pause',detail?'暂停检查':'暂停'));
  if(canResumeTask(t))buttons.push(action('resume',canReconcileBoot(t)?'继续核对原实例':canResumeCheck(t)?'继续自动核对':detail?'恢复检查':'恢复'));
  if(!detail)buttons.push(`<button type="button" class="text-button" data-detail="${id}" aria-haspopup="dialog" aria-controls="task-dialog">详情与日志</button>`);
  else if(!['completed','cancelled'].includes(t.state))buttons.push(action('cancel','停止本地任务'));
  buttons.push(action('delete',detail?'删除任务':'删除',detail?' danger':''));
  return buttons.join('');
}
function renderRemovedSubmissions(){
  const records=appState.removedSubmissions||[], panel=$('#removed-submissions');
  panel.hidden=!records.length;
  if(panel.hidden)panel.open=false;
  $('#removed-count').textContent=records.length;
  replaceKeeping($('#removed-list'),records.map(r=>`<div><span>${esc(r.name)} · ${esc(modeLabel(r.mode))}</span><button type="button" class="text-button" data-command="restore" data-id="${esc(r.id)}">找回核对记录</button></div>`).join(''));
}
function taskCard(t){
  const c=t.config,branch=winningBranch(t);
  // 默认名称已有任务类型和型号。自定义名称及已选定的组合分支仍需标明操作类型。
  const namedModel=c.name?.endsWith(' · '+c.gpuModel);
  const namedMode=c.name===(c.raceBoot?'原机或同区克隆':modeLabel(c.mode))+' · '+c.gpuModel;
  const meta=[namedMode&&!(c.raceBoot&&branch)?experimentLabel(c):taskModeLabel(t),
    namedModel?`${c.gpuCount} 张`:`${c.gpuModel} × ${c.gpuCount}`,c.regions.join(' / '),taskCuda(t)];
  const completed=branch==='clone'?(c.copyDataDisk!==false?'数据盘复制完成，目标 GPU 实例已运行':'系统盘克隆完成，目标 GPU 实例已运行（未复制数据盘）'):branch==='boot'?'原实例已确认有卡运行':'目标 GPU 实例已运行';
  // 扫描范围、分页耗时已在日志中记录，监测时卡片仅保留库存和需要处理的情况。
  const error=t.lastError||t.balanceLow?.message;
  const progress=t.state==='completed'?completed:error||((t.operation||t.state==='verifying')&&t.lastProgress);
  const strategy=c.mode==='boot'?'':c.scanScope==='first-page'?`约每 ${c.fullScanSeconds} 秒翻页`:'每轮完整翻页';
  return `<article class="task-card" data-task-id="${esc(t.id)}">
    <div class="task-top"><h3 title="${esc(c.name)}">${esc(c.name)}</h3>${badge(t.state,branch)}</div>
    <div class="task-meta">${meta.filter(Boolean).map(value=>`<span>${esc(value)}</span>`).join('')}</div>
    ${progress?`<div class="task-progress${error&&t.state!=='completed'?' error':''}">${esc(progress)}</div>`:''}
    ${window.taskMonitor.summary(t,true)}
    ${t.result?.id?`<small class="task-instance">实例 ${esc(t.result.id)}</small>`:''}
    <div class="task-bottom">
      <small title="${esc(scanLabel(c))}"><span>已查 ${esc(t.attempts)} 次</span><span>间隔 ${esc(c.pollSeconds)} 秒</span>${strategy?`<span>${esc(strategy)}</span>`:''}</small>
      <div class="task-buttons">${taskActions(t)}</div>
    </div>
  </article>`;
}
function renderTasks(){
  const tasks=appState.tasks;
  $('#metric-active').textContent=tasks.filter(t=>ACTIVE.includes(t.state)).length;
  $('#metric-done').textContent=tasks.filter(t=>t.state==='completed').length;
  $('#metric-attention').textContent=tasks.filter(t=>['attention','reconciling'].includes(t.state)).length;
  $('#task-count').textContent=tasks.length;
  const html=tasks.length?tasks.map(taskCard).join(''):`<div class="empty"><div class="empty-icon">◫</div><h3>暂无任务</h3><p>配置任务后开始监测。</p></div>`;
  replaceKeeping($('#tasks'),html);
  renderRemovedSubmissions();
  window.taskMonitor.tick();
  renderQueueToggle();
}
// 每2秒刷新一次：内容没有变化时不重写，变化时保留滚动位置和键盘焦点所在的按钮。
function replaceKeeping(node,html){
  if(node.dataset.html===html)return;
  const active=node.contains(document.activeElement)?document.activeElement:null;
  const focusKey=active?.dataset.command?'[data-command="'+active.dataset.command+'"][data-id="'+active.dataset.id+'"]':active?.dataset.detail?'[data-detail="'+active.dataset.detail+'"]':null;
  const top=node.scrollTop;
  node.innerHTML=html;node.dataset.html=html;node.scrollTop=top;
  if(focusKey)node.querySelector(focusKey)?.focus({preventScroll:true});
}
let queueCollapsed=(()=>{try{return localStorage.getItem('queueCollapsed')==='1';}catch{return false;}})();
function renderQueueToggle(){
  const panel=$('#queue-panel'),button=$('#toggle-queue'),tasks=appState.tasks||[];
  panel.classList.toggle('collapsed',queueCollapsed);
  button.textContent=queueCollapsed?'展开':'收起';button.setAttribute('aria-expanded',String(!queueCollapsed));
  const active=tasks.filter(t=>ACTIVE.includes(t.state)).length,attention=tasks.filter(t=>['attention','reconciling'].includes(t.state)).length;
  // 展开时由任务列表呈现状态，收起后再显示汇总，避免重复说明。
  $('#queue-summary').hidden=!queueCollapsed;
  $('#queue-summary').textContent=queueCollapsed?'进行中 '+active+' · 待处理 '+attention+' · 其余 '+(tasks.length-active-attention):'';
}
$('#toggle-queue').addEventListener('click',()=>{queueCollapsed=!queueCollapsed;try{localStorage.setItem('queueCollapsed',queueCollapsed?'1':'0');}catch{}renderQueueToggle();});
function delivery(n){const values=Object.entries(n.deliveries||{});return values.length?values.map(([key,val])=>`${key==='wechat'?'微信':'Webhook'}：${val.ok?'已发送':`发送失败（${val.error||'等待重试'}）`}`).join(' · '):'已记录本地消息';}
function renderNotifications(){
  $('#unread').textContent=appState.notifications.filter(n=>!n.read).length;
  replaceKeeping($('#notification-list'),appState.notifications.length?appState.notifications.map(n=>`<article class="notification-item"><h3>${!n.read?'<i class="online-dot"></i>':''}${esc(n.name)}<time>${time(n.at,true)}</time></h3><p>${esc(n.message)}</p><small>${esc(delivery(n))}</small></article>`).join(''):`<div class="empty"><div class="empty-icon">♧</div><h3>暂时没有新消息</h3><p>有空卡、执行完成或需要你处理时，会在这里留下消息。</p></div>`);
  if(seenNotifications){for(const n of appState.notifications){if(!seenNotifications.has(n.id)&&'Notification'in window&&Notification.permission==='granted'){new Notification('AutoDL 抢卡助手 · '+n.name,{body:n.message,tag:n.id,icon:'/favicon.svg'});}seenNotifications.add(n.id);}}
  else seenNotifications=new Set(appState.notifications.map(n=>n.id));
}
function manualReview(t,branch){
  const op=t.operation;
  if(!op||!['create','clone'].includes(branch))return '';
  const canBind=['attention','reconciling','paused','cancelled'].includes(t.state);
  const canCheck=canBind&&!op.receipt?.instanceId&&['click_started','accepted'].includes(op.stage);
  const canVerify=op.receipt?.instanceId&&branch==='clone'&&t.config.copyDataDisk!==false&&['attention','verifying','paused'].includes(t.state);
  if(!canBind&&!canVerify)return '';
  return `<details id="manual-review" class="inline-disclosure"><summary>手动核验（可选）</summary>
    ${canBind?`<form class="inline-form" id="attach-form"><label>手动绑定此次创建的目标实例 ID<input name="instanceId" placeholder="目标完整 ID，不是源实例" required></label><button class="button small" type="submit">校验并绑定</button></form>`:''}
    ${canCheck?`<div class="notice"><p>${t.config.raceBoot?'提交至少 2 分钟后可重新核对。组合任务会保留本次克隆记录，不会转为开机或重复提交。':'提交至少 2 分钟后可重新核对。若未发现新增实例，手动核对会清除提交记录，请先确认没有未完成的订单。'}</p><button type="button" class="button small" data-command="recheck" data-id="${esc(t.id)}">重新核对实例列表</button></div>`:''}
    ${canVerify?`<div class="notice"><p>仅在已登录目标实例并检查过文件时使用。</p><label class="check-label"><input type="checkbox" id="data-confirmed" data-instance-id="${esc(op.receipt.instanceId)}">我已检查目标数据盘，数据复制完整</label><button type="button" class="button small" data-command="verify-data" data-id="${esc(t.id)}">提交人工数据核验</button></div>`:''}
  </details>`;
}
function renderDetail(){
  const t=appState.tasks.find(t=>t.id===detailId);
  if(!t){$('#task-dialog').close();detailId=null;return;}
  const c=t.config;
  if($('#task-dialog').contains(document.activeElement)&&['INPUT','TEXTAREA','SELECT'].includes(document.activeElement.tagName))return;
  $('#detail-title').textContent=[c.name,experimentLabel(c)].filter(Boolean).join(' · ');
  const branch = winningBranch(t);
  // 本地接口建立的限价组合也要展示实际边界，原机分支没有新增磁盘费用。
  const raceLimits = c.raceBoot && c.pricePolicy === 'limits'
    ? `单卡 ≤ ¥${esc(c.maxGpuHourly)}/时，合计 ≤ ¥${esc(c.maxTotalHourly)}/时<br>${branch==='boot'?'原机沿用已有磁盘':'克隆磁盘 ≤ ¥'+esc(c.maxStorageDaily)+'/日'}` : '';
  const html=`<div id="detail-state">${badge(t.state,branch)} ${c.raceBoot?taskModeLabel(t)+' · ':''}${c.action==='execute'?'发现后自动提交':'仅监测通知'}</div><div class="detail-grid"><div><small>资源条件</small>${esc(c.gpuModel)} × ${c.gpuCount} / ${esc(taskCuda(t))}<br>${esc(c.regions.join('、'))}<br>${c.pollSeconds}s 检查间隔 · ${esc(scanLabel(c))}</div><div><small>${raceLimits?'组合限价':branch==='boot'?'原实例计费':c.raceBoot&&!branch?'组合计费':c.pricePolicy==='official'?'平台报价':'单价边界'}</small>${raceLimits || (branch==='boot'?'沿用原实例计费方式，价格请在 AutoDL 确认。':c.raceBoot&&!branch?'原实例沿用原计费方式；同区克隆按提交时的平台报价创建并开机，原实例保留。':c.pricePolicy==='official'?(t.quote?`按平台报价：单卡 ¥${esc(t.quote.host?.price)}/时<br>配置 ¥${esc(t.quote.hourly)}/时，磁盘 ¥${esc(t.quote.storageDaily)}/日`:'按提交时的平台报价，等待完整报价'):`单卡 ≤ ¥${esc(c.maxGpuHourly)}/时<br>配置总价 ≤ ¥${esc(c.maxTotalHourly)}/时，磁盘 ≤ ¥${esc(c.maxStorageDaily)}/日`)}</div><div><small>${branch==='boot'?'要开机的原实例':c.mode==='clone'?'源实例':'基础镜像'}</small>${esc(c.mode!=='create'?c.sourceId:c.imagePath.join(' / ')||'待核对')}${branch==='clone'?(t.source?'<br>源实例 '+esc(t.source.gpuModel||'型号未知')+' × '+esc(t.source.gpuCount??'?')+' · '+esc(t.source.sourceCuda?'CUDA '+t.source.sourceCuda:'CUDA 待读取')+'（只读）':'')+'<br>'+(c.copyDataDisk!==false?'含数据盘复制':'仅系统盘，未复制数据盘'):''}</div><div><small>提交状态</small>${t.operation?esc({intent:'操作意图已保存',click_started:t.state==='verifying'?'已点击，正在自动核对结果':'已点击，结果待核对',accepted:t.state==='completed'?'已确认实例运行':'平台已受理'}[t.operation.stage]||t.operation.stage):'尚未提交'}<br>${t.operation?.receipt?.instanceId?esc(t.operation.receipt.instanceId):''}</div></div>${t.balanceCheck?.pendingQuote?'<p class="dialog-note">等待完整报价后核对余额。</p>':t.balanceCheck?`<p class="dialog-note">最近余额预检：可用 ¥${esc(t.balanceCheck.available)} / 所需 ¥${esc(t.balanceCheck.required)}，按${t.balanceCheck.basis==='limits'?'价格上限':'实际报价'}及预计 ${esc(t.balanceCheck.hours)} 小时估算，${t.balanceCheck.includeVouchers?'含':'不含'}代金券。预检于 ${time(t.balanceCheck.checkedAt,true)}。</p>`:''}${t.lastError?`<div class="notice">${esc(t.lastError)}</div>`:''}${(t.hostCooldowns||[]).some(r=>r.until>appState.now)?`<p class="dialog-note">暂缓重试的主机：${(t.hostCooldowns||[]).filter(r=>r.until>appState.now).map(r=>esc(r.hostNumber||r.hostId)+' 约 '+Math.max(1,Math.ceil((r.until-appState.now)/60000))+' 分钟后，'+esc(r.reason)).join('；')}</p>`:''}${t.quote&&branch!=='boot'?`<p class="dialog-note">最后报价：配置 ¥${t.quote.hourly}/时，磁盘 ¥${t.quote.storageDaily}/日，额外扩容 ${t.quote.extraDiskGB} GB。实际费用按运行时长计费，需自行关机。</p>`:''}<div class="detail-actions">${taskActions(t,true)}</div>${manualReview(t,branch)}${window.taskMonitor.history(t)}<div class="logs"><div class="logs-heading"><h3>运行日志 <span class="count">${t.logs.length}</span></h3><button type="button" class="button small" data-export-logs="${esc(t.id)}">导出日志</button></div><div class="log-list">${[...t.logs].reverse().map(l=>`<div class="log ${esc(l.level)}" data-key="${esc(l.at+':'+l.message.slice(0,40))}"><time>${time(l.at)}</time><span>${esc(l.message)}</span></div>`).join('')}</div></div>`;
  const content=$('#detail-content');if(content.dataset.html===html)return;
  // 记下日志区里看到的第一条，重写后把它放回同一位置；位于最上方时保持在最上方，便于看到新日志。
  const dialog=$('#task-dialog'),oldList=content.querySelector('.log-list'),dialogTop=dialog.scrollTop;
  const confirmation=$('#data-confirmed'),typed=$('#attach-form [name=instanceId]')?.value,manualOpen=$('#manual-review')?.open;
  // 新采样到来时仍保留用户展开的图表，不打断详情和日志的浏览位置。
  const historyOpen=content.querySelector('.task-monitor-history')?.open,chartLeft=content.querySelector('.task-sample-chart')?.scrollLeft;
  let anchor=null;
  if(oldList&&oldList.scrollTop>4){const box=oldList.getBoundingClientRect();const first=[...oldList.querySelectorAll('.log')].find(el=>el.getBoundingClientRect().bottom>box.top+1);
    if(first)anchor={key:first.dataset.key,offset:first.getBoundingClientRect().top-box.top,top:oldList.scrollTop};}
  content.innerHTML=html;content.dataset.html=html;
  const history=content.querySelector('.task-monitor-history');if(history)history.open=!!historyOpen;
  if(manualOpen&&$('#manual-review'))$('#manual-review').open=true;
  const chart=content.querySelector('.task-sample-chart');if(chart&&chartLeft)chart.scrollLeft=chartLeft;
  dialog.scrollTop=dialogTop;
  const list=content.querySelector('.log-list');
  if(list&&anchor){const same=[...list.querySelectorAll('.log')].find(el=>el.dataset.key===anchor.key);
    list.scrollTop=same?list.scrollTop+same.getBoundingClientRect().top-list.getBoundingClientRect().top-anchor.offset:anchor.top;}
  // 刷新日志可以保留勾选；切换克隆目标时必须重新核验。
  const nextConfirmation=$('#data-confirmed');
  if(confirmation?.checked&&nextConfirmation&&nextConfirmation.dataset.instanceId===confirmation.dataset.instanceId)nextConfirmation.checked=true;
  if(typed&&$('#attach-form [name=instanceId]'))$('#attach-form [name=instanceId]').value=typed;
  $('#attach-form')?.addEventListener('submit',async e=>{e.preventDefault();await perform('attach',t.id,{instanceId:e.target.elements.instanceId.value});});
  window.taskMonitor.tick();
}
// 打开另一个任务的详情时从头显示。
function openDetail(id){detailId=id;$('#detail-command-error').hidden=true;$('#detail-content').dataset.html='';$('#detail-content').innerHTML='';renderDetail();$('#task-dialog').showModal();}
// 删除或找回任务时，丢弃操作之前发出的旧快照，避免卡片重新出现。
async function refresh(afterTaskChange=false){
  if(fetching&&!afterTaskChange)return;
  if(afterTaskChange)taskRevision++;
  const requestRevision=taskRevision;
  fetching=true;
  try{const previousOwner=appState.account?.identity?.ownerId,revision=scheduleRevision;
    const state=await api('/api/state');
    if(requestRevision!==taskRevision)return;
    // 保存切换前发出的轮询可能较晚返回，不能用旧模式覆盖已确认的新模式。
    if(savingSchedule||revision!==scheduleRevision)state.scheduler=appState.scheduler;
    // 同步刚完成时，同步前发出的轮询结果可能更旧；保留较新的型号目录。
    const latestCatalog=appState.gpuCatalog;
    if(latestCatalog&&previousOwner===state.account?.identity?.ownerId&&!(state.gpuCatalog?.checkedAt>=latestCatalog.checkedAt))state.gpuCatalog=latestCatalog;
    appState=state;window.taskMonitor.setClock(appState.now);
    if(previousOwner!==appState.account?.identity?.ownerId){
      // 换账号后重新读取通知开关与凭据掩码，不能把旧表单里已开启的渠道保存给新账号。
      initialSettings=false;window.resetAccountState?.();seenNotifications=null;$('#task-form').elements.paidConsent.checked=false;if($('#task-dialog').open)$('#task-dialog').close();detailId=null;
      // 一个账号的任务名称、错误原因和重建授权只在该账号的对话框里显示。
      accountRevision++;gpuSyncError='';pendingConflict=null;$('#removed-submissions').open=false;
      if($('#task-conflict-dialog').open)$('#task-conflict-dialog').close();
    }
    $('#connection').textContent='已连接';$('#last-updated').textContent='最后同步 '+time(appState.now);renderServer();renderModelCatalog();renderBrowser();renderSchedule();renderPollSettings();renderExperimentField();
    renderTasks();renderNotifications();window.renderUpdates?.(appState.updates);if(detailId&&$('#task-dialog').open)renderDetail();
    window.notificationSettings?.sync(!initialSettings);if(window.notificationSettings)initialSettings=true;
    window.dispatchEvent(new Event('appstatechange'));
  }catch(e){if(requestRevision!==taskRevision)return;$('#connection').textContent='已断开';renderSchedule(false);$('#last-updated').textContent='服务未连接，监测可能已经停止';void window.recoverUpdatedBackend?.(e).catch(()=>{});}finally{if(requestRevision===taskRevision)fetching=false;}
}
async function perform(command,id,data={}){
  const key=command+'/'+id, revision=accountRevision;
  if(changingTasks.has(key))return;
  if(command==='delete'){
    const t=appState.tasks.find(task=>task.id===id);
    if(!t)return;
    const warning=t.state!=='completed'&&(t.operation||ACTIVE.includes(t.state))?'\n若提交结果尚未确认，本机会保留防重复计费记录。':'';
    if(!confirm(`删除本地任务「${t.config.name}」？\n将停止监测并移除本地任务和相关消息。不会关闭云端实例、删除磁盘或撤销费用。${warning}`))return;
    data.confirmed=true;
  }
  if(command==='cancel'&&!confirm('停止后不再检查。云端已创建的实例和磁盘会保留，仍可能计费，需到 AutoDL 管理。继续停止本地任务？'))return;
  if(command==='verify-data'){
    const confirmation=$('#data-confirmed');
    if(!confirmation?.checked){toast('请先确认已核验目标数据盘的文件完整',true);return;}
    data.confirmed=true;data.instanceId=confirmation.dataset.instanceId;
  }
  if(command==='recheck'){
    const combo = appState.tasks.find(task => task.id===id)?.config.raceBoot;
    const message = combo ? '仅重新读取实例列表。本次克隆记录将保留，不再开机或重复提交。继续核对？' : '请先在 AutoDL 核对订单。重新读取后若仍无新增实例，本次提交记录将清除。有延迟订单时，恢复或新建任务可能再次计费。确认继续？';
    if(!confirm(message))return;
    data.confirmed=true;
  }
  changingTasks.add(key);
  const errorBox=$('#detail-command-error');
  if(detailId===id)errorBox.hidden=true;
  try{const result=await api(`/api/tasks/${encodeURIComponent(id)}/${command}`,data);
    if(revision!==accountRevision)return;
    if(command==='delete'){
      if(detailId===id){$('#task-dialog').close();detailId=null;}
      toast(result.retained?'已从队列删除，保留待核对记录以防重复计费。':'本地任务已删除，云端资源不受影响。');
    }else if(command==='restore'){
      toast('已找回核对记录，任务仍处于暂停状态。');
    }else if(command==='recheck'){
      const checked=result.result;
      if(checked.cleared) toast('核对完成：没有新增实例，已清除此次提交记录');
      else if(checked.extra?.length) toast('实例列表有提交前没有的实例 '+checked.extra.map(i=>i.id).slice(0,3).join('、')+'，请核对后绑定',true);
      else toast('尚未查到新增实例；本次提交记录已保留，请在 AutoDL 核对结果。',true);
    } else toast(command==='attach'?'目标实例已绑定':'任务已更新');
    await refresh(true);
    if(command==='restore'&&revision===accountRevision&&appState.tasks.some(t=>t.id===id)&&!$('dialog[open]'))openDetail(id);
  }catch(e){
    if(revision!==accountRevision)return;
    if(detailId===id&&$('#task-dialog').open){
      errorBox.textContent=e.message;errorBox.hidden=false;errorBox.scrollIntoView({block:'nearest'});
    }else toast(e.message,true);
  }finally{changingTasks.delete(key);}
}
function closeAccountMenu(restoreFocus=false){
  $('#account-menu').hidden=true;$('#account-entry').setAttribute('aria-expanded','false');
  if(restoreFocus)$('#account-entry').focus({preventScroll:true});
}
function openAccountMenu(last=false){
  $('#account-menu').hidden=false;$('#account-entry').setAttribute('aria-expanded','true');
  const items=$$('[role="menuitem"]:not(:disabled)',$('#account-menu'));
  (last?items.at(-1):items[0]).focus({preventScroll:true});
}
const viewNames={dashboard:'抢卡控制台',overview:'监控室',fleet:'我的实例',billing:'账单',profile:'账号设置',notifications:'消息中心',settings:'通知',updates:'软件更新',ai:'AI 环境与选卡'};
const settingsViews=new Set(['profile','settings','billing','updates']);
let lastWorkspaceView='overview';
function navigateView(view,{focusContent=false,historyMode='push'}={}){
  if(!Object.hasOwn(viewNames,view))return;
  const inSettings=settingsViews.has(view);
  if(!inSettings)lastWorkspaceView=view;
  // 侧栏只呈现当前区域。快捷入口不参与 active 判断，避免看板把设置误认作工作页。
  $('#workspace-navigation').hidden=inSettings;$('#settings-navigation').hidden=!inSettings;
  document.body.classList.toggle('in-settings',inSettings);
  $$('.nav-item[data-view]').forEach(b=>{const selected=b.dataset.view===view;b.classList.toggle('active',selected);if(selected)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');});
  $('#account-entry').classList.toggle('account-section-active',inSettings);
  closeAccountMenu();
  $$('.view').forEach(v=>v.classList.toggle('hidden',v.id!==view));
  $('#view-title').textContent=viewNames[view];$('#nav-context').textContent=inSettings?'设置中心':'工作台';
  // 每页拥有独立地址；同时记录离开设置后应返回的工作页，刷新和历史导航也能保持层级。
  if(historyMode!=='none'){
    const method=historyMode==='replace'||location.hash==='#'+view?'replaceState':'pushState';
    history[method]({workspaceView:lastWorkspaceView},'','#'+view);
  }
  window.dispatchEvent(new CustomEvent('appviewchange',{detail:{view}}));
  window.scrollTo({top:0,behavior:'instant'});
  // 离开弹层或整层侧栏后将焦点交给标题，避免键盘焦点留在隐藏入口。
  if(focusContent){const heading=$('#'+view+' h1');heading.tabIndex=-1;heading.focus({preventScroll:true});}
}
$$('.nav-item[data-view]').forEach(button=>button.addEventListener('click',()=>navigateView(button.dataset.view,{focusContent:true})));
$$('[data-open-view]').forEach(button=>button.addEventListener('click',()=>navigateView(button.dataset.openView,{focusContent:true})));
$('#back-to-workspace').addEventListener('click',()=>navigateView(lastWorkspaceView,{focusContent:true}));
function restoreView(event){
  const saved=history.state?.workspaceView;
  if(Object.hasOwn(viewNames,saved)&&!settingsViews.has(saved))lastWorkspaceView=saved;
  const view=location.hash.slice(1);
  navigateView(Object.hasOwn(viewNames,view)?view:'overview',{historyMode:'replace',focusContent:event.type==='popstate'});
}
window.addEventListener('popstate',restoreView);
// 等各页面模块挂好监听后再恢复深链接，目录跟踪可以收到正确的当前页。
document.addEventListener('DOMContentLoaded',restoreView,{once:true});
$('#account-entry').addEventListener('click',()=>$('#account-menu').hidden?openAccountMenu():closeAccountMenu());
$('#account-entry').addEventListener('keydown',event=>{
  if(['ArrowDown','ArrowUp'].includes(event.key)){event.preventDefault();openAccountMenu(event.key==='ArrowUp');}
});
$('#account-menu').addEventListener('keydown',event=>{
  if(event.key==='Escape'){event.preventDefault();closeAccountMenu(true);return;}
  // Tab 离开菜单并回到自然阅读顺序，方向键用于菜单内部移动。
  if(event.key==='Tab'){closeAccountMenu(true);return;}
  if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
  event.preventDefault();
  const items=$$('[role="menuitem"]:not(:disabled)',$('#account-menu')), index=items.indexOf(document.activeElement);
  const next=event.key==='Home'?0:event.key==='End'?items.length-1:(index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length;
  items[next].focus();
});
document.addEventListener('pointerdown',event=>{
  if(!$('#account-menu').hidden&&!$('.sidebar-bottom').contains(event.target))closeAccountMenu($('#account-menu').contains(document.activeElement));
});
document.addEventListener('focusin',event=>{if(!$('.sidebar-bottom').contains(event.target))closeAccountMenu();});
$('#account-menu-logout').addEventListener('click',()=>{
  // 沿用既有退出确认与暂停任务逻辑，菜单点击本身不直接退出账号。
  closeAccountMenu(true);$('#logout-browser').click();
});
$$('[data-mode]').forEach(button=>button.addEventListener('click',()=>{
  if(currentMode==='create'&&button.dataset.mode!=='create')window.rememberAccountResource?.();
  $('#task-form').elements.raceBoot.checked=false;currentMode=button.dataset.mode;$('#task-form').elements.paidConsent.checked=false;$$('[data-mode]').forEach(b=>{b.classList.toggle('active',b===button);b.setAttribute('aria-selected',b===button);});
  const selected=$$('input[name=region]:checked').map(n=>n.value);regions(selected);updateForm();
  // 每种模式从第一项配置开始，保留已填值，只重置面板滚动位置。
  $('.config-fields').scrollTop=0;
}));
$('#task-form').elements.action.addEventListener('change',updateForm);
$('#action-choices').addEventListener('click',event=>{
  const button=event.target.closest('[data-action-choice]');if(!button)return;
  $('#task-form').elements.action.value=button.dataset.actionChoice;
  $('#task-form').elements.paidConsent.checked=false;updateForm();
});
// 图表筛选只把资源条件填入表单，不建立任务，也不沿用之前勾选的费用授权。
window.applyMarketSelection=({model,region})=>{
  $('.nav-item[data-view="dashboard"]').click();$('[data-mode="create"]').click();
  if(region)regions([region]);renderModelCatalog();if(model)keepGpuModel(model,'目录型号');
  $('#task-form').elements.paidConsent.checked=false;updateForm();
  $('#resource-fields').scrollIntoView({block:'start'});toast('已填入资源条件，请选择提醒或自动执行并核对配置。');
};
$('#task-form').elements.scanScope.addEventListener('change',updateForm);
$('#task-form').elements.fullScanSeconds.addEventListener('input',updateScanSummary);
$('#task-form').elements.gpuModel.addEventListener('change',()=>{keepGpuModel($('#task-form').elements.gpuModel.value);updateGpuSelection();});
$('#regions').addEventListener('change',renderModelCatalog);
$('#sync-gpus').addEventListener('click',()=>void syncGpuCatalog());
$('#task-form').elements.gpuCount.addEventListener('change',updateGpuSelection);
$('#task-form').elements.customGpuModel.addEventListener('input',updateGpuSelection);
function taskPayload(form=$('#task-form')) {
  // 原实例参数只来自同步结果，不把隐藏的新建镜像或报价提交给开机接口。
  if(currentMode==='boot') {
    const source=window.pickedSource?.();
    return {provider:'autodl',mode:'boot',name:form.elements.name.value,sourceId:form.elements.sourceId.value,
      gpuModel:source?.gpuModel||'',gpuCount:source?.gpuCount||1,regions:source?[source.region]:[],
      action:form.elements.action.value,paidConsent:form.elements.paidConsent.checked,
      pollSeconds:form.elements.pollSeconds.value,timeoutMinutes:form.elements.timeoutMinutes.value};
  }
  const data=Object.fromEntries(new FormData(form));
  if (data.experimentSlot !== undefined) data.experimentSlot = Number(data.experimentSlot);
  data.gpuModel=selectedGpuModel();data.gpuCount=form.elements.gpuCount.value;delete data.customGpuModel;
  data.provider='autodl';data.pricePolicy='official';
  if(currentMode==='clone') data.raceBoot=raceEnabled();
  else delete data.raceBoot;
  data.mode=currentMode;data.regions=$$('input[name=region]:checked').map(n=>n.value);delete data.region;
  data.imagePath=form.elements.imagePath.value.split('/').map(s=>s.trim()).filter(Boolean);
  for(const key of ['paidConsent','copyDataDisk','balanceGuard','includeVouchers']) data[key]=form.elements[key].checked;
  return data;
}
function showTaskConflict(error, data) {
  const identity=value=>String(value||'').toUpperCase().replace(/[\s_-]/g,'');
  const previous=appState.tasks.find(t=>t.config.mode===data.mode
    && (data.mode!=='create'?t.config.sourceId===data.sourceId:identity(t.config.gpuModel)===identity(data.gpuModel) && (t.config.experimentSlot ?? 1)===(data.experimentSlot ?? 1))
    && (!['cancelled','expired','completed','found'].includes(t.state)||(t.operation&&t.state!=='completed')));
  const conflict=error.conflict||(previous?{id:previous.id,name:previous.config.name,state:previous.state,
    gpuModel:previous.config.gpuModel,cuda:previous.config.cuda,regions:previous.config.regions,
    lastError:previous.lastError,hasOperation:!!previous.operation,replaceable:false}:null);
  if(!conflict){toast(error.message+'。请查看下方任务列表。',true);return;}
  const original=appState.tasks.find(t=>t.id===conflict.id);
  pendingConflict={data:structuredClone(data),signature:JSON.stringify(data),conflict};
  $('#conflict-old').textContent=[conflict.name,experimentLabel(original?.config || data),STATES[conflict.state]||conflict.state,conflict.gpuModel,conflict.cuda?'CUDA '+conflict.cuda:'CUDA 跟随源实例',(conflict.regions||[]).join(' / ')].filter(Boolean).join(' · ');
  $('#conflict-error').textContent=conflict.lastError?'旧任务原因：'+conflict.lastError:conflict.hasOperation?'旧任务已有提交记录。':'旧任务尚未提交。';
  $('#conflict-current').textContent=taskModeLabel({config:data})+' · '+data.gpuModel+' × '+data.gpuCount+' · '+(data.mode==='boot'?'保留原环境':data.mode==='clone'?'CUDA 跟随源实例':'CUDA '+data.cuda)+' · '+data.regions.join(' / ')+(data.action==='execute'?'；符合条件后按当前授权自动提交并开机。':'；仅监测库存并通知。');
  $('#conflict-help').textContent=!error.conflict?'后台版本不匹配，请正常退出并重新启动助手。当前表单已保留。'
    :conflict.removed?'已删除的任务仍有提交结果待核对。为避免重复计费，暂不能再次提交。可找回记录，任务将保持暂停。'
    :conflict.replaceable?'可以保留当前配置并重建。新配置、源实例及余额校验通过后，旧任务才会停止；原配置和日志继续保留。'
    :conflict.hasOperation&&original?.state==='verifying'?'原任务正在自动核对提交结果，无需再次下单。'
    :conflict.hasOperation&&original&&canResumeCheck(original)?'请在原任务选择「继续自动核对」。助手会查找已提交的实例，避免重复下单。'
    :conflict.hasOperation&&original?.config.raceBoot&&winningBranch(original)==='clone'?'原组合任务已提交克隆并保留记录。可在原任务的「手动核验」中核对实例。'
    :conflict.hasOperation&&(original?winningBranch(original)==='boot':conflict.mode==='boot')?'原实例已有开机请求，请在原任务中恢复检查。':conflict.hasOperation?'原任务提交结果待确认。已创建时请绑定目标实例；未创建时点击“重新核对实例列表”。停止任务不会撤销云端租用。'
    :'旧任务仍在运行或等待处理。请先查看并暂停原任务，再按当前配置重建。';
  $('#conflict-view').textContent=conflict.removed?'找回核对记录':'查看原任务与日志';
  $('#replace-task').hidden=!!conflict.removed||!conflict.replaceable||!error.conflict;
  $('#replace-task').disabled=conflictBusy;
  if(!$('#task-conflict-dialog').open)$('#task-conflict-dialog').showModal();
}
async function taskCreated(replaced=false) {
  toast(replaced?'旧任务已停止，新任务已按当前配置建立':'任务已建立，请保持服务与电脑运行');
  await refresh();
}
function postTask(data) {
  // 后台以页面所见的账号核对归属，防止另一窗口先换号、当前页尚未收到下一次刷新。
  const ownerId=appState.account?.identity?.ownerId;
  return api('/api/tasks',ownerId ? {...data,expectedOwnerId:ownerId} : data);
}
$('#task-form').addEventListener('invalid',event=>{for(let node=event.target.parentElement;node&&node!==event.currentTarget;node=node.parentElement)if(node.tagName==='DETAILS')node.open=true;},true);
$('#task-form').addEventListener('submit',async e=>{
  e.preventDefault();const form=e.target,button=$('#submit-task'),data=taskPayload(form);
  if(data.raceBoot && (!window.pickedSource?.()?.bootable || !window.pickedSource?.()?.cloneable || data.balanceGuard)){
    toast('请选择支持开机和克隆的已关机原实例，并先关闭余额保护。',true);return;
  }
  if(currentMode==='boot'&&!window.pickedSource?.()?.bootable){toast('请同步并选择可开机的原实例；无卡运行中的实例需先手动关机',true);return;}
  if(!data.gpuModel){toast('请选择 GPU 精确型号，或填写其他型号',true);return;}
  if(!data.regions.length){toast('请至少选择一个地区',true);return;}
  if(!accountReady()){
    toast('请先连接 AutoDL 账号。',true);focusLogin();return;
  }
  if(currentMode==='create'&&!window.imageSelectionReady?.()){toast('请同步官方镜像，并完成框架、版本、Python 和 CUDA 的四级选择',true);return;}
  if(data.action==='execute'&&!checkPaidConsent(data)){form.elements.paidConsent.reportValidity();return;}
  const revision=accountRevision;
  button.disabled=true;
  try{
    await postTask(data);
    if(revision===accountRevision)await taskCreated();
  }catch(error){
    if(revision!==accountRevision)return;
    if(error.code==='DUPLICATE')showTaskConflict(error,data);else toast(error.message,true);
  }finally{button.disabled=false;}
});
document.addEventListener('click',e=>{const detail=e.target.closest('[data-detail]');if(detail){openDetail(detail.dataset.detail);return;}const download=e.target.closest('[data-export-logs]');if(download){void window.taskMonitor.exportLogs(download.dataset.exportLogs);return;}const command=e.target.closest('[data-command]');if(command)void perform(command.dataset.command,command.dataset.id);});
// 直接聚焦当前页标题，以便键盘和读屏用户越过导航，同时保留当前页的路由地址。
$('#skip-nav').addEventListener('click', () => {
  const heading = document.querySelector('main .view:not(.hidden) h1');
  heading.tabIndex = -1;
  heading.focus();
});
$('#close-dialog').addEventListener('click',()=>{$('#task-dialog').close();detailId=null;});
$('#conflict-close').addEventListener('click',()=>{if(!conflictBusy)$('#task-conflict-dialog').close();});
$('#task-conflict-dialog').addEventListener('cancel',event=>{if(conflictBusy)event.preventDefault();});
$('#task-conflict-dialog').addEventListener('close',()=>{if(!$('#task-conflict-dialog').open)pendingConflict=null;});
$('#conflict-view').addEventListener('click',async()=>{
  if(conflictBusy||!pendingConflict)return;
  const {id,removed}=pendingConflict.conflict;$('#task-conflict-dialog').close();
  if(removed){await perform('restore',id);return;}
  await refresh();
  if(!appState.tasks.some(t=>t.id===id)){toast('原任务状态已变化，请刷新后查看',true);return;}
  openDetail(id);
});
$('#replace-task').addEventListener('click',async()=>{
  if(conflictBusy||!pendingConflict?.conflict.replaceable)return;
  const pending=pendingConflict;
  if(JSON.stringify(taskPayload())!==pending.signature){$('#task-conflict-dialog').close();toast('配置已变化，请按当前配置重新提交',true);return;}
  conflictBusy=true;$('#replace-task').disabled=true;$('#conflict-close').disabled=true;$('#conflict-view').disabled=true;
  try{
    await postTask({...pending.data,replaceTaskId:pending.conflict.id});
    if(pending!==pendingConflict)return;
    $('#task-conflict-dialog').close();await taskCreated(true);
  }catch(error){
    if(pending!==pendingConflict)return;
    if(error.code==='DUPLICATE')showTaskConflict(error,pending.data);
    else {$('#conflict-help').textContent='未能确认重建成功：'+error.message+'。请查看最新任务状态后再操作。';toast(error.message,true);}
    await refresh();
  }finally{conflictBusy=false;$('#replace-task').disabled=false;$('#conflict-close').disabled=false;$('#conflict-view').disabled=false;}
});
$('#open-browser').addEventListener('click',()=>void browserCommand('open'));
$('#check-browser').addEventListener('click',()=>void browserCommand('check'));
$('#logout-browser').addEventListener('click',()=>{$('#logout-clear-credentials').checked=false;$('#logout-dialog').showModal();});
$('#logout-cancel').addEventListener('click',()=>$('#logout-dialog').close());
$('#confirm-logout').addEventListener('click',async()=>{const button=$('#confirm-logout');button.disabled=true;try{await browserCommand('logout',{clearCredentials:$('#logout-clear-credentials').checked});}finally{button.disabled=false;}});
$('#read-notifications').addEventListener('click',async()=>{try{await api('/api/notifications/read',{});await refresh();}catch(error){toast(error.message,true);}});
$('#desktop-notify').addEventListener('click',async()=>{if(!('Notification'in window)){toast('当前浏览器不支持桌面通知，请配置微信或 Webhook',true);return;}const result=await Notification.requestPermission();toast(result==='granted'?'桌面提醒已开启，请保持本页面打开':'未启用桌面通知，站内消息仍会保留');});
function tickClock(){$('#clock').textContent=new Date().toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});}
regions();updateForm();renderBrowser();tickClock();void refresh();setInterval(()=>void refresh(),2000);setInterval(tickClock,30000);
// 倒计时只更新文字节点，队列和日志仍沿用原有的状态刷新与滚动保持。
setInterval(()=>window.taskMonitor.tick(),1000);

// 只管理信息提示的呈现：支持悬停、键盘和触屏，不介入表单或任务流程。
(() => {
  const tooltip = document.getElementById('ui-help-tooltip');
  let active = null, previousDescription = null, pinned = false, closeTimer;
  const triggerFor = target => target instanceof Element ? target.closest('.info-button[data-help]') : null;
  const cancelClose = () => clearTimeout(closeTimer);
  function close() {
    cancelClose();
    if (active) {
      if (previousDescription === null) active.removeAttribute('aria-describedby');
      else active.setAttribute('aria-describedby', previousDescription);
    }
    active = null; pinned = false; tooltip.hidden = true;
  }
  function open(trigger) {
    cancelClose();
    if (active !== trigger) {
      close(); active = trigger;
      previousDescription = trigger.getAttribute('aria-describedby');
      trigger.setAttribute('aria-describedby', [previousDescription, tooltip.id].filter(Boolean).join(' '));
    }
    // 模态窗口在浏览器顶层，提示需随之放入窗口内才能被看见。
    (trigger.closest('dialog') || document.body).append(tooltip);
    tooltip.textContent = trigger.dataset.help;
    tooltip.hidden = false;
    const rect = trigger.getBoundingClientRect();
    const box = tooltip.getBoundingClientRect();
    tooltip.style.left = Math.max(12, Math.min(rect.left + (rect.width - box.width) / 2, innerWidth - box.width - 12)) + 'px';
    tooltip.style.top = Math.max(12, rect.bottom + box.height + 20 <= innerHeight ? rect.bottom + 8 : rect.top - box.height - 8) + 'px';
  }
  function scheduleClose() {
    // 指针可连续离开图标及其子元素，只保留最近一次计时，换焦点时才能完整取消。
    cancelClose();
    if (active && !pinned && document.activeElement !== active) closeTimer = setTimeout(close, 140);
  }
  document.addEventListener('pointerover', event => {
    if (event.pointerType === 'touch') return;
    const trigger = triggerFor(event.target);
    if (trigger && !trigger.disabled) open(trigger);
    else if (tooltip.contains(event.target)) cancelClose();
  });
  document.addEventListener('pointerout', event => {
    if (active && (triggerFor(event.target) === active || tooltip.contains(event.target))) scheduleClose();
  });
  document.addEventListener('focusin', event => {
    const trigger = triggerFor(event.target);
    if (trigger) open(trigger);
    else if (active) close();
  });
  document.addEventListener('focusout', event => {
    if (triggerFor(event.target) === active && !triggerFor(event.relatedTarget)) close();
  });
  document.addEventListener('click', event => {
    const trigger = triggerFor(event.target);
    if (trigger && !trigger.disabled) {
      if (active === trigger && pinned) close();
      else { open(trigger); pinned = true; }
    } else if (!tooltip.contains(event.target)) close();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && active) {
      close(); event.preventDefault(); event.stopPropagation();
    }
  }, true);
  document.addEventListener('scroll', event => {
    // 打开对话框后，背景表单仍可能送达上一次滚动事件；它不会移动对话框里的提示。
    const dialog = active?.closest('dialog[open]');
    if (!dialog || dialog.contains(event.target)) close();
  }, true);
  window.addEventListener('resize', close);
})();

