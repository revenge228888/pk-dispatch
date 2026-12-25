// ════════════════════════════════════════════════════════════
//  💬 [FOLLOWBOX 24 ธ.ค. 2026] กล่องตามงาน ระยะ 1 — หน้าเว็บ (โหลดแยกจาก app.html หลังแอปพร้อม · พังได้ไม่กระทบแอป)
//  spec: docs/superpowers/specs/2026-12-24-follow-box-design.md · ใช้ global ของ app.html: CURRENT_USER, API, call, escHtml, toast
//  อ่าน: worker /follow-list, /follow-msgs → สำรอง GAS pk_followList/pk_followMsgs · เขียน: GAS pk_followSend/Snooze/Act (requestId กันซ้ำ)
//  ⛔ ปุ่มคอนเฟิร์ม/ปล่อย/ล็อก ต้องรอ server ยืนยันก่อนขึ้นว่าสำเร็จ · ข้อความแชตโชว์ทันที (กำลังส่ง)
// ════════════════════════════════════════════════════════════
(function () {
  'use strict';
  // ── ฟังก์ชันล้วน (เทส tests/follow_ui_test.mjs) ──
  const TH = 7 * 3600000;
  function fbYmd_(ms) { return new Date(Number(ms) + TH).toISOString().slice(0, 10); }
  function fbHour_(ms) { return new Date(Number(ms) + TH).getUTCHours(); }
  // เรียง: ต้องจัดการ (เส้นตายเก่าก่อน) → พักไว้/เลื่อนอยู่ → ห้องคุย (ข้อความล่าสุดก่อน) → ปิดแล้ว (ล่าสุดก่อน)
  function fbGroup_(it) { if (it.status !== 'open') return 3; if (it.kind === 'chat') return 2; return it.needsMe ? 0 : 1; }
  function fbSort_(items) {
    return (items || []).slice().sort((a, b) => {
      const g = fbGroup_(a) - fbGroup_(b); if (g) return g;
      if (fbGroup_(a) === 2) return Number((b.data || {}).lastMsgAt || 0) - Number((a.data || {}).lastMsgAt || 0);
      if (fbGroup_(a) === 3) return Number(b.resolvedAt || 0) - Number(a.resolvedAt || 0);
      return Number(a.dueAt || 0) - Number(b.dueAt || 0);
    });
  }
  // ไอคอนต้องอยู่ในจอเสมอ (ขอบ 8px)
  function fbClampPos_(x, y, w, h, vw, vh) {
    return { x: Math.max(8, Math.min(Number(x) || 0, vw - w - 8)), y: Math.max(8, Math.min(Number(y) || 0, vh - h - 8)) };
  }
  // เด้งเปิดเอง: มีเรื่องต้องจัดการ + ไม่ได้ซ่อนกล่อง + วันนี้ยังไม่เคยเด้ง
  function fbShouldAutoOpen_(counts, hidden, lastYmd, todayYmd) {
    return !!counts && Number(counts.need) > 0 && !hidden && lastYmd !== todayYmd;
  }
  // ตัวตรวจขัดข้อง: ช่วง 07:00–22:59 ไม่ได้ตรวจเกิน 90 นาที หรือรอบล่าสุดพัง
  function fbTickStale_(tick, now) {
    if (!tick) return true;
    if (tick.ok === false) return true;
    const h = fbHour_(now);
    if (h < 7 || h > 22) return false;
    return !(Number(tick.at) > 0) || Number(now) - Number(tick.at) > 90 * 60000;
  }
  // [FBDIAG] ข้อความในป้ายขัดข้อง: เวลาตรวจล่าสุด (วันอื่น = ใส่วันที่) + สาเหตุ (ถ้ารอบล่าสุดพัง)
  function fbTickText_(tick, now) {
    const t = tick || {}, at = Number(t.at) || 0, p = n => String(n).padStart(2, '0');
    if (!(at > 0)) return /ยังไม่เคยตรวจ/.test(t.err || '') ? String(t.err) : 'ยังไม่เคยตรวจ';
    const d = new Date(at + TH);
    let s = 'ตรวจล่าสุด ' + (fbYmd_(at) === fbYmd_(now) ? '' : d.getUTCDate() + '/' + (d.getUTCMonth() + 1) + ' ') + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
    if (t.ok === false) s += ' · สาเหตุ: ' + (t.err || 'ไม่ทราบ');
    return s;
  }
  // ข้อความยังไม่อ่าน (เก็บที่อ่านล่าสุดในเครื่อง)
  function fbUnread_(it, readMap, me) {
    const d = it.data || {};
    return Number(d.lastMsgAt || 0) > Number((readMap || {})[it.id] || 0) && d.lastMsgBy !== me;
  }
  // [FBLIVE 25 ธ.ค. 2026] ข้อความใหม่จากคนอื่น ระหว่างรายการเก่า → ใหม่ (ฟังก์ชันล้วน) · เรียงเก่า→ใหม่
  function fbNews_(oldItems, newItems, me) {
    const was = {}; (oldItems || []).forEach(it => { was[it.id] = Number((it.data || {}).lastMsgAt) || 0; });
    return (newItems || []).filter(it => { const d = it.data || {}, at = Number(d.lastMsgAt) || 0; return at > 0 && d.lastMsgBy !== me && at > (was[it.id] || 0); })
      .sort((a, b) => Number(a.data.lastMsgAt) - Number(b.data.lastMsgAt));
  }
  // ถามสัญญาณทุกกี่มิลลิวินาที: เปิดกล่อง/เพิ่งคุย = 4 วิ · เปิดแอปอยู่ = 10 วิ · อยู่แท็บอื่น = 30 วิ
  function fbPingMs_(hidden, open, talkedAgoMs) { return hidden ? 30000 : (open || talkedAgoMs < 180000 ? 4000 : 10000); }
  // แผนกฝ่ายผลิต = pkProdDeptOf_ / prdDeptOfTeam_
  function fbDept_(team) { const t = String(team || ''); return /กระจก|glass/i.test(t) ? 'glass' : (/ผ้า|มุ้ง|mesh/i.test(t) ? 'mesh' : (/ราง|rail/i.test(t) ? 'rail' : '')); }
  function fbCanAct_(it, user) {
    if (!it || it.status !== 'open' || !user) return false;
    if (it.kind === 'woMissing' || it.kind === 'slipNoImg') return user.role === 'manager' || user.role === 'office';   // [FBWO] ผูก WO · [FBSLIP] แนบสลิป = ออฟฟิศ/ผู้จัดการ (= server)
    if (it.kind === 'prod') return user.role === 'prod' && !!fbDept_(user.team) && String((it.data || {}).dept || '').split(',').indexOf(fbDept_(user.team)) >= 0;   // [FBPROD] "ทำแล้ว" = ฝ่ายผลิตแผนกนั้นเท่านั้น (= server)
    if (it.kind !== 'cfLock') return false;
    return user.role === 'manager' || user.role === 'office' || (!!it.owner && it.owner === user.username);
  }
  // [FBSLIP] ข้อความยอดสลิป (ฟังก์ชันล้วน)
  function fbSlipAmt_(v) { return v === '' || v == null || isNaN(Number(v)) ? '-' : Number(v).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function fbSlipWhen_(s) { const p = String((s && s.date) || '').split('-'); return (p.length === 3 ? Number(p[2]) + '/' + Number(p[1]) + '/' + String(Number(p[0]) + 543).slice(2) : 'ไม่ระบุวันที่') + (s && s.time ? ' ' + s.time : ''); }
  // [FBWO] รายการใบผลิตให้เลือก: ค้นหา (ชื่อ/เลข WO) หรือใบที่ระบบแนะนำ + ใบที่ติ๊กไว้อยู่บนสุดเสมอ · E = ตัวช่วยของหน้าเว็บ (fslNameKey_/fslState_)
  function fbWoPick_(w, E) {
    const q = E.fslNameKey_(w.q), qq = String(w.q || '').trim().toUpperCase();
    const view = j => ({ woId: j.woId, name: j.customerName, installDate: j.installDate || '', state: E.fslState_(j), why: '' });
    let list = (w.cands || []).map(c => ({ woId: c.woId, name: c.customerName, installDate: c.installDate, state: c.state, why: c.why }));
    if (qq) list = (w.jobs || []).filter(j => (q.length >= 2 && E.fslNameKey_(j.customerName).indexOf(q) >= 0) || String(j.woId).toUpperCase().indexOf(qq) >= 0)
      .sort((a, b) => String(b.woId).localeCompare(String(a.woId))).slice(0, 20).map(view);
    (w.sel || []).slice().reverse().forEach(id => { if (!list.some(x => x.woId === id)) { const j = (w.jobs || []).filter(x => x.woId === id)[0]; if (j) list.unshift(view(j)); } });
    return list.map(x => Object.assign(x, { on: (w.sel || []).indexOf(x.woId) >= 0, other: !!(w.lt && w.lt[x.woId] && w.lt[x.woId] !== w.jobId) }));
  }
  // [FBFIX ข้อ 12] จุด "อ่านแล้ว" = เวลาข้อความล่าสุดที่ได้รับจริง (ไม่ใช่เวลาเครื่อง — ข้อความที่เข้ามาระหว่างโหลดจะไม่ถูกนับว่าอ่าน) · ไม่ถอยหลัง
  function fbReadMark_(msgs, prev) {
    return (msgs || []).reduce((mx, m) => Math.max(mx, Number(m && m.at) || 0), Number(prev) || 0);
  }
  // [FBFOLDER 24 ธ.ค. 2026 เจ้าของขอ] แยกหมวดแบบโฟลเดอร์ ตามชนิดเรื่อง (kind) · หมวดที่ยังไม่รู้จัก (ระยะ 2) ต่อท้ายเป็น 📁 ชื่อชนิด
  const FB_FOLDERS = [
    { key: 'cfLock', icon: '🔒', label: 'ล็อกคิว (รอ CF)' },
    { key: 'woMissing', icon: '📋', label: 'คิวยังไม่ผูกใบผลิต (WO)' },
    { key: 'slipNoImg', icon: '🧾', label: 'สลิปยังไม่แนบรูป' },
    { key: 'prod', icon: '🏭', label: 'งานผลิตเสี่ยงไม่ทัน' },
    { key: 'chat', icon: '💬', label: 'ห้องคุย' }];
  function fbFolders_(items, readMap, me) {
    const out = [], by = {};
    (items || []).forEach(it => {
      const k = String(it.kind || 'other');
      let f = by[k];
      if (!f) { const d = FB_FOLDERS.filter(x => x.key === k)[0] || { key: k, icon: '📁', label: k }; f = by[k] = { key: k, icon: d.icon, label: d.label, n: 0, open: 0, need: 0, unread: 0 }; out.push(f); }
      f.n++;
      if (it.status === 'open') { f.open++; if (it.kind !== 'chat' && it.needsMe) f.need++; if (fbUnread_(it, readMap, me)) f.unread++; }
    });
    const rank = k => { const i = FB_FOLDERS.map(x => x.key).indexOf(k); return i < 0 ? 99 : i; };
    return out.sort((a, b) => rank(a.key) - rank(b.key));
  }
  if (typeof window !== 'undefined') window.__FB = { fbSort_, fbClampPos_, fbShouldAutoOpen_, fbTickStale_, fbUnread_, fbCanAct_, fbYmd_, fbReadMark_, fbTickText_, fbFolders_, fbWoPick_, fbSlipAmt_, fbSlipWhen_, fbDept_, fbNews_, fbPingMs_ };
  if (typeof document === 'undefined') return;

  // ── สถานะ ──
  // gen = รุ่นของ session (ออกจากระบบ/เปลี่ยนคน → +1 · คำตอบที่มาถึงทีหลังจาก session เก่าทิ้งหมด) · draft = ข้อความที่พิมพ์ค้าง แยกตามห้อง · shown = ห้องที่วาดอยู่
  const FB = { user: '', gen: 0, items: [], counts: { need: 0 }, tick: null, cur: '', folder: '', shown: null, msgs: {}, pend: {}, draft: {}, timer: 0, busy: false, open: false, loaded: false, wo: null, slip: null, acting: null, hold: '', sig: -1, pingT: 0, pinging: false, talkAt: 0, told: {}, title0: '' };   // sig = เลขสัญญาณล่าสุดที่ดึงแล้ว (-1 = ยังไม่รู้) · acting = {id,act} กำลังบันทึก (วาดใหม่กี่รอบปุ่มก็ยังล็อก) · hold = เรื่องที่กำลังเลือกวันนัดโอน · wo = ตัวเลือกใบผลิตของเรื่อง woMissing ที่เปิดอยู่
  const live = (g, u) => FB.gen === g && !!CURRENT_USER && CURRENT_USER.username === u;
  const K = s => 'pk_fb_' + s + '_' + (CURRENT_USER && CURRENT_USER.username || '');
  const ls = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { return null; } };
  const readMap = () => { try { return JSON.parse(ls(K('read')) || '{}'); } catch (e) { return {}; } };
  const esc = s => (typeof escHtml === 'function' ? escHtml(s) : String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])));
  const say = m => { try { toast(m); } catch (e) {} };
  const rid = () => 'fb_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const fmtT = ms => { const d = new Date(Number(ms) + TH); return d.getUTCDate() + '/' + (d.getUTCMonth() + 1) + ' ' + String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'); };
  const $ = id => document.getElementById(id);

  async function fbRead_(path, action, extra) {
    const body = Object.assign({ username: CURRENT_USER.username, token: CURRENT_USER.token }, extra || {});
    try {
      const r = await fetch(API.replace(/\/api$/, path), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const d = await r.json();
      if (d && (d.ok || /ไม่พบเรื่อง/.test(d.error || ''))) return d;
      console.warn('[fb] ' + path + ' ไม่ ok → GAS', d && d.error);
    } catch (e) { console.warn('[fb] ' + path + ' error → GAS', e && e.message); }
    return call(Object.assign({ action: action }, extra || {}));
  }

  function fbCss_() {
    if ($('fbCss')) return;
    const s = document.createElement('style'); s.id = 'fbCss';
    s.textContent = '#fbIcon{position:fixed;z-index:8990;width:54px;height:54px;border-radius:50%;background:#1f6feb;color:#fff;font-size:26px;display:flex;align-items:center;justify-content:center;box-shadow:0 6px 18px rgba(0,0,0,.3);cursor:pointer;touch-action:none;user-select:none;border:0}'
      + '#fbIcon:focus-visible{outline:3px solid #ffb703;outline-offset:2px}'
      + '#fbIcon .fbB{position:absolute;top:-4px;right:-4px;min-width:22px;height:22px;border-radius:11px;background:#e5484d;color:#fff;font-size:12px;font-weight:700;display:flex;align-items:center;justify-content:center;padding:0 5px}'
      + '#fbPanel{position:fixed;z-index:8995;right:16px;bottom:84px;width:min(400px,calc(100vw - 24px));height:min(600px,calc(100vh - 110px));background:#fffdf9;color:#1b1f24;border:1px solid #d8d3c8;border-radius:14px;box-shadow:0 14px 40px rgba(0,0,0,.28);display:none;flex-direction:column;overflow:hidden;font-size:14px}'
      + '#fbPanel.on{display:flex}#fbPanel .fbH{display:flex;align-items:center;gap:6px;padding:10px 12px;border-bottom:1px solid #d8d3c8;font-weight:700}#fbPanel .fbH .sp{flex:1}'
      + '#fbPanel button{font:inherit;border:1px solid #d8d3c8;background:#f3f1ec;color:inherit;border-radius:8px;padding:6px 10px;min-height:36px;cursor:pointer}'
      + '#fbPanel button.p{background:#1f6feb;border-color:#1f6feb;color:#fff;font-weight:600}#fbPanel button.d{color:#cf222e;border-color:#cf222e}#fbPanel button:disabled{opacity:.55;cursor:default}'
      + '#fbPanel .fbBody{flex:1;overflow:auto;padding:8px 10px}#fbPanel .fbG{font-size:12px;color:#5b6470;margin:10px 2px 4px;font-weight:700}'
      + '#fbPanel .fbIt{display:block;width:100%;text-align:left;border:1px solid #d8d3c8;border-radius:10px;padding:8px 10px;margin:4px 0;background:#ffffff}#fbPanel .fbIt.need{border-left:4px solid #e5484d}#fbPanel .fbIt small{display:block;color:#5b6470;margin-top:2px}'
      + '#fbPanel .fbDot{display:inline-block;width:8px;height:8px;border-radius:4px;background:#1f6feb;margin-left:6px}'
      + '#fbPanel .fbM{margin:6px 0;max-width:88%;padding:7px 10px;border-radius:12px;background:#f1efe9;white-space:pre-wrap;overflow-wrap:anywhere}#fbPanel .fbM.me{margin-left:auto;background:#dbeafe}#fbPanel .fbM.sys{max-width:100%;background:transparent;color:#5b6470;font-size:12.5px;text-align:center}#fbPanel .fbM.act{max-width:100%;background:#dcfce7;font-weight:600}#fbPanel .fbM small{display:block;font-size:11px;color:#5b6470;margin-top:2px}#fbPanel .fbM.pend{opacity:.6}#fbPanel .fbM.fail{border:1px solid #cf222e}'
      + '#fbPanel .fbA{display:flex;flex-wrap:wrap;gap:6px;padding:8px 10px;border-top:1px solid #d8d3c8}#fbPanel .fbIn{display:flex;gap:6px;padding:8px 10px;border-top:1px solid #d8d3c8}#fbPanel .fbIn textarea{flex:1;min-height:38px;max-height:110px;resize:vertical;font:inherit;padding:7px;border:1px solid #d8d3c8;border-radius:8px;background:#ffffff;color:inherit}'
      + '#fbPanel .fbFd{display:flex;align-items:center;gap:10px}#fbPanel .fbFi{font-size:22px}#fbPanel .fbFt{flex:1;min-width:0}#fbPanel .fbFn{background:#e5484d;color:#fff;border-radius:10px;padding:2px 8px;font-size:12px;font-weight:700;white-space:nowrap}#fbPanel .fbFc{color:#5b6470;font-size:13px}'
      + '#fbPanel .fbWarn{background:#fff4e5;color:#9a4b00;padding:6px 10px;font-size:12.5px}'
      + '#fbToasts{position:fixed;z-index:9020;top:14px;right:14px;width:min(340px,calc(100vw - 28px));display:flex;flex-direction:column;gap:8px}'
      + '#fbToasts .fbT{display:flex;gap:8px;align-items:flex-start;text-align:left;font:inherit;font-size:14px;width:100%;background:#fffdf9;color:#1b1f24;border:1px solid #d8d3c8;border-left:5px solid #1f6feb;border-radius:12px;padding:10px 12px;box-shadow:0 10px 30px rgba(0,0,0,.28);cursor:pointer}#fbToasts .fbT b{display:block}#fbToasts .fbT span{flex:1;min-width:0;overflow-wrap:anywhere}#fbToasts .fbT small{color:#5b6470}#fbToasts .fbT i{font-style:normal;padding:2px 6px;color:#5b6470}'
      + '#fbHdrBtn{display:none}'
      + '.fbOv{position:fixed;inset:0;z-index:9000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:12px}.fbOv.top{z-index:9010}'
      + '.fbOv .fbBox{background:#fffdf9;color:#1b1f24;border-radius:14px;width:min(460px,100%);max-height:calc(100vh - 24px);overflow:auto;padding:14px;font-size:14px;box-shadow:0 14px 40px rgba(0,0,0,.3)}'
      + '.fbOv button{font:inherit;border:1px solid #d8d3c8;background:#f3f1ec;color:inherit;border-radius:8px;padding:6px 12px;min-height:38px;cursor:pointer}.fbOv button.p{background:#15803d;border-color:#15803d;color:#fff;font-weight:700}.fbOv button:disabled{opacity:.55}'
      + '.fbOv .fbSr{display:flex;align-items:center;gap:8px;border:1px solid #d8d3c8;border-radius:10px;padding:8px 10px;margin:6px 0;background:#fff}.fbOv .fbSr .t{flex:1;min-width:0}.fbOv .fbSr small{display:block;color:#5b6470}'
      + '@media(max-width:600px){#fbPanel{right:0;left:0;bottom:0;top:0;width:100%;height:100%;border-radius:0}}';
    document.head.appendChild(s);
  }

  // ── ไอคอนลอย (ลากได้ · เกิน 6px = ลาก ไม่ใช่กด) ──
  function fbIcon_() {
    let ic = $('fbIcon');
    if (!ic) {
      ic = document.createElement('button'); ic.id = 'fbIcon'; ic.type = 'button'; ic.setAttribute('aria-label', 'กล่องตามงาน');
      ic.innerHTML = '💬<span class="fbB" style="display:none"></span>';
      document.body.appendChild(ic);
      let sx = 0, sy = 0, ox = 0, oy = 0, drag = false, down = false, eat = false;
      ic.addEventListener('pointerdown', e => { down = true; drag = false; sx = e.clientX; sy = e.clientY; const r = ic.getBoundingClientRect(); ox = r.left; oy = r.top; try { ic.setPointerCapture(e.pointerId); } catch (x) {} });
      ic.addEventListener('pointermove', e => {
        if (!down) return;
        if (!drag && Math.hypot(e.clientX - sx, e.clientY - sy) < 6) return;
        drag = true;
        const p = fbClampPos_(ox + e.clientX - sx, oy + e.clientY - sy, 54, 54, innerWidth, innerHeight);
        ic.style.left = p.x + 'px'; ic.style.top = p.y + 'px'; ic.style.right = 'auto'; ic.style.bottom = 'auto';
      });
      ic.addEventListener('pointerup', () => {
        if (!down) return; down = false;
        if (drag) { eat = true; setTimeout(() => { eat = false; }, 400); const r = ic.getBoundingClientRect(); ls(K('pos'), JSON.stringify({ x: r.left, y: r.top })); }
      });
      // เปิด/ปิดด้วย click (เมาส์/นิ้ว/คีย์บอร์ด/โปรแกรมอ่านจอ) · click ที่ตามหลังการลาก = ไม่นับ
      ic.addEventListener('click', () => { if (eat) { eat = false; return; } fbToggle_(); });
    }
    let pos = null; try { pos = JSON.parse(ls(K('pos')) || 'null'); } catch (e) {}
    if (pos) { const p = fbClampPos_(pos.x, pos.y, 54, 54, innerWidth, innerHeight); ic.style.left = p.x + 'px'; ic.style.top = p.y + 'px'; ic.style.right = 'auto'; ic.style.bottom = 'auto'; }
    else { const up = $('techBgDock') || $('expBgDock') ? 150 : 18; ic.style.right = '18px'; ic.style.bottom = up + 'px'; ic.style.left = 'auto'; ic.style.top = 'auto'; }
    ic.style.display = ls(K('hidden')) === '1' ? 'none' : 'flex';
    // ปุ่มบนหัว (ตอนซ่อนกล่อง) — ช่าง/ฝ่ายผลิตไม่มีแถบข้าง จึงใช้หัวแอปแทน
    let hb = $('fbHdrBtn');
    const hb0 = document.querySelector('header .hbtns #btnRefresh');
    if (!hb && hb0) { hb = document.createElement('button'); hb.id = 'fbHdrBtn'; hb.className = 'hbtn'; hb.title = 'กล่องตามงาน'; hb.onclick = () => { ls(K('hidden'), null); fbIcon_(); fbOpen_(); }; hb0.parentNode.insertBefore(hb, hb0); }
    if (hb) hb.style.display = ls(K('hidden')) === '1' ? 'inline-flex' : 'none';   // [FBFIX ข้อ 10] '' = ถอยไปใช้ CSS display:none → ปุ่มไม่เคยโผล่
    window.addEventListener('resize', fbKeepIn_);
  }
  function fbKeepIn_() { const ic = $('fbIcon'); if (!ic || ic.style.left === 'auto' || !ic.style.left) return; const p = fbClampPos_(parseFloat(ic.style.left), parseFloat(ic.style.top), 54, 54, innerWidth, innerHeight); ic.style.left = p.x + 'px'; ic.style.top = p.y + 'px'; }
  function fbBadge_() {
    const rm = readMap(), me = CURRENT_USER.username;
    const n = Number(FB.counts.need || 0) + FB.items.filter(it => it.status === 'open' && fbUnread_(it, rm, me)).length;
    const b = document.querySelector('#fbIcon .fbB'); if (b) { b.textContent = n > 99 ? '99+' : String(n); b.style.display = n ? 'flex' : 'none'; }
    const hb = $('fbHdrBtn'); if (hb) hb.textContent = '💬' + (n ? ' ' + n : '');
  }

  // ── หน้าต่าง ──
  function fbPanel_() {
    let p = $('fbPanel');
    if (!p) { p = document.createElement('div'); p.id = 'fbPanel'; p.setAttribute('role', 'dialog'); p.setAttribute('aria-label', 'กล่องตามงาน'); document.body.appendChild(p); p.addEventListener('click', fbClick_);
      // [FBWO] พิมพ์ค้น = วาดเฉพาะรายการ (ช่องพิมพ์ไม่หลุดโฟกัส) · ติ๊ก = อัปเดตปุ่ม (ไม่วาดทั้งหน้า)
      p.addEventListener('input', e => { if (e.target && e.target.id === 'fbWoQ' && FB.wo && FB.wo.st === 'ok') { FB.wo.q = e.target.value; const L = $('fbWoL'); if (L) L.innerHTML = fbWoListHtml_(); } });
      p.addEventListener('change', e => {
        const w = e.target && e.target.dataset && e.target.dataset.fbw; if (!w || !FB.wo || FB.wo.st !== 'ok') return;
        const s = FB.wo.sel, i = s.indexOf(w);
        if (e.target.checked && i < 0) s.push(w); if (!e.target.checked && i >= 0) s.splice(i, 1);
        const b = p.querySelector('[data-fba="woLink"]'); if (b) b.textContent = '🔗 ผูก WO (' + s.length + ' ใบ)';
      });
    }
    return p;
  }
  function fbOpen_() { FB.open = true; fbPanel_().classList.add('on'); fbRender_(); }
  function fbClose_() { FB.open = false; const p = $('fbPanel'); if (p) p.classList.remove('on'); }
  function fbToggle_() { FB.open ? fbClose_() : fbOpen_(); }
  function fbRender_() {
    const p = fbPanel_(); if (!FB.open) return;
    // [FBFIX ข้อ 9] เก็บข้อความที่พิมพ์ค้างไว้กับ "ห้องที่วาดอยู่" ก่อนวาดใหม่ → เปลี่ยนห้องแล้วร่างไม่ตามไป · กลับมาห้องเดิมร่างยังอยู่
    const ta0 = $('fbTxt'), focused = ta0 && document.activeElement === ta0 && FB.shown === FB.cur;
    if (ta0 && FB.shown) FB.draft[FB.shown] = ta0.value;
    // [FBFIX2] วาดใหม่ห้องเดิม (รอบดึง 60 วิ): จำช่องค้น WO ที่พิมพ์อยู่ + ตำแหน่งที่เลื่อนอ่าน
    const same = !!FB.cur && FB.shown === FB.cur, q0 = same && document.activeElement && document.activeElement.id === 'fbWoQ' ? [document.activeElement.selectionStart, document.activeElement.selectionEnd] : null;
    const b0 = same ? p.querySelector('.fbBody') : null, top0 = b0 && b0.scrollHeight - b0.scrollTop - b0.clientHeight > 40 ? b0.scrollTop : -1;
    const stale = fbTickStale_(FB.tick, Date.now()) && FB.loaded;
    const fd = FB.folder ? (FB_FOLDERS.filter(x => x.key === FB.folder)[0] || { icon: '📁', label: FB.folder }) : null;   // [FBFOLDER] หัวบอกโฟลเดอร์ที่อยู่
    const head = '<div class="fbH">' + (FB.cur || FB.folder ? '<button type="button" data-fb="back" aria-label="กลับ">‹</button>' : '') + '<span>' + (fd && !FB.cur ? esc(fd.icon + ' ' + fd.label) : '💬 กล่องตามงาน') + '</span><span class="sp"></span>'
      + '<button type="button" data-fb="mute" aria-label="' + (ls(K('mute')) === '1' ? 'เปิดเสียงแจ้งเตือน' : 'ปิดเสียงแจ้งเตือน') + '" title="เสียงแจ้งเตือนข้อความ">' + (ls(K('mute')) === '1' ? '🔕' : '🔔') + '</button><button type="button" data-fb="hide" title="ซ่อนไอคอน (เปิดได้จากปุ่ม 💬 บนหัว)">ซ่อนกล่อง</button><button type="button" data-fb="close" aria-label="ปิด">✕</button></div>'
      + (stale ? '<div class="fbWarn">⚠ ตัวตรวจขัดข้อง — ' + esc(fbTickText_(FB.tick, Date.now())) + ' · รายการอาจไม่ครบ'
        + (CURRENT_USER.role === 'manager' ? ' <button type="button" data-fb="ticknow" style="min-height:28px;padding:2px 8px;margin-left:4px">🔄 ตรวจตอนนี้</button>' : '') + '</div>' : '');
    p.innerHTML = head + (FB.cur ? fbThreadHtml_() : FB.folder ? fbListHtml_() : fbFolderHtml_());
    if (FB.cur) { const b = p.querySelector('.fbBody'); if (b) b.scrollTop = top0 >= 0 ? top0 : b.scrollHeight; }
    FB.shown = FB.cur || null;
    const ta1 = $('fbTxt'); if (ta1 && FB.draft[FB.cur]) ta1.value = FB.draft[FB.cur];
    if (ta1 && focused) ta1.focus();
    const q1 = q0 && $('fbWoQ'); if (q1) { q1.focus({ preventScroll: true }); try { q1.setSelectionRange(q0[0], q0[1]); } catch (e) {} }
    if (FB.acting && FB.acting.id === FB.cur) {   // กำลังบันทึก → ปุ่มล็อกต่อ
      p.querySelectorAll('.fbA button').forEach(b => { b.disabled = true; if (b.dataset.fba === FB.acting.act || b.dataset.fb === FB.acting.act) b.textContent = 'กำลังบันทึก…'; });
    }
  }
  // [FBFOLDER] หน้าแรก = รายการโฟลเดอร์ (ตามหมวด) · แตะ = เข้าไปดูเรื่องในหมวดนั้น
  function fbFolderHtml_() {
    const fs = fbFolders_(FB.items, readMap(), CURRENT_USER.username);
    let h = '<div class="fbBody">';
    if (!FB.loaded) h += '<p class="fbG">กำลังโหลด…</p>';
    else if (!fs.length) h += '<p style="color:#5b6470;text-align:center;margin-top:30px">ไม่มีเรื่องที่ต้องตาม 🎉</p>';
    fs.forEach(f => {
      const sub = f.key === 'chat' ? (f.open + ' ห้อง' + (f.unread ? ' · ยังไม่อ่าน ' + f.unread : '')) : ('เปิดอยู่ ' + f.open + ' เรื่อง' + (f.n > f.open ? ' · ปิดแล้ว ' + (f.n - f.open) : ''));
      h += '<button type="button" class="fbIt fbFd' + (f.need ? ' need' : '') + '" data-fbf="' + esc(f.key) + '"><span class="fbFi">' + f.icon + '</span><span class="fbFt"><b>' + esc(f.label) + '</b>' + (f.unread ? '<span class="fbDot" aria-label="ยังไม่อ่าน"></span>' : '') + '<small>' + esc(sub) + '</small></span>'
        + (f.need ? '<span class="fbFn">ต้องจัดการ ' + f.need + '</span>' : '<span class="fbFc">' + f.n + '</span>') + '<span class="fbFc">›</span></button>';
    });
    if (typeof Notification !== 'undefined' && Notification.permission === 'default') h += '<div class="fbWarn" style="border-radius:10px;margin-top:10px">🔔 อยากให้เด้งเตือนตอนใช้แท็บหรือโปรแกรมอื่นอยู่ด้วยไหม? <button type="button" data-fb="askNoti" style="min-height:30px;padding:3px 10px;margin-top:4px">เปิดแจ้งเตือนบนเครื่องนี้</button></div>';
    h += '</div><div class="fbA"><button type="button" class="p" data-fb="ask">💬 ถามผู้จัดการ/ออฟฟิศ</button></div>';
    return h;
  }
  function fbListHtml_() {
    const rm = readMap(), me = CURRENT_USER.username, its = fbSort_(FB.items.filter(x => String(x.kind || 'other') === FB.folder));
    const G = ['ต้องจัดการ', 'พักไว้ / เลื่อนเตือนอยู่', 'ห้องคุย', 'ปิดแล้ว (7 วันล่าสุด)'];
    let h = '<div class="fbBody">', g = -1;
    if (!FB.loaded) h += '<p class="fbG">กำลังโหลด…</p>';
    else if (!its.length) h += '<p style="color:#5b6470;text-align:center;margin-top:30px">ไม่มีเรื่องที่ต้องตาม 🎉</p>';
    its.forEach(it => {
      const gi = fbGroup_(it); if (gi !== g) { g = gi; h += '<div class="fbG">' + G[gi] + '</div>'; }
      const d = it.data || {}, unread = it.status === 'open' && fbUnread_(it, rm, me);
      let sub = it.kind === 'chat' ? (d.lastMsgText || '') : (it.detail || '');
      if (gi === 1 && Number(d.holdUntil) > Date.now()) sub = '⏳ พักถึง ' + fbYmd_(Number(d.holdUntil) - 1) + ' (ครั้งที่ ' + (d.holdCount || 0) + ')';
      else if (gi === 1 && Number(it.snoozeMine) > Date.now()) sub = '⏰ เลื่อนเตือนถึง ' + fmtT(it.snoozeMine);
      h += '<button type="button" class="fbIt' + (gi === 0 ? ' need' : '') + '" data-fbo="' + esc(it.id) + '"><b>' + esc(it.title || '(ไม่มีชื่อ)') + '</b>' + (unread ? '<span class="fbDot" aria-label="ยังไม่อ่าน"></span>' : '') + '<small>' + esc(sub) + '</small></button>';
    });
    h += '</div><div class="fbA"><button type="button" class="p" data-fb="ask">💬 ถามผู้จัดการ/ออฟฟิศ</button></div>';
    return h;
  }
  function fbThreadHtml_() {
    const it = FB.items.filter(x => x.id === FB.cur)[0];
    if (!it && FB.cur !== '__new_chat__') { FB.cur = ''; return FB.folder ? fbListHtml_() : fbFolderHtml_(); }
    const me = CURRENT_USER.username, msgs = (FB.msgs[FB.cur] || []).concat(FB.pend[FB.cur] || []);
    let h = '<div class="fbBody"><div style="font-weight:700">' + esc(it ? it.title : 'ถามผู้จัดการ/ออฟฟิศ') + '</div>' + (it && it.detail ? '<div style="color:#5b6470;font-size:13px">' + esc(it.detail) + '</div>' : '');
    if (FB.cur !== '__new_chat__' && !FB.msgs[FB.cur]) h += '<p class="fbG">กำลังโหลดข้อความ…</p>';
    msgs.forEach(m => {
      if (m.type === 'backup') { h += '<div class="fbM sys">📄 เก็บสำเนาแถวงานก่อนปล่อยคิวแล้ว (ผู้จัดการ)</div>'; return; }
      const cls = m.type === 'system' ? 'sys' : m.type === 'action' ? 'act' : (m.by === me ? 'me' : '');
      h += '<div class="fbM ' + cls + (m.pend ? ' pend' : '') + (m.fail ? ' fail' : '') + '"' + (m.fail ? ' data-fbretry="' + esc(m.rq) + '" style="cursor:pointer"' : '') + '>' + esc(m.text) + '<small>' + (m.type === 'system' ? '' : esc(m.byName || m.by) + ' · ') + (m.pend ? (m.fail ? '❌ ส่งไม่สำเร็จ — กดส่งใหม่' : 'กำลังส่ง…') : fmtT(m.at)) + '</small></div>';
    });
    const woAct = it && it.kind === 'woMissing' && fbCanAct_(it, CURRENT_USER);
    if (woAct) h += fbWoHtml_(it);
    h += '</div>';
    if (woAct) {
      const n = FB.wo && FB.wo.id === it.id && FB.wo.st === 'ok' ? FB.wo.sel.length : 0;
      h += '<div class="fbA">' + (FB.wo && FB.wo.id === it.id && FB.wo.st === 'ok' ? '<button type="button" class="p" data-fba="woLink">🔗 ผูก WO (' + n + ' ใบ)</button>' : '') + '<button type="button" data-fba="woNone">🚫 ไม่ต้องมี WO</button></div>';
    } else if (it && it.kind === 'slipNoImg' && fbCanAct_(it, CURRENT_USER)) {   // [FBSLIP] แชตเห็นแค่ข้อความสั้น · แนบรูปในหน้าแยก (เจ้าของ: ไม่ใส่ช่องแนบในแชต)
      h += '<div class="fbA"><button type="button" class="p" data-fba="slipOpen">📎 เปิดหน้าแนบสลิป (' + (((it.data || {}).list || []).length) + ' ยอด)</button></div>';
    } else if (it && it.kind === 'prod' && fbCanAct_(it, CURRENT_USER)) {   // [FBPROD]
      h += '<div class="fbA"><button type="button" class="p" data-fba="prodDone">✅ ทำแล้ว</button></div>';
    } else if (it && FB.hold === it.id && fbCanAct_(it, CURRENT_USER)) {
      const now = Date.now(), d0 = fbYmd_(now), d1 = fbYmd_(now + 86400000);
      h += '<div class="fbA"><span style="align-self:center">ลูกค้านัดโอนวันไหน?</span><button type="button" class="p" data-fbr="' + d0 + '">วันนี้ (' + d0.slice(8) + ')</button><button type="button" class="p" data-fbr="' + d1 + '">พรุ่งนี้ (' + d1.slice(8) + ')</button><button type="button" data-fb="redraw">ยกเลิก</button></div>';
    } else if (it && fbCanAct_(it, CURRENT_USER)) {
      h += '<div class="fbA"><button type="button" class="p" data-fba="cfConfirm">✅ คอนเฟิร์มคิว</button><button type="button" data-fba="hold">⏳ ล็อกไว้ก่อน</button><button type="button" class="d" data-fba="cfRelease">🗑 ปล่อยคิว</button></div>';
    }
    if (it && it.status === 'open' && it.kind !== 'chat') h += '<div class="fbA" style="border-top:0;padding-top:0"><button type="button" data-fb="snooze">⏰ เตือนอีกครั้งใน 1 ชม.</button></div>';
    if (it && it.kind === 'prod' && (it.data || {}).dept && CURRENT_USER.role !== 'prod') h += '<div class="fbWarn">⚠ ฝ่ายผลิตเห็นข้อความในเรื่องนี้ — ห้ามพิมพ์ยอดเงิน</div>';
    h += '<div class="fbIn"><textarea id="fbTxt" maxlength="1000" placeholder="พิมพ์ถาม/ตอบ…" aria-label="ข้อความ"></textarea><button type="button" class="p" data-fb="send">ส่ง</button></div>';
    return h;
  }

  // [FBWO] ส่วนเลือกใบผลิต (ท้ายข้อความในเรื่อง) · ใช้ตัวแนะนำเดียวกับปุ่ม 🔄 หางานแทน (fslSuggest_ ใน app.html)
  const fbWoE_ = () => (typeof fslSuggest_ === 'function' && typeof getFillSlotDataFast === 'function' && typeof fslNameKey_ === 'function' && typeof fslState_ === 'function') ? { fslNameKey_: fslNameKey_, fslState_: fslState_ } : null;
  const fbThai_ = ymd => (typeof fslThai_ === 'function' ? fslThai_(ymd) : (ymd || '-'));
  function fbWoListHtml_() {
    const E = fbWoE_(), w = FB.wo; if (!E || !w || w.st !== 'ok') return '';
    const list = fbWoPick_(w, E);
    if (!list.length) return '<div style="font-size:12.5px;color:#5b6470;padding:4px 0">ไม่พบใบที่น่าจะใช่ — พิมพ์ค้นชื่อลูกค้าหรือเลข WO</div>';
    return list.map(c => '<label style="display:flex;gap:8px;align-items:flex-start;padding:5px 2px;font-size:13px;cursor:pointer"><input type="checkbox" data-fbw="' + esc(c.woId) + '"' + (c.on ? ' checked' : '') + ' style="margin-top:3px">'
      + '<span><b style="font-family:monospace">' + esc(c.woId) + '</b> ' + esc(c.name) + '<small style="display:block;color:#5b6470">ติดตั้ง ' + esc(fbThai_(c.installDate)) + ' · ' + esc(c.state) + (c.why ? ' · ' + esc(c.why) : '') + (c.other ? ' · <span style="color:#cf222e">ผูกกับงานอื่นอยู่</span>' : '') + '</small></span></label>').join('');
  }
  function fbWoHtml_(it) {
    const w = FB.wo && FB.wo.id === it.id ? FB.wo : null;
    let h = '<div style="margin-top:10px;border-top:1px dashed #d8d3c8;padding-top:8px"><div style="font-weight:700;font-size:13px;margin-bottom:4px">🔗 เลือกใบผลิตของงานนี้</div>';
    if (!fbWoE_() || (w && w.st === 'na')) h += '<div style="font-size:12.5px;color:#5b6470">หน้านี้เลือกใบผลิตไม่ได้ — ผูกจากปุ่ม 🔄 หางานแทน หรือฟอร์มใบผลิต</div>';
    else if (!w || w.st === 'loading') h += '<div style="font-size:12.5px;color:#5b6470">⏳ กำลังหาใบผลิตที่น่าจะใช่…</div>';
    else if (w.st === 'err') h += '<div style="font-size:12.5px;color:#cf222e">โหลดใบผลิตไม่ได้: ' + esc(w.err) + ' <button type="button" data-fb="woReload" style="min-height:28px;padding:2px 8px">ลองใหม่</button></div>';
    else {
      if ((w.row.wos || []).length) h += '<div style="font-size:12.5px;color:#9a4b00;margin-bottom:4px">งานนี้ผูก ' + esc(w.row.wos.join(', ')) + ' อยู่แล้ว — กล่องจะปิดเรื่องเองในรอบตรวจถัดไป</div>';
      else if (w.level) h += '<div style="font-size:12.5px;color:#1a7f37;margin-bottom:4px">ระบบติ๊กใบที่น่าจะใช่ให้แล้ว — ตรวจก่อนกดผูก</div>';
      h += '<button type="button" data-fb="woReload" style="min-height:28px;padding:2px 8px;font-size:12px;margin-bottom:4px">↻ โหลดใบผลิตใหม่</button>';
      h += '<input id="fbWoQ" placeholder="ค้นชื่อลูกค้า หรือเลข WO" value="' + esc(w.q) + '" style="width:100%;box-sizing:border-box;font:inherit;padding:6px 8px;border:1px solid #d8d3c8;border-radius:8px;margin-bottom:4px" aria-label="ค้นใบผลิต">'
        + '<div id="fbWoL">' + fbWoListHtml_() + '</div>';
    }
    return h + '</div>';
  }
  async function fbWoLoad_(it, force) {
    if (!fbWoE_()) { FB.wo = { id: it.id, st: 'na' }; return; }
    if (!force && FB.wo && FB.wo.id === it.id && FB.wo.st !== 'err') return;
    const g = FB.gen, u = FB.user, d0 = String((it.data || {}).installDate || ''), jobId = String((it.data || {}).jobId || '');
    const base = /^\d{4}-\d{2}-\d{2}$/.test(d0) ? d0 : fslToday_();
    FB.wo = { id: it.id, st: 'loading' };
    if (FB.cur === it.id) fbRender_();
    let nw;
    try {
      let r = await getFillSlotDataFast(fslAddDays_(base, -30), fslAddDays_(base, 30));   // = ช่วงเดียวกับฟอร์มใบผลิต (คิว ±30 วัน · ใบผลิตทั้งหมด)
      if (typeof pkuFslHidePicked_ === 'function') r = pkuFslHidePicked_(r);
      if (!r || !r.ok) throw new Error((r && r.error) || 'โหลดไม่สำเร็จ');
      const lt = {}; (r.queue || []).forEach(q => (q.wos || []).forEach(w => { lt[w] = q.id; }));
      const row = (r.queue || []).filter(q => q.id === jobId)[0] || { id: jobId, customer: String((it.data || {}).customer || ''), date: base, wos: [] };
      const sg = fslSuggest_(row, r.jobs || [], lt, fslToday_());
      nw = { id: it.id, jobId: jobId, st: 'ok', row: row, jobs: r.jobs || [], lt: lt, cands: sg.cands || [], sel: (sg.pick || []).slice(), level: sg.level || '', q: '' };
    } catch (e) { nw = { id: it.id, st: 'err', err: (e && e.message) || String(e) }; }
    if (!live(g, u) || !FB.wo || FB.wo.id !== it.id) return;   // เปลี่ยนคน/เปลี่ยนเรื่องระหว่างรอ → ทิ้ง
    FB.wo = nw;
    if (FB.cur === it.id) fbRender_();
  }

  // ── [FBSLIP] หน้าแนบสลิปรายยอด (หน้าต่างแยกจากแชต) · ผูกรูปกับ "ยอดที่กด" เท่านั้น (id ตรง) · ยืนยันรูปก่อนบันทึกทุกครั้ง ──
  function fbSlipCompress_(file) {
    return new Promise((ok, no) => {
      const rd = new FileReader();
      rd.onerror = () => no(new Error('อ่านไฟล์ไม่ได้'));
      rd.onload = ev => {
        const im = new Image();
        im.onerror = () => no(new Error('ไฟล์นี้ไม่ใช่รูป'));
        im.onload = () => { let w = im.width, h = im.height; const mx = 1280; if (w > mx || h > mx) { const r = Math.min(mx / w, mx / h); w = Math.round(w * r); h = Math.round(h * r); } const c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').drawImage(im, 0, 0, w, h); ok(c.toDataURL('image/jpeg', 0.8)); };
        im.src = ev.target.result;
      };
      rd.readAsDataURL(file);
    });
  }
  function fbSlipConfirm_(src, label) {
    return new Promise(res => {
      const m = document.createElement('div'); m.className = 'fbOv top'; m.id = 'fbSlipC';
      m.innerHTML = '<div class="fbBox"><b>' + esc(label) + '</b><img src="' + esc(src) + '" alt="สลิปที่เลือก" style="display:block;max-width:100%;max-height:58vh;object-fit:contain;margin:10px auto;border-radius:8px">'
        + '<div style="color:#9a4b00;font-size:13px;margin-bottom:8px">⚠ ยังไม่บันทึก — ตรวจว่ายอด/วันที่ในรูปตรงกับยอดนี้ก่อนกดยืนยัน</div>'
        + '<div style="display:flex;gap:8px;flex-wrap:wrap"><button type="button" class="p" data-c="ok" style="flex:1">✓ ยืนยันแนบ (บันทึกเลย)</button><button type="button" data-c="no">ยกเลิก</button></div></div>';
      document.body.appendChild(m);
      const done = v => { m.remove(); res(v); };
      m.querySelectorAll('[data-c]').forEach(b => { b.onclick = () => done(b.dataset.c === 'ok'); });
      m.onclick = e => { if (e.target === m) done(false); };
    });
  }
  function fbSlipHtml_(fid) {
    const it = FB.items.filter(x => x.id === fid)[0], st = FB.slip.st;
    const list = ((it && it.data) || {}).list || [];
    let h = '<div class="fbBox"><div style="display:flex;align-items:center;gap:8px"><b style="flex:1">🧾 แนบสลิปรายยอด</b><button type="button" data-fs="close" aria-label="ปิด">✕</button></div>'
      + '<div style="color:#5b6470;font-size:12.5px;margin:4px 0 6px">กด 📎 ที่ยอดไหน = รูปเข้ายอดนั้น · ระบบให้ดูรูปก่อนบันทึกทุกครั้ง</div>';
    const shown = list.slice();
    Object.keys(st).forEach(id => { if (!shown.some(s => s.id === id) && st[id].s) shown.push(st[id].s); });   // ยอดที่เพิ่งแนบ (หลุดจากรายการแล้ว) ยังโชว์ผล
    if (!shown.length) h += '<p style="text-align:center;color:#1a7f37">✅ ไม่มียอดรอสลิปแล้ว</p>';
    shown.forEach(s => {
      const x = st[s.id] || {};
      h += '<div class="fbSr"><div class="t"><b>฿' + esc(fbSlipAmt_(s.amount)) + '</b>' + (s.book === 'VAT' ? ' <span style="color:#1f6feb">📘 VAT</span>' : '')
        + '<small>' + esc(fbSlipWhen_(s)) + (s.task ? ' · ขอสลิปแล้ว' : '') + '</small>' + (x.msg ? '<small style="color:' + (x.ok ? '#1a7f37' : '#9a4b00') + '">' + esc(x.msg) + '</small>' : '') + '</div>'
        + (x.ok || x.busy || x.taken ? '' : '<button type="button" data-fsa="' + esc(s.id) + '">📎 แนบรูป</button>') + '</div>';
    });
    return h + '</div>';
  }
  // [FBFIX2] ช่องเลือกไฟล์อยู่นอก #fbSlipW: ยอดแรกบันทึกเสร็จแล้ววาดใหม่ ระหว่างเปิดหน้าต่างเลือกไฟล์ของยอดถัดไป รูปที่เลือกต้องไม่หาย
  function fbSlipDraw_() { const w = $('fbSlipW'); if (w && FB.slip) w.innerHTML = fbSlipHtml_(FB.slip.fid); }
  function fbSlipOpen_(fid) {
    FB.slip = { fid: fid, st: {}, pick: '' };
    let m = $('fbSlipM');
    if (!m) {
      m = document.createElement('div'); m.className = 'fbOv'; m.id = 'fbSlipM'; m.innerHTML = '<div id="fbSlipW" style="display:contents"></div><input type="file" accept="image/*" id="fbSlipF" style="display:none">'; document.body.appendChild(m);
      m.addEventListener('click', e => {
        if (e.target === m) return fbSlipClose_();
        const t = e.target.closest('[data-fs],[data-fsa]'); if (!t) return;
        if (t.dataset.fs === 'close') return fbSlipClose_();
        if (t.dataset.fsa) { FB.slip.pick = t.dataset.fsa; const f = $('fbSlipF'); if (f) { f.value = ''; f.click(); } }
      });
      m.addEventListener('change', e => { if (e.target && e.target.id === 'fbSlipF') fbSlipPicked_(e.target); });
    }
    fbSlipDraw_();
  }
  async function fbSlipClose_() {
    const m = $('fbSlipM'); if (m) m.remove();
    const fid = FB.slip && FB.slip.fid, any = FB.slip && Object.keys(FB.slip.st).some(k => FB.slip.st[k].ok);
    FB.slip = null;
    if (any && fid) { const g = FB.gen, u = FB.user; await fbLoad_(true); if (live(g, u) && FB.cur === fid) fbThread_(fid, true); }
  }
  async function fbSlipPicked_(inp) {
    const S = FB.slip, file = inp.files && inp.files[0]; if (!S || !file) return;
    const g = FB.gen, u = FB.user, sid = S.pick, it = FB.items.filter(x => x.id === S.fid)[0];
    const s = (((it && it.data) || {}).list || []).filter(x => x.id === sid)[0]; if (!s) return;
    let img; try { img = await fbSlipCompress_(file); } catch (e) { S.st[sid] = { s: s, msg: '⚠ ' + e.message }; fbSlipDraw_(); return; }
    if (!(await fbSlipConfirm_(img, 'แนบเป็นสลิปยอด ฿' + fbSlipAmt_(s.amount) + ' · ' + fbSlipWhen_(s) + (s.book === 'VAT' ? ' (VAT)' : '') + ' ?'))) return;
    if (FB.slip !== S || !live(g, u)) return;
    S.st[sid] = { s: s, busy: true, msg: '⏳ กำลังบันทึก…' }; fbSlipDraw_();
    const body = { action: 'pk_followAct', followId: S.fid, act: 'slipAttach', slipId: sid, img: img, requestId: rid() };
    let r; try { r = await call(body); } catch (e) { r = null; }
    if (!r) { try { r = await call(body); } catch (e) { r = { ok: false, error: 'เชื่อมต่อไม่ได้' }; } }   // เน็ตหลุด → ลองซ้ำ requestId เดิม (server ไม่บันทึกซ้ำ)
    if (!live(g, u)) return;
    if (FB.slip !== S) {   // ปิดหน้าแนบไปก่อนบันทึกเสร็จ → ยังต้องบอกผล + ดึงกล่องใหม่
      say(r && r.ok ? '📎 แนบสลิปแล้ว ฿' + fbSlipAmt_(s.amount) : '⚠ แนบสลิป ฿' + fbSlipAmt_(s.amount) + ' ไม่สำเร็จ: ' + ((r && r.error) || 'เน็ต?'));
      await fbLoad_(true); if (live(g, u) && FB.cur === S.fid) fbThread_(S.fid, true); return;
    }
    S.st[sid] = r && r.ok ? { s: s, ok: true, msg: '✅ แนบแล้ว' } : { s: s, taken: !!(r && r.taken), msg: r && r.taken ? '🔒 ยอดนี้มีคนแนบสลิปแล้ว' : '⚠ ไม่สำเร็จ: ' + ((r && r.error) || 'เน็ต?') + ' — กดแนบใหม่ได้' };
    if (r && r.ok) say('📎 แนบสลิปแล้ว');
    fbSlipDraw_();
  }

  // ── กด ──
  async function fbClick_(e) {
    const t = e.target.closest('[data-fb],[data-fbo],[data-fba],[data-fbr],[data-fbretry],[data-fbf]'); if (!t) return;
    if (t.dataset.fbf) { FB.folder = t.dataset.fbf; FB.cur = ''; fbRender_(); return; }
    if (t.dataset.fbretry) {   // [FBFIX ข้อ 7] ส่งใหม่ "ข้อความที่กด" (ของเดิมผูกทุกอันเข้ากับข้อความล่าสุด)
      const m = (FB.pend[FB.cur] || []).filter(x => x.rq === t.dataset.fbretry && x.fail)[0];
      if (m) fbSend_(m);
      return;
    }
    if (t.dataset.fbo) { FB.wo = null; FB.hold = ''; fbThread_(t.dataset.fbo); return; }   // [FBFIX2] เปิดเรื่อง = หาใบผลิตใหม่เสมอ (ใบที่เพิ่งสร้างต้องเจอ)
    if (t.dataset.fba) { fbAct_(t.dataset.fba, t); return; }
    if (t.dataset.fbr) { fbHoldGo_(t.dataset.fbr); return; }
    const a = t.dataset.fb;
    if (a === 'close') fbClose_();
    else if (a === 'back') { if (FB.cur) FB.cur = ''; else FB.folder = ''; fbRender_(); }   // [FBFOLDER] เรื่อง → โฟลเดอร์ → หน้าแรก
    else if (a === 'redraw') { FB.hold = ''; fbRender_(); }
    else if (a === 'hide') { ls(K('hidden'), '1'); fbClose_(); fbIcon_(); fbBadge_(); say('ซ่อนกล่องแล้ว — เปิดได้จากปุ่ม 💬 บนหัวแอป'); }
    else if (a === 'ask') { const mine = FB.items.filter(x => x.refKey === 'chat:' + CURRENT_USER.username)[0]; fbThread_(mine ? mine.id : '__new_chat__'); }
    else if (a === 'send') fbSend_();
    else if (a === 'snooze') fbSnooze_(t);
    else if (a === 'ticknow') fbTickNow_(t);
    else if (a === 'mute') { const on = ls(K('mute')) === '1'; ls(K('mute'), on ? null : '1'); if (on) fbBeep_(); say(on ? '🔔 เปิดเสียงแจ้งเตือนแล้ว' : '🔕 ปิดเสียงแล้ว (ป้ายข้อความยังเด้ง)'); fbRender_(); }
    else if (a === 'askNoti') { try { Promise.resolve(Notification.requestPermission()).then(p => { say(p === 'granted' ? '🔔 เปิดแจ้งเตือนบนเครื่องนี้แล้ว' : 'เบราว์เซอร์ไม่อนุญาต — เปิดได้ในการตั้งค่าเว็บไซต์'); fbRender_(); }); } catch (x) { say('เครื่องนี้ไม่รองรับ'); } }
    else if (a === 'woReload') { const it = FB.items.filter(x => x.id === FB.cur)[0]; if (it) fbWoLoad_(it, true); }
  }
  // fresh = เพิ่งเขียนเอง → ขอ worker อ่านชีตใหม่ ไม่ใช้ของที่จำไว้ 15 วิ
  async function fbThread_(id, fresh, v) {
    const g = FB.gen, u = FB.user;
    const it0 = FB.items.filter(x => x.id === id)[0];
    FB.folder = id === '__new_chat__' ? 'chat' : (it0 ? String(it0.kind || 'other') : FB.folder);   // [FBFOLDER] ย้อนกลับ = โฟลเดอร์ของเรื่องนี้
    FB.cur = id; fbRender_();
    if (id === '__new_chat__') return;
    const r = await fbRead_('/follow-msgs', 'pk_followMsgs', fresh ? { followId: id, fresh: true } : { followId: id, v: v || Math.max(0, FB.sig) });
    if (!live(g, u)) return;   // [FBFIX ข้อ 8] ออกจากระบบ/เปลี่ยนคนระหว่างรอ → ทิ้ง
    if (r && r.ok) { FB.msgs[id] = r.msgs || []; const rm = readMap(); rm[id] = fbReadMark_(FB.msgs[id], rm[id]); ls(K('read'), JSON.stringify(rm)); }   // [FBFIX ข้อ 12]
    else if (FB.cur === id) say('โหลดข้อความไม่ได้: ' + ((r && r.error) || 'เน็ต?'));
    if (FB.cur === id) fbRender_(); fbBadge_();
    const it1 = FB.items.filter(x => x.id === id)[0];   // [FBWO] เปิดเรื่องยังไม่ผูก WO → หาใบผลิตที่น่าจะใช่ (ครั้งเดียวต่อเรื่อง)
    if (it1 && it1.kind === 'woMissing' && FB.cur === id && fbCanAct_(it1, CURRENT_USER)) fbWoLoad_(it1);
  }
  async function fbSend_(retry) {
    const g = FB.gen, u = FB.user;
    const ta = $('fbTxt'), text = retry ? retry.text : String(ta && ta.value || '').trim();
    if (!text) return;
    const cur = retry ? retry.room : FB.cur;   // [FBFIX ข้อ 7] ส่งใหม่ = ห้องเดิมของข้อความนั้น
    const m = retry || { pend: true, text: text, by: CURRENT_USER.username, byName: CURRENT_USER.name || CURRENT_USER.username, type: 'msg', rq: rid(), room: cur };
    if (m.sending) return;
    m.fail = false; m.sending = true; FB.talkAt = Date.now();
    if (!retry) { (FB.pend[cur] = FB.pend[cur] || []).push(m); if (ta) ta.value = ''; FB.draft[cur] = ''; }
    fbRender_();
    let r; try { r = await call({ action: 'pk_followSend', followId: cur === '__new_chat__' ? '' : cur, text: text, requestId: m.rq }); } catch (e) { r = { ok: false, error: e.message }; }
    m.sending = false;
    if (!live(g, u)) return;
    if (r && r.ok) {
      FB.pend[cur] = (FB.pend[cur] || []).filter(x => x !== m);
      const nid = r.followId || cur;
      if (cur === '__new_chat__' && nid !== cur && (FB.pend[cur] || []).length) { FB.pend[nid] = (FB.pend[nid] || []).concat(FB.pend[cur].map(x => { x.room = nid; return x; })); FB.pend[cur] = []; }
      await fbLoad_(true);
      if (!live(g, u)) return;
      if (FB.cur === cur) fbThread_(nid, true);   // [FBFIX ข้อ 9] ย้ายไปห้องอื่นแล้ว → ไม่ดึงกลับ
    } else { m.fail = true; if (FB.cur === cur) fbRender_(); say('ส่งไม่สำเร็จ: ' + ((r && r.error) || 'เน็ต?') + ' — แตะข้อความเพื่อส่งใหม่'); }
  }
  async function fbSnooze_(btn) {
    const g = FB.gen, u = FB.user;
    if (FB.acting) return;
    FB.acting = { id: FB.cur, act: 'snooze' }; fbRender_();
    const id = FB.cur, r = await call({ action: 'pk_followSnooze', followId: id, requestId: rid() }).catch(e => ({ ok: false, error: e.message }));
    if (!live(g, u)) return;
    FB.acting = null;
    if (r && r.ok) { say('จะเตือนอีกครั้งใน 1 ชั่วโมง'); if (FB.cur === id) FB.cur = ''; await fbLoad_(true); if (live(g, u)) fbRender_(); }
    else { fbRender_(); say('เลื่อนไม่สำเร็จ: ' + ((r && r.error) || 'เน็ต?')); }
  }
  // [FBDIAG] ผู้จัดการกด "ตรวจตอนนี้" → GAS ตรวจทันที + บอกผลจริง (ตัวตั้งเวลามีกี่ตัว · สำเร็จ/สาเหตุที่พัง)
  async function fbTickNow_(btn) {
    const g = FB.gen, u = FB.user;
    btn.disabled = true; btn.textContent = 'กำลังตรวจ…';
    const r = await call({ action: 'pk_followEnsure', run: true }).catch(e => ({ ok: false, error: e.message }));
    if (!live(g, u)) return;
    const tk = (r && r.tick) || {};
    if (r && r.ok && tk.ok) say('✅ ตรวจแล้ว ปกติ' + (r.installed ? ' (เพิ่งติดตั้งตัวตั้งเวลาใหม่)' : ' · ตัวตั้งเวลา ' + r.triggers + ' ตัว'));
    else say('❌ ตรวจไม่สำเร็จ: ' + ((r && r.ok) ? (tk.error || 'ไม่ทราบสาเหตุ') : ((r && r.error) || 'เน็ต?')) + (r && r.ok ? ' · ตัวตั้งเวลา ' + r.triggers + ' ตัว' : ''));
    console.log('[fb] ticknow', JSON.stringify(r));
    await fbLoad_(true); if (live(g, u)) fbRender_();
  }
  async function fbAct_(act, btn) {
    const it = FB.items.filter(x => x.id === FB.cur)[0]; if (!it) return;
    if (act === 'hold') {
      FB.hold = it.id; fbRender_(); return;
    }
    const cust = (it.data || {}).customer || it.title;
    if (act === 'woLink') {   // [FBWO]
      const w = FB.wo && FB.wo.id === it.id && FB.wo.st === 'ok' ? FB.wo : null;
      if (!w || !w.sel.length) { say('ติ๊กเลือกใบผลิตก่อน'); return; }
      if (!confirm('ผูก ' + w.sel.join(', ') + ' กับงาน "' + cust + '" ?')) return;
      fbDoAct_(act, null, btn, { wos: w.sel.slice() }); return;
    }
    if (act === 'slipOpen') { fbSlipOpen_(it.id); return; }   // [FBSLIP]
    if (act === 'woNone') { if (!confirm('งาน "' + cust + '" ไม่ต้องมีใบผลิต (WO) ?\n(เช่น งานซ่อม/งานที่ไม่ต้องผลิต · ระบบจะไม่ตามงานนี้อีก)')) return; fbDoAct_(act, null, btn); return; }
    if (act === 'cfRelease' && !confirm('ปล่อยคิว "' + ((it.data || {}).customer || it.title) + '" ?\nงานจะถูกลบออกจากปฏิทิน (ย้อนกลับไม่ได้)')) return;
    if (act === 'cfConfirm' && !confirm('คอนเฟิร์มคิว "' + ((it.data || {}).customer || it.title) + '" ?\n(ลูกค้าโอนมัดจำแล้ว)')) return;
    fbDoAct_(act, null, btn);
  }
  function fbHoldGo_(date) { fbDoAct_('cfHold', date, null); }
  async function fbDoAct_(act, date, btn, extra) {
    const g = FB.gen, u = FB.user;
    if (FB.acting) return;
    FB.acting = { id: FB.cur, act: act }; fbRender_();
    const body = { action: 'pk_followAct', followId: FB.cur, act: act, requestId: rid() };
    if (date) body.date = date;
    if (extra) Object.assign(body, extra);
    let r; try { r = await call(body); } catch (e) { r = null; }
    if (!r) { try { r = await call(body); } catch (e) { r = { ok: false, error: 'เชื่อมต่อไม่ได้' }; } }   // เน็ตหลุด → ลองซ้ำด้วย requestId เดิม (server ไม่ทำซ้ำ)
    if (!live(g, u)) return;
    if (r && r.ok) FB.hold = '';
    if (r && r.ok) {
      say(act === 'cfConfirm' ? '✅ คอนเฟิร์มคิวแล้ว' : act === 'cfRelease' ? '🗑 ปล่อยคิวแล้ว' : act === 'woLink' ? '🔗 ผูกใบผลิตแล้ว' : act === 'woNone' ? '🚫 บันทึกว่าไม่ต้องมี WO แล้ว' : act === 'prodDone' ? (r.still ? '⚠ ' + (r.hint || 'ระบบยังเห็นว่างานไม่เสร็จ') : '✅ ทำแล้ว ปิดเรื่องให้แล้ว') : '⏳ ล็อกไว้ก่อนแล้ว');
      if (act === 'woLink' || act === 'woNone') FB.wo = null;
      const id = body.followId; await fbLoad_(true); if (!live(g, u)) return; FB.acting = null; if (FB.cur === id) fbThread_(id, true);   // ปลดล็อกปุ่มหลังได้รายการใหม่แล้ว
    } else { say('ไม่สำเร็จ: ' + ((r && r.error) || 'เน็ต?')); await fbLoad_(true); if (live(g, u)) { FB.acting = null; fbRender_(); } }
  }

  // ── โหลด / ดึงใหม่ ──
  async function fbLoad_(fresh, v) {
    const g = FB.gen, u = FB.user;
    const r = await fbRead_('/follow-list', 'pk_followList', fresh ? { fresh: true } : { v: v || Math.max(0, FB.sig) });   // v = ห้ามตอบของที่เก่ากว่าสัญญาณที่เห็นแล้ว (worker มีหลายเครื่อง แคชคนละชุด)
    if (!live(g, u)) return false;   // [FBFIX ข้อ 8] คำตอบของ session เก่า ห้ามทับของคนใหม่
    if (!r || !r.ok) return false;
    const news = FB.loaded ? fbNews_(FB.items, r.items, u).filter(it => Number(it.data.lastMsgAt) > (FB.told[it.id] || 0)) : [];   // เปิดแอปครั้งแรก = ไม่เด้งของเก่า (ดูเลขบนไอคอน)
    FB.items = r.items || []; FB.counts = r.counts || { need: 0 }; FB.tick = r.tick || null; FB.loaded = true;
    fbBadge_(); if (FB.open && !FB.cur) fbRender_();
    news.forEach(it => { FB.told[it.id] = Number(it.data.lastMsgAt); });   // ข้อความเดียวเด้งครั้งเดียว
    if (news.length) fbAlert_(news);
    return true;
  }

  // ════════ [FBLIVE 25 ธ.ค. 2026 เจ้าของสั่ง] ข้อความใหม่ขึ้นเอง + แจ้งเตือน (อยู่ในแอป ไม่ส่ง LINE/Discord) ════════
  let _ac = null;
  function fbBeep_() {
    if (ls(K('mute')) === '1') return;
    try {
      const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return;
      _ac = _ac || new AC(); if (_ac.state === 'suspended') _ac.resume();
      [[880, 0], [1175, 0.16]].forEach(([f, t]) => { const o = _ac.createOscillator(), g = _ac.createGain(), s = _ac.currentTime + t; o.frequency.value = f; g.gain.setValueAtTime(0.0001, s); g.gain.exponentialRampToValueAtTime(0.18, s + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, s + 0.15); o.connect(g); g.connect(_ac.destination); o.start(s); o.stop(s + 0.16); });
    } catch (e) {}
  }
  function fbGo_(id) { if (!FB.items.some(x => x.id === id)) return; const b = $('fbToasts'); if (b) b.remove(); FB.wo = null; FB.hold = ''; FB.open = true; fbPanel_().classList.add('on'); fbThread_(id); }
  function fbToast_(it) {
    let box = $('fbToasts'); if (!box) { box = document.createElement('div'); box.id = 'fbToasts'; box.setAttribute('role', 'status'); document.body.appendChild(box); }
    const old = box.querySelector('[data-id="' + it.id + '"]'); if (old) old.remove();
    const d = it.data || {}, b = document.createElement('button'); b.type = 'button'; b.className = 'fbT'; b.dataset.id = it.id;
    b.innerHTML = '<span><b>💬 ' + esc(d.lastMsgName || d.lastMsgBy) + '</b>' + esc(d.lastMsgText) + (it.kind === 'chat' ? '' : '<br><small>' + esc(it.title) + '</small>') + '</span><i data-x aria-label="ปิด">✕</i>';
    b.onclick = e => { if (e.target.closest('[data-x]')) { b.remove(); return; } fbGo_(it.id); };
    box.appendChild(b); while (box.children.length > 3) box.firstChild.remove();
    const die = () => setTimeout(() => { if (document.hidden) return document.addEventListener('visibilitychange', die, { once: true }); b.remove(); }, 12000); die();   // อยู่แท็บอื่น = รอจนกลับมาเห็น
  }
  async function fbNotify_(it) {   // แท็บ/โปรแกรมอื่นอยู่ → แจ้งเตือนของเครื่อง (ถ้าอนุญาตไว้)
    try {
      if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
      const d = it.data || {}, t = '💬 ' + (d.lastMsgName || d.lastMsgBy), o = { body: String(d.lastMsgText || ''), tag: 'fb-' + it.id, renotify: true, icon: 'icon-192.png', data: { fb: it.id } };
      const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
      if (reg) await reg.showNotification(t, o); else { const n = new Notification(t, o); n.onclick = () => { window.focus(); fbGo_(it.id); n.close(); }; }
    } catch (e) {}
  }
  function fbTitle_(n) { if (n) { if (!FB.title0) FB.title0 = document.title; document.title = '💬 ข้อความใหม่ · ' + FB.title0; } else if (FB.title0) { document.title = FB.title0; FB.title0 = ''; } }
  function fbAlert_(news) {
    const show = news.filter(it => document.hidden || !(FB.open && FB.cur === it.id));   // กำลังเปิดห้องนั้นอยู่ = ข้อความขึ้นเอง ไม่ต้องเด้ง
    FB.talkAt = Date.now();
    if (!show.length) return;
    show.slice(-3).forEach(fbToast_); fbBeep_();
    if (document.hidden) { fbTitle_(show.length); fbNotify_(show[show.length - 1]); }
  }
  // ถามสัญญาณ (เบา ไม่แตะ Google) → เลขเปลี่ยน = ดึงรายการ + ห้องที่เปิดอยู่ · ถามไม่ได้ = เงียบ (ยังมีรอบดึงเต็ม 60 วิ)
  async function fbPing_() {
    const g = FB.gen, u = FB.user; if (FB.pinging) return;
    FB.pinging = true;
    const ab = typeof AbortController === 'function' ? new AbortController() : null, kill = ab && setTimeout(() => ab.abort(), 8000);   // เน็ตค้าง = เลิกรอ (ตอนเปิดแอปรอสัญญาณก่อนดึงครั้งแรก)
    try {
      const r = await fetch(API.replace(/\/api$/, '/follow-ping'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ab ? ab.signal : undefined, body: JSON.stringify({ username: CURRENT_USER.username, token: CURRENT_USER.token }) });
      const d = await r.json(); clearTimeout(kill); if (!live(g, u) || !d || !d.ok) return;
      if (FB.sig < 0) { FB.sig = d.v; return; }
      if (d.v === FB.sig) return;
      if (!(await fbLoad_(false, d.v))) return;   // ดึงไม่ได้ = ไม่ขยับเลข รอบหน้าลองใหม่
      FB.sig = d.v;
      if (live(g, u) && !document.hidden && FB.open && FB.cur && FB.cur !== '__new_chat__') await fbThread_(FB.cur, false, d.v);
    } catch (e) {} finally { clearTimeout(kill); if (FB.gen === g) FB.pinging = false; }
  }
  function fbPingLoop_() {
    const g = FB.gen; clearTimeout(FB.pingT);
    FB.pingT = setTimeout(async () => { if (FB.gen !== g || !CURRENT_USER) return; await fbPing_(); if (FB.gen === g) fbPingLoop_(); }, fbPingMs_(document.hidden, FB.open, Date.now() - FB.talkAt));
  }
  document.addEventListener('visibilitychange', () => {
    if (!FB.user || !CURRENT_USER || CURRENT_USER.username !== FB.user) return;
    if (!document.hidden) { fbTitle_(0); if (FB.open && FB.cur && FB.cur !== '__new_chat__') fbThread_(FB.cur); fbPing_(); }
    fbPingLoop_();
  });
  if (navigator.serviceWorker) navigator.serviceWorker.addEventListener('message', e => { if (e.data && e.data.fbOpen && FB.user) fbGo_(e.data.fbOpen); });
  // [FBFIX ข้อ 8] ออกจากระบบ (app ไม่โหลดหน้าใหม่) → หยุดดึง + เอากล่อง/ไอคอน/ปุ่มออก + ล้างของในหน่วยความจำ
  function fbTeardown() {
    FB.gen++;
    if (FB.timer) clearInterval(FB.timer);
    clearTimeout(FB.pingT); fbTitle_(0);
    window.removeEventListener('resize', fbKeepIn_);
    ['fbIcon', 'fbPanel', 'fbHdrBtn', 'fbSlipM', 'fbSlipC', 'fbToasts'].forEach(id => { const el = $(id); if (el) el.remove(); });
    Object.assign(FB, { user: '', items: [], counts: { need: 0 }, tick: null, cur: '', folder: '', shown: null, msgs: {}, pend: {}, draft: {}, timer: 0, busy: false, open: false, loaded: false, wo: null, slip: null, acting: null, hold: '', sig: -1, pingT: 0, pinging: false, talkAt: 0, told: {} });
  }
  async function fbBoot() {
    if (!CURRENT_USER || ['manager', 'office', 'sales', 'tech', 'prod'].indexOf(CURRENT_USER.role) < 0) { if (FB.user) fbTeardown(); return; }
    if (FB.user && FB.user !== CURRENT_USER.username) fbTeardown();
    FB.user = CURRENT_USER.username;
    const g = FB.gen, u = FB.user;
    fbCss_(); fbIcon_(); fbPanel_();
    if (CURRENT_USER.role === 'manager' && ls(K('ensure')) !== fbYmd_(Date.now()) + '@10') {   // ติดตั้งตัวตรวจวันละครั้ง (ไม่รอ)
      call({ action: 'pk_followEnsure' }).then(r => { if (r && r.ok && live(g, u)) ls(K('ensure'), fbYmd_(Date.now()) + '@10'); }).catch(() => {});
    }
    await fbPing_();   // [FBLIVE] จำเลขสัญญาณก่อนดึงครั้งแรก (ข้อความที่เข้ามาระหว่างดึง = รอบถัดไปเห็น)
    if (!live(g, u)) return;
    const okLoad = await fbLoad_();
    if (!live(g, u)) return;
    fbPingLoop_();
    const today = fbYmd_(Date.now());
    if (okLoad && fbShouldAutoOpen_(FB.counts, ls(K('hidden')) === '1', ls(K('auto')), today)) { ls(K('auto'), today); fbOpen_(); }
    if (FB.timer) clearInterval(FB.timer);
    // [FBFIX ข้อ 11] รอบก่อนยังไม่จบ = ข้ามรอบนี้ (เน็ตช้าไม่ซ้อนคำขอ) · ออกจากระบบไปแล้ว = ปิดตัวเอง
    FB.timer = setInterval(() => {
      if (!CURRENT_USER || CURRENT_USER.username !== u) { fbTeardown(); return; }
      if (document.hidden || FB.busy) return;
      FB.busy = true;
      fbLoad_().then(() => (live(g, u) && FB.open && FB.cur && FB.cur !== '__new_chat__') ? fbThread_(FB.cur) : null)
        .catch(() => {}).then(() => { if (FB.gen === g) FB.busy = false; });
    }, 60000);
  }
  window.fbBoot = fbBoot;
  window.fbTeardown = fbTeardown;
  // [FBCFSYNC] แอปยืนยัน/ลบคิวที่อื่นแล้ว → ดึงรายการใหม่ (ข้ามแคช worker) · ยังไม่เปิดกล่อง/ไม่ได้ล็อกอิน = ไม่ทำอะไร
  window.fbRefresh = function () {
    if (!FB.user || !CURRENT_USER || CURRENT_USER.username !== FB.user) return;
    const g = FB.gen, u = FB.user;
    fbLoad_(true).then(() => { if (live(g, u) && FB.open) fbRender_(); }).catch(() => {});
  };
})();
