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
  // ข้อความยังไม่อ่าน (เก็บที่อ่านล่าสุดในเครื่อง)
  function fbUnread_(it, readMap, me) {
    const d = it.data || {};
    return Number(d.lastMsgAt || 0) > Number((readMap || {})[it.id] || 0) && d.lastMsgBy !== me;
  }
  function fbCanAct_(it, user) {
    if (!it || it.kind !== 'cfLock' || it.status !== 'open' || !user) return false;
    return user.role === 'manager' || user.role === 'office' || (!!it.owner && it.owner === user.username);
  }
  if (typeof window !== 'undefined') window.__FB = { fbSort_, fbClampPos_, fbShouldAutoOpen_, fbTickStale_, fbUnread_, fbCanAct_, fbYmd_ };
  if (typeof document === 'undefined') return;

  // ── สถานะ ──
  const FB = { user: '', items: [], counts: { need: 0 }, tick: null, cur: '', msgs: {}, pend: {}, timer: 0, open: false, loaded: false };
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
      + '#fbPanel .fbWarn{background:#fff4e5;color:#9a4b00;padding:6px 10px;font-size:12.5px}'
      + '#fbHdrBtn{display:none}'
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
    if (hb) hb.style.display = ls(K('hidden')) === '1' ? '' : 'none';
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
    if (!p) { p = document.createElement('div'); p.id = 'fbPanel'; p.setAttribute('role', 'dialog'); p.setAttribute('aria-label', 'กล่องตามงาน'); document.body.appendChild(p); p.addEventListener('click', fbClick_); }
    return p;
  }
  function fbOpen_() { FB.open = true; fbPanel_().classList.add('on'); fbRender_(); }
  function fbClose_() { FB.open = false; const p = $('fbPanel'); if (p) p.classList.remove('on'); }
  function fbToggle_() { FB.open ? fbClose_() : fbOpen_(); }
  function fbRender_() {
    const p = fbPanel_(); if (!FB.open) return;
    const ta0 = $('fbTxt'), keep = ta0 ? ta0.value : '', focused = ta0 && document.activeElement === ta0;   // ดึงใหม่ทุก 60 วิ ห้ามลบข้อความที่พิมพ์ค้าง
    const stale = fbTickStale_(FB.tick, Date.now()) && FB.loaded;
    const head = '<div class="fbH">' + (FB.cur ? '<button type="button" data-fb="back" aria-label="กลับ">‹</button>' : '') + '<span>💬 กล่องตามงาน</span><span class="sp"></span>'
      + '<button type="button" data-fb="hide" title="ซ่อนไอคอน (เปิดได้จากปุ่ม 💬 บนหัว)">ซ่อนกล่อง</button><button type="button" data-fb="close" aria-label="ปิด">✕</button></div>'
      + (stale ? '<div class="fbWarn">⚠ ตัวตรวจขัดข้อง/ยังไม่ได้ตรวจล่าสุด — รายการอาจไม่ครบ</div>' : '');
    p.innerHTML = head + (FB.cur ? fbThreadHtml_() : fbListHtml_());
    if (FB.cur) { const b = p.querySelector('.fbBody'); if (b) b.scrollTop = b.scrollHeight; }
    const ta1 = $('fbTxt'); if (ta1 && keep) { ta1.value = keep; if (focused) ta1.focus(); }
  }
  function fbListHtml_() {
    const rm = readMap(), me = CURRENT_USER.username, its = fbSort_(FB.items);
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
    if (!it && FB.cur !== '__new_chat__') { FB.cur = ''; return fbListHtml_(); }
    const me = CURRENT_USER.username, msgs = (FB.msgs[FB.cur] || []).concat(FB.pend[FB.cur] || []);
    let h = '<div class="fbBody"><div style="font-weight:700">' + esc(it ? it.title : 'ถามผู้จัดการ/ออฟฟิศ') + '</div>' + (it && it.detail ? '<div style="color:#5b6470;font-size:13px">' + esc(it.detail) + '</div>' : '');
    if (FB.cur !== '__new_chat__' && !FB.msgs[FB.cur]) h += '<p class="fbG">กำลังโหลดข้อความ…</p>';
    msgs.forEach(m => {
      if (m.type === 'backup') { h += '<div class="fbM sys">📄 เก็บสำเนาแถวงานก่อนปล่อยคิวแล้ว (ผู้จัดการ)</div>'; return; }
      const cls = m.type === 'system' ? 'sys' : m.type === 'action' ? 'act' : (m.by === me ? 'me' : '');
      h += '<div class="fbM ' + cls + (m.pend ? ' pend' : '') + (m.fail ? ' fail' : '') + '">' + esc(m.text) + '<small>' + (m.type === 'system' ? '' : esc(m.byName || m.by) + ' · ') + (m.pend ? (m.fail ? '❌ ส่งไม่สำเร็จ — กดส่งใหม่' : 'กำลังส่ง…') : fmtT(m.at)) + '</small></div>';
    });
    h += '</div>';
    if (it && fbCanAct_(it, CURRENT_USER)) {
      h += '<div class="fbA"><button type="button" class="p" data-fba="cfConfirm">✅ คอนเฟิร์มคิว</button><button type="button" data-fba="hold">⏳ ล็อกไว้ก่อน</button><button type="button" class="d" data-fba="cfRelease">🗑 ปล่อยคิว</button></div>';
    }
    if (it && it.status === 'open' && it.kind !== 'chat') h += '<div class="fbA" style="border-top:0;padding-top:0"><button type="button" data-fb="snooze">⏰ เตือนอีกครั้งใน 1 ชม.</button></div>';
    h += '<div class="fbIn"><textarea id="fbTxt" maxlength="1000" placeholder="พิมพ์ถาม/ตอบ…" aria-label="ข้อความ"></textarea><button type="button" class="p" data-fb="send">ส่ง</button></div>';
    return h;
  }

  // ── กด ──
  async function fbClick_(e) {
    const t = e.target.closest('[data-fb],[data-fbo],[data-fba],[data-fbr]'); if (!t) return;
    if (t.dataset.fbo) { fbThread_(t.dataset.fbo); return; }
    if (t.dataset.fba) { fbAct_(t.dataset.fba, t); return; }
    if (t.dataset.fbr) { fbHoldGo_(t.dataset.fbr); return; }
    const a = t.dataset.fb;
    if (a === 'close') fbClose_();
    else if (a === 'back') { FB.cur = ''; fbRender_(); }
    else if (a === 'redraw') fbRender_();
    else if (a === 'hide') { ls(K('hidden'), '1'); fbClose_(); fbIcon_(); fbBadge_(); say('ซ่อนกล่องแล้ว — เปิดได้จากปุ่ม 💬 บนหัวแอป'); }
    else if (a === 'ask') { const mine = FB.items.filter(x => x.refKey === 'chat:' + CURRENT_USER.username)[0]; fbThread_(mine ? mine.id : '__new_chat__'); }
    else if (a === 'send') fbSend_();
    else if (a === 'snooze') fbSnooze_(t);
  }
  async function fbThread_(id) {
    FB.cur = id; fbRender_();
    if (id === '__new_chat__') return;
    const it = FB.items.filter(x => x.id === id)[0];
    const r = await fbRead_('/follow-msgs', 'pk_followMsgs', { followId: id });
    if (r && r.ok) { FB.msgs[id] = r.msgs || []; if (it) { const rm = readMap(); rm[id] = Math.max(Number((it.data || {}).lastMsgAt || 0), Date.now()); ls(K('read'), JSON.stringify(rm)); } }
    else say('โหลดข้อความไม่ได้: ' + ((r && r.error) || 'เน็ต?'));
    if (FB.cur === id) fbRender_(); fbBadge_();
  }
  async function fbSend_(retry) {
    const ta = $('fbTxt'), text = retry ? retry.text : String(ta && ta.value || '').trim();
    if (!text) return;
    const cur = FB.cur, m = retry || { pend: true, text: text, by: CURRENT_USER.username, byName: CURRENT_USER.name || CURRENT_USER.username, type: 'msg', rq: rid() };
    m.fail = false;
    if (!retry) { (FB.pend[cur] = FB.pend[cur] || []).push(m); if (ta) ta.value = ''; }
    fbRender_();
    let r; try { r = await call({ action: 'pk_followSend', followId: cur === '__new_chat__' ? '' : cur, text: text, requestId: m.rq }); } catch (e) { r = { ok: false, error: e.message }; }
    if (r && r.ok) {
      FB.pend[cur] = (FB.pend[cur] || []).filter(x => x !== m);
      await fbLoad_();
      fbThread_(r.followId || cur);
    } else { m.fail = true; fbRender_(); say('ส่งไม่สำเร็จ: ' + ((r && r.error) || 'เน็ต?') + ' — กดส่งใหม่ได้'); fbRetryBind_(m); }
  }
  function fbRetryBind_(m) { setTimeout(() => { const els = document.querySelectorAll('#fbPanel .fbM.fail'); els.forEach(el => { el.style.cursor = 'pointer'; el.onclick = () => fbSend_(m); }); }, 0); }
  async function fbSnooze_(btn) {
    btn.disabled = true; btn.textContent = 'กำลังบันทึก…';
    const r = await call({ action: 'pk_followSnooze', followId: FB.cur, requestId: rid() }).catch(e => ({ ok: false, error: e.message }));
    if (r && r.ok) { say('จะเตือนอีกครั้งใน 1 ชั่วโมง'); FB.cur = ''; await fbLoad_(); fbRender_(); }
    else { btn.disabled = false; btn.textContent = '⏰ เตือนอีกครั้งใน 1 ชม.'; say('เลื่อนไม่สำเร็จ: ' + ((r && r.error) || 'เน็ต?')); }
  }
  async function fbAct_(act, btn) {
    const it = FB.items.filter(x => x.id === FB.cur)[0]; if (!it) return;
    if (act === 'hold') {
      const box = btn.parentNode, now = Date.now(), d0 = fbYmd_(now), d1 = fbYmd_(now + 86400000);
      box.innerHTML = '<span style="align-self:center">ลูกค้านัดโอนวันไหน?</span><button type="button" class="p" data-fbr="' + d0 + '">วันนี้ (' + d0.slice(8) + ')</button><button type="button" class="p" data-fbr="' + d1 + '">พรุ่งนี้ (' + d1.slice(8) + ')</button><button type="button" data-fb="redraw">ยกเลิก</button>';
      return;
    }
    if (act === 'cfRelease' && !confirm('ปล่อยคิว "' + ((it.data || {}).customer || it.title) + '" ?\nงานจะถูกลบออกจากปฏิทิน (ย้อนกลับไม่ได้)')) return;
    if (act === 'cfConfirm' && !confirm('คอนเฟิร์มคิว "' + ((it.data || {}).customer || it.title) + '" ?\n(ลูกค้าโอนมัดจำแล้ว)')) return;
    fbDoAct_(act, null, btn);
  }
  function fbHoldGo_(date) { fbDoAct_('cfHold', date, null); }
  async function fbDoAct_(act, date, btn) {
    const box = document.querySelector('#fbPanel .fbA'); if (box) box.querySelectorAll('button').forEach(b => { b.disabled = true; });
    if (btn) btn.textContent = 'กำลังบันทึก…';
    const body = { action: 'pk_followAct', followId: FB.cur, act: act, requestId: rid() };
    if (date) body.date = date;
    let r; try { r = await call(body); } catch (e) { r = null; }
    if (!r) { try { r = await call(body); } catch (e) { r = { ok: false, error: 'เชื่อมต่อไม่ได้' }; } }   // เน็ตหลุด → ลองซ้ำด้วย requestId เดิม (server ไม่ทำซ้ำ)
    if (r && r.ok) {
      say(act === 'cfConfirm' ? '✅ คอนเฟิร์มคิวแล้ว' : act === 'cfRelease' ? '🗑 ปล่อยคิวแล้ว' : '⏳ ล็อกไว้ก่อนแล้ว');
      const id = FB.cur; await fbLoad_(); fbThread_(id);
    } else { say('ไม่สำเร็จ: ' + ((r && r.error) || 'เน็ต?')); await fbLoad_(); fbRender_(); }
  }

  // ── โหลด / ดึงใหม่ ──
  async function fbLoad_() {
    const r = await fbRead_('/follow-list', 'pk_followList', {});
    if (!r || !r.ok) return false;
    FB.items = r.items || []; FB.counts = r.counts || { need: 0 }; FB.tick = r.tick || null; FB.loaded = true;
    fbBadge_(); if (FB.open && !FB.cur) fbRender_();
    return true;
  }
  async function fbBoot() {
    if (!CURRENT_USER || ['manager', 'office', 'sales', 'tech', 'prod'].indexOf(CURRENT_USER.role) < 0) return;
    if (FB.user && FB.user !== CURRENT_USER.username) { fbClose_(); FB.items = []; FB.msgs = {}; FB.pend = {}; FB.cur = ''; FB.loaded = false; }
    FB.user = CURRENT_USER.username;
    fbCss_(); fbIcon_(); fbPanel_();
    if (CURRENT_USER.role === 'manager' && ls(K('ensure')) !== fbYmd_(Date.now())) {   // ติดตั้งตัวตรวจวันละครั้ง (ไม่รอ)
      call({ action: 'pk_followEnsure' }).then(r => { if (r && r.ok) ls(K('ensure'), fbYmd_(Date.now())); }).catch(() => {});
    }
    const okLoad = await fbLoad_();
    const today = fbYmd_(Date.now());
    if (okLoad && fbShouldAutoOpen_(FB.counts, ls(K('hidden')) === '1', ls(K('auto')), today)) { ls(K('auto'), today); fbOpen_(); }
    if (FB.timer) clearInterval(FB.timer);
    FB.timer = setInterval(() => { if (document.hidden) return; fbLoad_().then(() => { if (FB.open && FB.cur && FB.cur !== '__new_chat__') fbThread_(FB.cur); }); }, 60000);
  }
  window.fbBoot = fbBoot;
})();
