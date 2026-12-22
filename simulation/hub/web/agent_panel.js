// Agent panel: natural-language tasks -> /api/agent (LLM orchestrating the car's local skills)
(() => {
  const $ = (id) => document.getElementById(id);
  const A = '/api/agent';
  const list = $('agList'), prof = $('agProfile'), input = $('agInput'), st = $('agStat');
  const esc = (s) => String(s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const add = (html, cls = '') => { const d = document.createElement('div'); d.className = 'ag ' + cls; d.innerHTML = html; list.appendChild(d); list.scrollTop = list.scrollHeight; while (list.children.length > 200) list.firstChild.remove(); };
  const tt = (t) => `<span class="agt">${(t / 1000).toFixed(2)}s</span>`;

  async function loadProfiles() {
    try {
      const s = await (await fetch(A + '/status')).json();
      prof.innerHTML = s.profiles.map(p => `<option value="${p.name}" ${p.name === s.profile ? 'selected' : ''}>${esc(p.title)}${p.model ? ' · ' + esc(p.model) : ''}${p.ready ? '' : '（缺 API key）'}</option>`).join('');
      st.textContent = s.carMode === 'legacy' ? '老车模式：只有摄像头和标定的速度模型' : `里程计：${s.odometry}`;
      const cm = $('agCar');
      for (const o of cm.options) o.disabled = !s.carModes.includes(o.value);
      cm.value = s.carMode;
      const pc = $('agPercep');
      for (const o of pc.options) o.disabled = !s.perception.backends.includes(o.value.split(':')[0]);
      if (s.perception.backend) pc.value = s.perception.backend;
    } catch { st.textContent = 'agent 未运行'; setTimeout(loadProfiles, 3000); }
  }
  prof.onchange = () => fetch(A + '/profile', { method: 'POST', body: JSON.stringify({ name: prof.value }) });
  $('agCar').onchange = async (e) => {
    e.target.disabled = true;
    try {
      const r = await (await fetch(A + '/car_mode', { method: 'POST', body: JSON.stringify({ mode: e.target.value }) })).json();
      add(r.error ? esc('切换失败：' + r.error) : r.carMode === 'legacy' ? '已切到老车模式：不再使用精确位姿、车速、受阻、前方距离，只靠摄像头和标定的速度模型；坐标从当前位置重新算起' : '已切到完整传感器模式', r.error ? 'bad' : 'dim');
    } finally { e.target.disabled = false; loadProfiles(); }
  };
  $('agPercep').onchange = async (e) => {
    const [backend, model] = e.target.value.split(':');
    const r = await (await fetch(A + '/perception', { method: 'POST', body: JSON.stringify({ backend, model: model || '' }) })).json();
    add(r.error ? esc('感知切换失败：' + r.error) : `感知已切换：${esc(r.model)}`, r.error ? 'bad' : 'dim');
  };

  async function run(text) {
    text = (text || input.value).trim();
    if (!text) return;
    input.value = text;
    const r = await fetch(A + '/run', { method: 'POST', body: JSON.stringify({ instruction: text, profile: prof.value }) });
    if (!r.ok) add(esc((await r.json()).error || r.status), 'bad');
  }
  $('agRun').onclick = () => run();
  $('agStop').onclick = () => fetch(A + '/stop', { method: 'POST' });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); run(); } e.stopPropagation(); });
  for (const b of document.querySelectorAll('#agEx button')) b.onclick = () => run(b.textContent);

  function onEvent(e) {
    if (e.type === 'start') { list.innerHTML = ''; add(`▶ <b>${esc(e.instruction)}</b> <span class="agt">${esc(e.profile)}</span>`); }
    else if (e.type === 'plan') add(`${tt(e.t)} ${e.source === 'rules' ? '规则直达（不经大模型）' : '外部规划'}：${e.steps.map(s => s.name).join(' → ')}`, 'dim');
    else if (e.type === 'llm_request') add(`${tt(e.t)} 第 ${e.round} 轮：请求大模型…`, 'dim');
    else if (e.type === 'llm_first_token') add(`${tt(e.t)} 首字 ${e.ms} ms`, 'dim');
    else if (e.type === 'llm_end') add(`${tt(e.t)} 模型输出完毕 ${e.ms} ms`, 'dim');
    else if (e.type === 'step_start') add(`${tt(e.t)} ${e.idx}. <b>${esc(e.name)}</b> <span class="dim">${esc(JSON.stringify(e.args))}</span>`);
    else if (e.type === 'step_end') add(`${tt(e.t)} ${e.ok ? '✓' : '✗'} ${esc(e.text)} <span class="agt">${e.ms} ms</span>`, e.ok ? 'ok' : 'bad');
    else if (e.type === 'say') add(`💬 ${esc(e.text)}`);
    else if (e.type === 'warn') add(esc(e.text), 'bad');
    else if (e.type === 'done') {
      const s = e.stats;
      add(`${e.ok ? '■ 完成' : '■ 未完成'}：${esc(e.summary)}`, e.ok ? 'ok' : 'bad');
      add(`首个动作 ${s.firstActionMs ?? '-'} ms · 总 ${s.totalMs} ms · 大模型 ${s.llmCalls} 次${s.ttftMs.length ? `（首字 ${s.ttftMs.join('/')} ms，全程 ${s.llmMs.join('/')} ms）` : ''}`, 'dim');
    }
  }
  function connect() {
    const es = new EventSource(A + '/events');
    es.onmessage = (m) => { try { onEvent(JSON.parse(m.data)); } catch { /* ignore */ } };
    es.onerror = () => { es.close(); setTimeout(connect, 2000); };
  }
  loadProfiles();
  connect();
})();
