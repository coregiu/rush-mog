// "Sim -> real" panel: domain randomization (/api/randomize) and fault injection (/api/fault)
(() => {
  const $ = (id) => document.getElementById(id);
  const st = $('s2rStat');
  const post = (p, b) => fetch(p, { method: 'POST', body: JSON.stringify(b) }).then(r => r.json());
  const FAULTS = {
    wifiDown: [{ wifi: { down: true } }, { wifi: { down: false } }, 'Wi‑Fi 断开：命令发不出去，固件保活会让车继续跑'],
    wifiBad: [{ wifi: { latencyMs: 80, jitterMs: 60, lossProb: 0.08 } }, { wifi: { latencyMs: 0, jitterMs: 0, lossProb: 0 } }, '弱网：80±60 ms，8% 重传'],
    battery: [{ battery: { voltage: 9.6, rInt: 0.3 } }, { battery: null }, '电池 9.6 V，内阻 0.3 Ω（加速时掉压）'],
    camLate: [{ cameraDelayMs: 250, cameraDropProb: 0.3 }, { cameraDelayMs: 0, cameraDropProb: 0 }, '相机晚 250 ms，丢 30% 帧'],
    camFrozen: [{ cameraFrozen: true }, { cameraFrozen: false }, '相机卡死'],
    odom: [{ odomDropout: true }, { odomDropout: false }, '里程计数据流中断：闭环技能会反射停车'],
    tof: [{ tof: 'dead' }, { tof: 'ok' }, '前向 ToF 失效：只剩“被挡住”反射'],
    gyro: [{ gyroBiasDegS: 3 }, { gyroBiasDegS: 0 }, '陀螺零偏 3°/s：航向越来越歪'],
  };
  for (const cb of document.querySelectorAll('#faults input')) {
    const f = FAULTS[cb.dataset.f];
    cb.title = f[2];
    cb.onchange = async () => { await post('/api/fault', cb.checked ? f[0] : f[1]); st.textContent = (cb.checked ? '注入：' : '已恢复：') + f[2]; };
  }
  const rand = async (what) => {
    const seed = +$('drSeed').value || 0;
    const r = await post('/api/randomize', { seed, ...what });
    if (r.physics) st.textContent = `车 #${seed}：${r.physics.supplyVoltage.toFixed(1)} V，地面 μ ${r.physics.mu.toFixed(2)}，电机差异 ±${(r.physics.motorSpread * 100).toFixed(1)}%，质量 ×${r.physics.massScale.toFixed(2)}，Wi‑Fi ${r.network.latencyMs}+${r.network.jitterMs} ms`;
    else st.textContent = `房间 #${seed}：布局、光照、曝光、噪声 ${r.appearance.noise}、颜色已随机`;
    $('drSeed').value = seed + 1;
  };
  $('drCar').onclick = () => rand({ physics: true, network: true });
  $('drRoom').onclick = () => rand({ layout: true, appearance: true });
  $('drReset').onclick = async () => {
    await post('/api/randomize', { reset: true });
    await post('/api/fault', { clear: true });
    for (const cb of document.querySelectorAll('#faults input')) cb.checked = false;
    st.textContent = '已恢复标准车、场景，清除全部故障';
  };
})();
