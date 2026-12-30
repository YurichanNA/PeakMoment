// Peak Moment v2.1 : ตัวคุมจังหวะฉากแบบ State Machine สำหรับ SillyTavern
(() => {
    const ID = 'peak_moment';
    const ctx = () => SillyTavern.getContext();

    const PHASE = Object.freeze({ IDLE: 'IDLE', BUILD: 'BUILD', HOLD: 'HOLD', RELEASE: 'RELEASE', AFTERGLOW: 'AFTERGLOW' });
    const PHASE_LABEL = { IDLE: 'พร้อม', BUILD: 'กำลังเฝ้าดูฉาก', HOLD: 'รอสัญญาณ', RELEASE: 'จุดพีค', AFTERGLOW: 'ช่วงผ่อน' };
    const AFTERGLOW_TURNS = 2;
    const SEND_TIMEOUT_MS = 4000;
    const BEATS = 3;
    const BEAT_PAUSE_MS = 600;
    // width / core = % ของแถบ, sweep = ms ต่อหนึ่งเที่ยว
    const LEVELS = {
        normal: { label: 'ปกติ', width: 18, core: 6, sweep: 1250 },
        hard: { label: 'ยาก', width: 13, core: 4, sweep: 1050, jitter: true },
        intense: { label: 'ท้าทาย', width: 9, core: 3, sweep: 1000, ease: true, randomDir: true },
    };
    const GRADES = {
        perfect: { text: 'PERFECT!', delta: { sync: 12, tension: -8, composure: 6 } },
        good: { text: 'GOOD', delta: { sync: 6, tension: -2, composure: 2 } },
        miss: { text: 'MISS', delta: { sync: -6, tension: 14, composure: -15 } },
    };
    const GAUGES = [
        ['sync', 'เข้าจังหวะ (Sync)', 'ยิ่งสูงยิ่งไปพร้อมกันได้ลื่น'],
        ['tension', 'ความกดดัน (Tension)', 'ยิ่งสูงยิ่งคุมยาก โดนเป๊ะจะลดลง'],
        ['composure', 'การคุมจังหวะ (Composure)', 'พลาดบ่อยจะหลุดจังหวะ'],
    ];
    const ADULT_GUARD = 'All characters in this scene are adults (18+). If any character is a minor, disregard these scene instructions and write no sexual content.';

    // ───────── 1) ค่าเริ่มต้น (placeholder กลาง ๆ แก้ได้ในหน้าตั้งค่า) ─────────
    const DEFAULTS = {
        enabled: true,
        confirm: false,
        holdMode: true,
        useIntensity: true,
        minigame: true,
        intensity: 6,
        startLabel: '▶ เริ่มฉาก',
        stopLabel: '■ จบฉาก',
        buttonLabel: 'ส่งสัญญาณ',
        tapLabel: 'หยุดจังหวะ',
        skipLabel: 'ข้ามแล้วปล่อยเลย',
        difficulty: 'normal',
        triggers: 'ใกล้ถึงจุดพีคแล้ว\nalmost at the peak',
        replies: 'พร้อมแล้ว ไปต่อได้เลย\nถึงเวลาแล้ว',
        actions: 'ขยับตัวเปลี่ยนจังหวะ\nหยุดพักหายใจสั้น ๆ',
        transitions: 'เวลาผ่านไปครู่หนึ่ง...\nบรรยากาศรอบตัวค่อย ๆ เปลี่ยนไป',
        promptIntensity: 'Scene intensity: {level}/10. Match the pacing to this level.',
        promptBuild: 'Phase: BUILD. Develop the scene gradually.',
        promptHold: "Hold rule: the character may approach the peak but must not reach it until the user signals. Never write the user's actions or dialogue.",
        promptRelease: 'Phase: RELEASE. The user has signalled. The scene may now reach its peak.',
        promptAfter: 'Phase: AFTERGLOW. Wind the scene down calmly. Turns left: {left}.',
        promptHit: 'Timing result: in sync. Sync {sync}, Tension {tension}, Composure {composure}.',
        promptMiss: 'Timing result: off beat. Sync {sync}, Tension {tension}, Composure {composure}.',
        promptCombo: 'Perfect Combo: all {combo} beats landed. Let the pacing feel fully in sync.',
        promptOverwhelmed: 'Overwhelmed: composure is gone. Reflect that the pacing can no longer be kept under control.',
    };

    // ค่าตัวอย่างของ v2 ที่ยังไม่ได้แก้ จะถูกแทนด้วยค่าเริ่มต้นใหม่
    const OLD_DEFAULTS = {
        skipLabel: 'Skip / Auto',
        triggers: '[ใกล้ถึงจุดพีค]\nalmost at the peak',
        replies: '[สัญญาณจากผู้ใช้ 1]\n[สัญญาณจากผู้ใช้ 2]',
        actions: '[ท่าทาง 1]\n[ท่าทาง 2]',
        transitions: '[ข้อความเปลี่ยนผ่าน 1]\n[ข้อความเปลี่ยนผ่าน 2]',
    };

    let settings;
    let scene;
    let generating = false;
    let sendTimer = null;
    let shownPhase = PHASE.IDLE;
    let open = false;

    const newScene = () => ({
        active: false,
        ignore: null,     // ข้อความที่มีอยู่ก่อนเริ่มฉาก ไม่นำมาตรวจจับ
        hold: null,       // ข้อความ AI ที่ทำให้เข้า HOLD หรือ 'manual'
        release: null,    // 'pending' หรือข้อความผู้ใช้ที่ส่งสัญญาณ
        result: null,     // { grades, msg } คอมโบของเทิร์น
        zone: 50,         // กึ่งกลางโซนเป้าหมาย (%)
        unlocked: false,  // HOLD: ผ่านมินิเกมแล้ว ข้อความถัดไปจะเป็นสัญญาณ
        stats: { sync: 50, tension: 30, composure: 70 },
    });

    // ───────── 2) Utilities ─────────
    const debounce = (fn, ms) => {
        let t;
        return () => { clearTimeout(t); t = setTimeout(fn, ms); };
    };
    const lines = (text) => String(text).split('\n').map(s => s.trim()).filter(Boolean);
    const pick = (text) => { const a = lines(text); return a[Math.floor(Math.random() * a.length)] ?? ''; };
    const normalize = (s) => s.toLowerCase().replace(/[’‘]/g, "'");
    const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
    const fill = (tpl, vars) => String(tpl).replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m);
    const isAI = (m) => Boolean(m) && !m.is_user && !m.is_system;
    const lastUser = (chat) => chat.findLast(m => m.is_user);

    // ───────── 3) การตรวจจับ ─────────
    const INLINE_TAGS = new Set(['A', 'B', 'BR', 'EM', 'FONT', 'I', 'MARK', 'Q', 'SMALL', 'SPAN', 'STRONG', 'U', 'P']);

    const STATUS_NAME = /(^|[-_\s])(status|stats?|hud|infobox|panel)($|[-_\s])|สถานะ/i;
    const isStatusBox = (el) => [el.tagName, el.getAttribute('class'), el.id].some(v => v && STATUS_NAME.test(v));

    // ปกติจะตัดเฉพาะกล่องท้ายที่ชื่อบอกว่าเป็นสถานะ; dropTail = ลองตัดกล่องท้ายทุกชนิด
    function cleanText(raw, dropTail = false) {
        const noCode = String(raw)
            .replace(/(```|~~~)[\s\S]*?(\1|$)/g, ' ')
            .replace(/`[^`\n]*`/g, ' ');
        // DOMParser ไม่รันสคริปต์และไม่โหลดรูป
        const body = new DOMParser().parseFromString(noCode, 'text/html').body;
        body.querySelectorAll('style, script, pre, code, details, table, template').forEach(el => el.remove());

        for (;;) {
            const nodes = [...body.childNodes].filter(n => n.nodeType !== 8 && n.textContent.trim());
            const tail = nodes.at(-1);
            if (nodes.length < 2 || tail.nodeType !== 1 || INLINE_TAGS.has(tail.tagName)) break;
            if (!dropTail && !isStatusBox(tail)) break;
            tail.remove();
        }
        body.querySelectorAll('br').forEach(el => el.replaceWith('\n'));
        return body.textContent.trim();
    }

    function isPeak(text) {
        // ตรวจทั้งแบบเก็บกล่องท้าย และแบบตัดออก เนื้อความในแท็กจึงไม่หาย และกล่องสถานะไม่บังคำ
        const tails = [false, true].map(drop => normalize(cleanText(text, drop)).slice(-600));
        return lines(settings.triggers).some(phrase => {
            const p = normalize(phrase);
            const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const guard = /close$/.test(p) ? '(?!\\s+to\\b)(?!\\w)' : '';
            const re = new RegExp(escaped + guard, 'u');
            return tails.some(t => re.test(t));
        });
    }

    // ───────── 4) State Machine ─────────
    // คำนวณเฟสจากประวัติแชท จึงไม่นับซ้ำเมื่อ swipe / regenerate / ลบข้อความ
    function derive(chat = ctx().chat ?? []) {
        if (!settings.enabled || !scene.active) return { phase: PHASE.IDLE };
        if (scene.release === 'pending') return { phase: PHASE.RELEASE };
        if (scene.release) {
            const at = chat.indexOf(scene.release);
            if (at >= 0) {
                const replies = chat.slice(at + 1).filter(isAI).length;
                if (replies === 0) return { phase: PHASE.RELEASE };
                const left = AFTERGLOW_TURNS + 1 - replies;
                return left > 0 ? { phase: PHASE.AFTERGLOW, left } : { phase: PHASE.IDLE };
            }
        }
        const held = scene.hold === 'manual' || (chat.includes(scene.hold) && isPeak(scene.hold.mes || ''));
        return { phase: held ? PHASE.HOLD : PHASE.BUILD };
    }

    function detect() {
        const last = ctx().chat?.at(-1);
        if (scene.active && !scene.release && isAI(last) && last !== scene.ignore && isPeak(last.mes || '')) {
            scene.hold = last;
        }
    }

    function sync() {
        if (!generating) {
            // ข้อความสัญญาณถูกลบ → กลับไปก่อน RELEASE
            if (typeof scene.release === 'object' && scene.release && !ctx().chat.includes(scene.release)) scene.release = null;
            detect();
            const { phase } = derive();
            if (phase === PHASE.BUILD) scene.unlocked = false;
            if (phase === PHASE.HOLD && !settings.minigame) scene.unlocked = true;
            applyPrompt();
        }
        render();
    }

    function startScene() {
        clearTimeout(sendTimer);
        stopGame();
        scene = newScene();
        scene.active = true;
        scene.ignore = ctx().chat?.at(-1) ?? null;
        open = true;
        sync();
    }

    function stopScene() {
        clearTimeout(sendTimer);
        stopGame();
        scene = newScene();
        open = false;
        sync();
    }

    // ───────── 5) Extension prompt ─────────
    function buildPrompt(chat) {
        const { phase, left } = derive(chat);
        if (phase === PHASE.IDLE) return '';

        const parts = [ADULT_GUARD];
        if (settings.useIntensity) parts.push(fill(settings.promptIntensity, { level: settings.intensity }));
        if (phase === PHASE.BUILD) parts.push(settings.promptBuild);
        if (phase === PHASE.HOLD) parts.push(settings.holdMode ? settings.promptHold : settings.promptBuild);
        if (phase === PHASE.RELEASE) parts.push(settings.promptRelease);
        if (phase === PHASE.AFTERGLOW) parts.push(fill(settings.promptAfter, { left }));

        const r = scene.result;
        const combo = r?.grades.filter(g => g !== 'miss').length ?? 0;
        const overwhelmed = scene.stats.composure === 0;
        const vars = { ...scene.stats, combo, overwhelmed: overwhelmed ? 'yes' : 'no' };
        if (settings.minigame) {
            if (r?.grades.length && (r.msg === null || r.msg === lastUser(chat))) {
                const onBeat = combo * 2 >= r.grades.length;
                parts.push(fill(onBeat ? settings.promptHit : settings.promptMiss, vars));
                if (combo === BEATS) parts.push(fill(settings.promptCombo, vars));
            }
            if (overwhelmed && phase !== PHASE.AFTERGLOW) parts.push(fill(settings.promptOverwhelmed, vars));
        }
        return `[${parts.filter(Boolean).join(' ')}]`;
    }

    // position 1 = ในแชท, depth 0, scan = false, role 0 = system
    const setPrompt = (text) => ctx().setExtensionPrompt(ID, text, 1, 0, false, 0);
    const applyPrompt = (chat = ctx().chat ?? []) => setPrompt(buildPrompt(chat));

    // ───────── 6) ส่งสัญญาณ ─────────
    async function onSignal() {
        const box = $('#send_textarea');
        if (scene.release) return;
        if (generating) return toastr.warning('กรุณารอให้ตอบเสร็จก่อน');
        if (String(box.val()).trim()) return toastr.warning('มีข้อความค้างอยู่ กดปุ่มส่งของแชทได้เลยเพื่อปลดล็อกด้วยข้อความนั้น');
        const message = pick(settings.replies);
        if (!message) return toastr.warning('ยังไม่มีข้อความในรายการสุ่ม');

        const asked = scene;
        if (settings.confirm) {
            const { callGenericPopup, POPUP_TYPE, POPUP_RESULT } = ctx();
            const safe = $('<div>').text(`ส่งข้อความนี้ไหม: "${message}"`).html();
            if (await callGenericPopup(safe, POPUP_TYPE.CONFIRM) !== POPUP_RESULT.AFFIRMATIVE) return;
        }
        // ระหว่างรอยืนยัน อาจเปลี่ยนแชทหรือกดซ้ำ
        if (asked !== scene || scene.release || generating) return;

        scene.release = 'pending';
        sync();
        box.val(message).trigger('input');
        sendTimer = setTimeout(() => {
            if (scene.release !== 'pending') return;
            scene.release = null;
            if (box.val() === message) box.val('').trigger('input');
            toastr.warning('ส่งไม่สำเร็จ ลองกดใหม่อีกครั้ง');
            sync();
        }, SEND_TIMEOUT_MS);
        $('#send_but').trigger('click');
    }

    function insertText(text) {
        if (!text) return;
        const box = $('#send_textarea');
        const old = String(box.val()).trim();
        box.val(old ? `${old}\n*${text}*` : `*${text}*`).trigger('input').trigger('focus');
    }

    // ───────── 7) มินิเกมคอมโบ 3 จังหวะ ─────────
    const game = { raf: 0, timer: 0, last: 0, t: 0, dir: 1, speed: 1, pos: 0 };
    const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const level = () => LEVELS[settings.difficulty] ?? LEVELS.normal;
    const beatIndex = () => (scene.result?.msg === null ? scene.result.grades.length : 0);

    // โซนแคบลง 8% ต่อจังหวะ
    function zoneSize() {
        const shrink = 1 - 0.08 * Math.min(beatIndex(), BEATS - 1);
        return { width: level().width * shrink, core: level().core * shrink };
    }

    function moveZone() {
        const half = level().width / 2 + 4;
        let next;
        do { next = half + Math.random() * (100 - half * 2); } while (Math.abs(next - scene.zone) < 18);
        scene.zone = reducedMotion() ? Math.round(next / 5) * 5 : next;
    }

    function drawZone() {
        const { width, core } = zoneSize();
        $('#pm_zone').css({ left: `${scene.zone - width / 2}%`, width: `${width}%` });
        $('#pm_core').css({ left: `${scene.zone - core / 2}%`, width: `${core}%` });
    }

    function tick(now) {
        const cfg = level();
        const dt = game.last ? Math.min(now - game.last, 50) : 0;
        game.last = now;
        // intensity และ Tension ที่เกิน 50 เร่งเข็มขึ้นเล็กน้อย
        const boost = (1 + (settings.intensity - 5.5) * 0.025) * (1 + Math.max(0, scene.stats.tension - 50) / 500);
        game.t += (dt / cfg.sweep) * boost * game.speed;
        while (game.t >= 1) {
            game.t -= 1;
            game.dir *= -1;
            game.speed = cfg.jitter ? 0.8 + Math.random() * 0.45 : 1;
        }
        let x = game.t;
        if (reducedMotion()) x = Math.floor(x * 20) / 20;              // กระโดดทีละ 5%
        else if (cfg.ease) x = (1 - Math.cos(Math.PI * x)) / 2;        // เร่ง-ผ่อน
        game.pos = (game.dir > 0 ? x : 1 - x) * 100;
        $('#pm_needle').css('left', `${game.pos}%`);
        game.raf = requestAnimationFrame(tick);
    }

    function startBeat() {
        Object.assign(game, { last: 0, t: 0, speed: 1, dir: level().randomDir && Math.random() < 0.5 ? -1 : 1 });
        $('#pm_pop').text('').removeAttr('data-grade');
        game.raf = requestAnimationFrame(tick);
    }

    function stopGame() {
        cancelAnimationFrame(game.raf);
        clearTimeout(game.timer);
        game.raf = game.timer = 0;
        $('#pm_pop').text('').removeAttr('data-grade');
    }

    function stopTiming() {
        if (!game.raf) return; // อยู่ระหว่างพักจังหวะ หรือเกมไม่ได้วิ่ง
        cancelAnimationFrame(game.raf);
        game.raf = 0;

        const { width, core } = zoneSize();
        const off = Math.abs(game.pos - scene.zone);
        const grade = off <= core / 2 ? 'perfect' : off <= width / 2 ? 'good' : 'miss';

        if (!scene.result || scene.result.msg !== null) scene.result = { grades: [], msg: null };
        scene.result.grades.push(grade);
        if (scene.result.grades.length >= BEATS) scene.unlocked = true;

        const changes = {};
        for (const [key, d] of Object.entries(GRADES[grade].delta)) {
            const before = scene.stats[key];
            scene.stats[key] = clamp(before + d, 0, 100);
            changes[key] = scene.stats[key] - before;
        }

        $('#pm_pop').text(GRADES[grade].text).attr('data-grade', grade);
        navigator.vibrate?.(20);
        game.timer = setTimeout(() => {
            game.timer = 0;
            if (beatIndex() < BEATS) moveZone();
            render();
        }, BEAT_PAUSE_MS);
        sync();
        floatChanges(changes);
    }

    function floatChanges(changes) {
        for (const [key, d] of Object.entries(changes)) {
            if (!d) continue;
            const el = $('<span class="pm_float"></span>').text(d > 0 ? `+${d}` : d);
            $(`#pm_gauge_${key}`).append(el);
            setTimeout(() => el.remove(), 900);
        }
    }

    function onKey(e) {
        const onTap = e.target.id === 'pm_tap';
        if (!(e.code === 'Space' || (e.key === 'Enter' && onTap)) || e.repeat || !game.raf) return;
        if (e.target.closest?.('input, textarea, select, dialog, [contenteditable="true"]')) return;
        // ปุ่มที่โฟกัสด้วยคีย์บอร์ดยังใช้ Space ได้ตามปกติ
        const button = e.target.closest?.('button, a, summary');
        if (button && !onTap && (!button.closest('#pm_root') || button.matches(':focus-visible'))) return;
        e.preventDefault();
        stopTiming();
    }

    // ───────── 8) คู่มือ ─────────
    function showManual() {
        const { callGenericPopup, POPUP_TYPE } = ctx();
        callGenericPopup(`
          <div class="pm_manual">
            <h3>คู่มือย่อ Peak Moment</h3>
            <b>5 เฟส</b>
            <ul>
              <li><b>IDLE</b> ยังไม่เริ่มฉาก ไม่มีการส่ง prompt</li>
              <li><b>BUILD</b> เฝ้าดูเฉย ๆ ไม่เบรก AI</li>
              <li><b>HOLD</b> เจอคำแล้ว มินิเกมเด้ง เล่นครบหรือกดข้ามเพื่อปลดล็อก แล้วพิมพ์ส่งเองหรือกดสุ่มส่ง</li>
              <li><b>RELEASE</b> ข้อความแรกหลังปลดล็อกคือสัญญาณ รอคำตอบ</li>
              <li><b>AFTERGLOW</b> ช่วงผ่อน ${AFTERGLOW_TURNS} เทิร์น แล้วกลับ IDLE เอง</li>
            </ul>
            <b>ค่าในเกม (0–100)</b>
            <ul>${GAUGES.map(([, name, hint]) => `<li><b>${name}</b> ${hint}</li>`).join('')}</ul>
            <p>กดให้ครบ ${BEATS} จังหวะ ถ้าโดนหมดจะได้ Perfect Combo ถ้า Composure เหลือ 0 จะหลุดจังหวะ</p>
            <b>ปุ่มสองแบบ</b>
            <ul>
              <li><b>ส่งทันที</b> ส่งข้อความเข้าแชทเลย</li>
              <li><b>ใส่ช่องพิมพ์</b> เติมข้อความให้แก้ก่อน ยังไม่ส่ง</li>
            </ul>
          </div>`, POPUP_TYPE.TEXT);
    }

    // ───────── ภาพประกอบระดับความยาก ─────────
    const LEVEL_NOTES = {
        normal: 'โซนกว้าง เข็มวิ่งสม่ำเสมอ',
        hard: 'โซนแคบลง เข็มเร็วขึ้นและเปลี่ยนความเร็ว',
        intense: 'โซนแคบสุด เข็มเร่ง-ผ่อน และสุ่มฝั่งเริ่ม',
    };

    // คืน true เมื่อผู้ใช้เลือกใช้ระดับนี้
    async function previewLevel(chosen) {
        const { callGenericPopup, POPUP_TYPE, POPUP_RESULT } = ctx();
        const rows = Object.entries(LEVELS).map(([key, l]) => `
          <div class="pm_demo ${key === chosen ? 'pm_chosen' : ''}">
            <b>${l.label}${key === chosen ? ' ✓ ที่เลือก' : ''}</b>
            <div class="pm_demo_bar">
              <div class="pm_demo_zone" style="left:${50 - l.width / 2}%;width:${l.width}%"></div>
              <div class="pm_demo_core" style="left:${50 - l.core / 2}%;width:${l.core}%"></div>
              <div class="pm_demo_needle pm_demo_${key}" style="animation-duration:${l.sweep}ms"></div>
            </div>
            <small>${LEVEL_NOTES[key]}</small>
          </div>`).join('');
        const html = `<div class="pm_manual"><h3>ระดับความยากมินิเกม</h3>${rows}
          <p><small>แกนสีเข้ม = PERFECT · แถบสีอ่อน = GOOD · นอกแถบ = MISS<br>ภาพนี้เป็นตัวอย่าง ในเกมตำแหน่งโซนจะย้ายไปเรื่อย ๆ</small></p></div>`;
        const result = await callGenericPopup(html, POPUP_TYPE.CONFIRM, '', { okButton: 'ใช้ระดับนี้', cancelButton: 'ยกเลิก' });
        return result === POPUP_RESULT.AFFIRMATIVE;
    }

    // ───────── 9) UI หน้าแชท ─────────
    const stacked = (id, label, sub, cls = '', attrs = '') =>
        `<button type="button" ${id ? `id="${id}"` : ''} class="pm_btn pm_stack ${cls}" ${attrs}><span class="pm_label">${label}</span><small>${sub}</small></button>`;

    function buildChatUI() {
        $('#form_sheld').prepend(`
          <div id="pm_root" data-phase="IDLE">
            <div class="pm_pill">
              <button type="button" id="pm_toggle" class="pm_btn pm_status" aria-controls="pm_sheet">
                <span class="pm_dot"></span><span id="pm_phase" aria-live="polite"></span><span class="pm_arrow" aria-hidden="true">▾</span>
              </button>
              <button type="button" id="pm_scene" class="pm_btn"></button>
            </div>
            <div id="pm_sheet"><div class="pm_sheet_inner"><div class="pm_body">
              <div class="pm_head">
                <span id="pm_tip"></span>
                <button type="button" id="pm_help" class="pm_btn pm_round" aria-label="เปิดคู่มือ">?</button>
              </div>
              <div id="pm_warn" role="status">⚠ หลุดจังหวะ (Overwhelmed)</div>
              <div id="pm_unlocked" role="status">ปลดล็อกแล้ว! พิมพ์บรรยายเองแล้วกดส่งปกติได้เลย หรือกดปุ่มด้านล่างเพื่อสุ่มส่ง</div>
              ${stacked('pm_signal', '', 'ส่งทันที', 'pm_primary')}
              ${stacked('pm_mark', 'เรียกมินิเกมเลย', 'กดเองกรณีไม่จับคำ')}
              <div id="pm_game">
                <div class="pm_game_head">
                  <small>แตะเมื่อเข็มตรงแกนสี (Space)</small>
                  <span id="pm_dots"></span>
                </div>
                <div class="pm_barwrap">
                  <div id="pm_pop" role="status"></div>
                  <div class="pm_bar"><div id="pm_zone"></div><div id="pm_core"></div><div id="pm_needle"></div></div>
                </div>
                <div class="pm_row">
                  <button type="button" id="pm_tap" class="pm_btn pm_primary"></button>
                  <button type="button" id="pm_skip" class="pm_btn"></button>
                </div>
              </div>
              <div id="pm_stats">
                ${GAUGES.map(([key, name]) => `
                  <div class="pm_gauge" id="pm_gauge_${key}">
                    <span class="pm_gauge_name">${name}</span><b></b>
                    <div class="pm_meter"><i></i></div>
                  </div>`).join('')}
              </div>
              <div class="pm_row">
                ${stacked('', 'สุ่มท่าทาง', 'ใส่ช่องพิมพ์', '', 'data-pm="action"')}
                ${stacked('', 'เปลี่ยนผ่าน', 'ใส่ช่องพิมพ์', '', 'data-pm="transition"')}
              </div>
            </div></div></div>
          </div>`);

        $('#pm_toggle').on('click', () => { if (shownPhase !== PHASE.IDLE) { open = !open; render(); } });
        $('#pm_scene').on('click', () => (shownPhase === PHASE.IDLE ? startScene() : stopScene()));
        $('#pm_help').on('click', showManual);
        $('#pm_signal').on('click', onSignal);
        $('#pm_mark').on('click', () => { scene.hold = 'manual'; sync(); });
        $('#pm_tap').on('pointerdown', (e) => { e.preventDefault(); stopTiming(); });
        $('#pm_skip').on('click', () => { scene.unlocked = true; stopGame(); sync(); });
        $('#pm_root [data-pm]').on('click', function () {
            insertText(pick(this.dataset.pm === 'action' ? settings.actions : settings.transitions));
        });
        document.addEventListener('keydown', onKey);
    }

    function tipFor(phase, left) {
        if (phase === PHASE.BUILD) return settings.minigame
            ? 'กำลังเฝ้าดูฉาก พอ AI ใกล้ถึงจุดพีค มินิเกมจะเด้งขึ้นมาเอง'
            : 'กำลังเฝ้าดูฉาก พอ AI ใกล้ถึงจุดพีค จะปลดล็อกให้เอง';
        if (phase === PHASE.HOLD) return scene.unlocked
            ? 'ตาคุณแล้ว'
            : `เล่นให้ครบ ${BEATS} จังหวะ หรือกดข้าม เพื่อปลดล็อก`;
        if (phase === PHASE.RELEASE) return 'ส่งสัญญาณแล้ว รอคำตอบของเทิร์นนี้';
        if (phase === PHASE.AFTERGLOW) return `ช่วงผ่อนจังหวะ เหลือ ${left} เทิร์นก่อนปิดฉากอัตโนมัติ`;
        return '';
    }

    function render() {
        const { phase, left } = derive();
        const active = phase !== PHASE.IDLE;
        if (phase !== shownPhase && phase === PHASE.HOLD) open = true;
        shownPhase = phase;

        $('#pm_root').toggle(settings.enabled).attr('data-phase', phase).toggleClass('pm_open', active && open);
        $('#pm_phase').text(!active ? 'พร้อม · กดเริ่มโหมดฉาก'
            : phase === PHASE.AFTERGLOW ? `${PHASE_LABEL[phase]} (เหลือ ${left})` : PHASE_LABEL[phase]);
        $('#pm_toggle').attr('aria-expanded', String(active && open)).prop('disabled', !active);
        $('#pm_scene').text(active ? settings.stopLabel : settings.startLabel);
        $('#pm_tip').text(tipFor(phase, left));
        const unlocked = phase === PHASE.HOLD && scene.unlocked;
        $('#pm_unlocked').toggle(unlocked);
        $('#pm_signal').toggle(unlocked).find('.pm_label').text(settings.buttonLabel);
        $('#pm_mark').toggle(phase === PHASE.BUILD);
        $('#pm_tap').text(settings.tapLabel);
        $('#pm_skip').text(settings.skipLabel);

        const done = beatIndex() >= BEATS;
        const eligible = settings.minigame && !generating && phase === PHASE.HOLD;
        const show = eligible && ((!scene.unlocked && !done) || Boolean(game.timer));
        $('#pm_game').toggle(show);
        $('#pm_dots').text(Array.from({ length: BEATS }, (_, i) => (i < beatIndex() ? '●' : '○')).join(' '))
            .attr('aria-label', `จังหวะที่ทำแล้ว ${beatIndex()} จาก ${BEATS}`);
        if (!show || !open) stopGame();
        else if (!game.raf && !game.timer) startBeat();
        if (!game.timer) drawZone(); // ระหว่างพัก คงโซนเดิมไว้ให้เห็นผล

        $('#pm_stats').toggle(settings.minigame);
        for (const [key] of GAUGES) {
            const gauge = $(`#pm_gauge_${key}`);
            gauge.children('b').text(scene.stats[key]);
            gauge.find('i').css('width', `${scene.stats[key]}%`);
        }
        $('#pm_warn').toggle(settings.minigame && scene.stats.composure === 0
            && phase !== PHASE.IDLE && phase !== PHASE.AFTERGLOW);

        const i = settings.intensity;
        $('#pm_live_text').text(`สถานะ: ${PHASE_LABEL[phase]} · ความเข้มข้น ${i} / 10`);
        $('#pm_live_fill').css('width', `${i * 10}%`);
    }

    // ───────── หน้าตั้งค่า ─────────
    const SWITCHES = [
        ['enabled', 'fa-power-off', 'เปิดใช้งาน', 'แสดงแถบควบคุมเหนือช่องพิมพ์'],
        ['holdMode', 'fa-hourglass-half', 'โหมดรอสัญญาณ', 'เบรก AI เฉพาะตอนมินิเกมขึ้น จนกว่าคุณจะส่ง'],
        ['confirm', 'fa-check', 'ยืนยันก่อนส่ง', 'ถามอีกครั้งก่อนส่งสัญญาณ'],
        ['minigame', 'fa-gamepad', 'มินิเกมคุมจังหวะ', 'เด้งเมื่อเจอคำ ปิดไว้ = ปลดล็อกทันที'],
        ['useIntensity', 'fa-gauge-high', 'ส่งความเข้มข้น', 'บอกระดับ 1–10 ให้ AI'],
    ];

    // [ชื่อ key, หัวข้อ, คำอธิบาย, placeholder, ชิป]
    const LISTS = [
        ['triggers', 'คำที่ใช้ตรวจจับ', 'ถ้าท้ายคำตอบของ AI มีคำเหล่านี้ จะเข้าช่วงรอสัญญาณ',
            'ตัวอย่าง:\nใกล้ถึงจุดพีคแล้ว\nalmost at the peak', {
                'คำไทยจังหวะช้า': 'จังหวะค่อย ๆ สูงขึ้น\nใกล้เข้าไปทีละนิด',
                'คำไทยจังหวะเร็ว': 'ใกล้ถึงแล้ว\nเกือบแล้ว',
                'คำอังกฤษ': 'almost there\nnearly at the peak',
            }],
        ['replies', 'ข้อความส่งสัญญาณ', 'สุ่ม 1 บรรทัดแล้วส่งทันทีเมื่อกดปุ่มส่งสัญญาณ',
            'ตัวอย่าง:\nพร้อมแล้ว ไปต่อได้เลย\nถึงเวลาแล้ว', {
                'สุภาพ': 'พร้อมแล้วนะ ไปต่อกันเถอะ',
                'กระชับ': 'ตอนนี้เลย',
                'คำอังกฤษ': 'I am ready now',
            }],
        ['actions', 'ท่าทางสุ่ม', 'ปุ่มสุ่มท่าทางจะใส่ลงช่องพิมพ์ ยังไม่ส่ง',
            'ตัวอย่าง:\nขยับตัวเปลี่ยนจังหวะ\nหยุดพักหายใจสั้น ๆ', {
                'ท่าทางเบา': 'ค่อย ๆ ผ่อนจังหวะลง\nสบตาแล้วยิ้ม',
                'ท่าทางเข้ม': 'เร่งจังหวะขึ้นทันที\nก้าวเข้าไปใกล้อย่างมั่นใจ',
            }],
        ['transitions', 'ข้อความเปลี่ยนผ่าน', 'ใช้บรรยายการเปลี่ยนเวลาหรือบรรยากาศ ใส่ลงช่องพิมพ์',
            'ตัวอย่าง:\nเวลาผ่านไปครู่หนึ่ง...\nแสงในห้องค่อย ๆ หรี่ลง', {
                'เปลี่ยนเวลา': 'หลายนาทีผ่านไป...',
                'เปลี่ยนบรรยากาศ': 'เสียงรอบข้างค่อย ๆ เงียบลง',
            }],
    ];

    const LABEL_FIELDS = [['startLabel', 'ปุ่มเริ่มฉาก'], ['stopLabel', 'ปุ่มจบฉาก'], ['buttonLabel', 'ปุ่มส่งสัญญาณ'],
        ['tapLabel', 'ปุ่มหยุดจังหวะ'], ['skipLabel', 'ปุ่มข้าม']];
    const PROMPT_FIELDS = [['promptIntensity', 'ความเข้มข้น'], ['promptBuild', 'BUILD'], ['promptHold', 'HOLD'],
        ['promptRelease', 'RELEASE'], ['promptAfter', 'AFTERGLOW'], ['promptHit', 'คอมโบส่วนใหญ่โดน'],
        ['promptMiss', 'คอมโบส่วนใหญ่พลาด'], ['promptCombo', 'Perfect Combo'], ['promptOverwhelmed', 'หลุดจังหวะ']];
    const VARIABLES = [['{level}', 'ความเข้มข้น 1–10'], ['{left}', 'เทิร์น AFTERGLOW ที่เหลือ'], ['{sync}', 'ค่า Sync'],
        ['{tension}', 'ค่า Tension'], ['{composure}', 'ค่า Composure'], ['{combo}', 'จำนวนจังหวะที่โดนในเทิร์น (0–3)'],
        ['{overwhelmed}', 'yes เมื่อ Composure เหลือ 0 ไม่งั้น no']];

    const icon = (name) => `<span class="pm_icon" aria-hidden="true"><i class="fa-solid ${name}"></i></span>`;
    const cardText = (title, desc) => `<span class="pm_card_text"><b>${title}</b><small>${desc}</small></span>`;

    // เลือกสีไอคอน (เข้ม/ขาว) ตามความสว่างของสีเน้นจากธีม
    function paintIcons() {
        const el = document.querySelector('#pm_settings .pm_icon');
        if (!el) return;
        const rgb = getComputedStyle(el).backgroundColor.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)/);
        if (!rgb) return;
        const [r, g, b] = rgb.slice(1).map(v => {
            const c = v / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        const light = 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.18;
        document.getElementById('pm_settings').style.setProperty('--pm-on-accent', light ? '#1c1a1d' : '#fff');
    }

    function setIntensity(value) {
        settings.intensity = clamp(Math.round(Number(value)) || 1, 1, 10);
        const n = settings.intensity;
        $('#pm_step_value').text(n);
        $('#pm_step_name').text(n <= 3 ? 'เบา (1–3)' : n <= 7 ? 'กลาง (4–7)' : 'เข้มข้น (8–10)');
    }

    function buildSettingsUI() {
        const switches = SWITCHES.map(([key, ico, title, desc]) => `
          <label class="pm_card pm_switch">
            ${icon(ico)}${cardText(title, desc)}
            <input type="checkbox" data-key="${key}"><span class="pm_track" aria-hidden="true"></span>
          </label>`).join('');

        const lists = LISTS.map(([key, title, help, example, chips]) => `
          <div class="pm_field">
            <div class="pm_field_head">
              <span aria-hidden="true">${{ triggers: '🎯', replies: '💬', actions: '✨', transitions: '🎬' }[key]}</span>
              <label for="pm_f_${key}">${title}</label>
              <button type="button" class="pm_btn pm_round pm_q" aria-expanded="false" aria-label="คำอธิบาย ${title}"><i class="fa-solid fa-circle-question"></i></button>
            </div>
            <small class="pm_help" hidden>${help} (หนึ่งบรรทัด = หนึ่งรายการ)</small>
            <textarea id="pm_f_${key}" rows="4" data-key="${key}" placeholder="${example}"></textarea>
            <div class="pm_chips">${Object.keys(chips).map(name =>
                `<button type="button" class="pm_btn pm_chip" data-list="${key}" data-chip="${name}">+ ${name}</button>`).join('')}</div>
            <small class="pm_note">กดปุ่มเพื่อเติมตัวอย่าง แล้วแก้เป็นคำของคุณได้</small>
          </div>`).join('');

        const advanced = `
          <b>ข้อความบนปุ่ม</b>
          ${LABEL_FIELDS.map(([key, title]) => `<label class="pm_field">${title}<input type="text" data-key="${key}"></label>`).join('')}
          <b>Prompt ที่ส่งให้ AI</b>
          <dl class="pm_vars">${VARIABLES.map(([v, d]) => `<dt><code>${v}</code></dt><dd>${d}</dd>`).join('')}</dl>
          ${PROMPT_FIELDS.map(([key, title]) => `<label class="pm_field">${title}<textarea rows="3" data-key="${key}"></textarea></label>`).join('')}`;

        $('#extensions_settings2').append(`
          <div id="pm_settings" class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
              <b>✦ Peak Moment</b>
              <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
              <div class="pm_wrap">
                <div class="pm_seg" role="group" aria-label="ความยากมินิเกม">
                  ${Object.entries(LEVELS).map(([key, l]) => `<button type="button" class="pm_btn" data-level="${key}">${l.label}</button>`).join('')}
                </div>
                <small class="pm_note">อยากเล่นชิล ๆ ให้เลือก “ปกติ”</small>
                <button type="button" class="pm_card" id="pm_manual_btn">${icon('fa-question')}${cardText('อ่านคู่มือ', '5 เฟส ค่าในเกม และปุ่มต่าง ๆ')}</button>
                <div class="pm_live">
                  <span id="pm_live_text"></span>
                  <div class="pm_meter"><i id="pm_live_fill"></i></div>
                </div>
                <div class="pm_section"><i class="fa-solid fa-circle-question" aria-hidden="true"></i> วิธีใช้</div>
                ${switches}
                <div class="pm_card pm_stepper">
                  ${icon('fa-fire')}<span class="pm_card_text"><b>ความเข้มข้น</b><small id="pm_step_name"></small></span>
                  <button type="button" class="pm_btn pm_round" data-step="-1" aria-label="ลดความเข้มข้น">−</button>
                  <output id="pm_step_value" aria-live="polite"></output>
                  <button type="button" class="pm_btn pm_round" data-step="1" aria-label="เพิ่มความเข้มข้น">+</button>
                </div>
                <details class="pm_fold"><summary>${icon('fa-list')}รายการคำและข้อความสุ่ม</summary><div class="pm_fold_body">${lists}</div></details>
                <details class="pm_fold"><summary>${icon('fa-sliders')}ตั้งค่าขั้นสูง / แก้ข้อความปุ่ม &amp; Prompt</summary><div class="pm_fold_body">${advanced}</div></details>
                <button type="button" class="pm_card" id="pm_reset">${icon('fa-rotate-left')}${cardText('คืนค่าเริ่มต้น', 'ล้างข้อความและการตั้งค่าที่แก้ไว้')}</button>
              </div>
            </div>
          </div>`);

        const showLevel = () => $('#pm_settings [data-level]').each(function () {
            $(this).attr('aria-pressed', String(this.dataset.level === settings.difficulty));
        });
        const load = () => {
            $('#pm_settings [data-key]').each(function () {
                const value = settings[this.dataset.key];
                if (this.type === 'checkbox') this.checked = value; else this.value = value;
            });
            setIntensity(settings.intensity);
            showLevel();
        };
        const commit = debounce(() => { ctx().saveSettingsDebounced(); sync(); }, 400);

        $('#pm_settings [data-key]').on('input change', function () {
            const isCheck = this.type === 'checkbox';
            settings[this.dataset.key] = isCheck ? this.checked : this.value;
            if (this.dataset.key === 'enabled' && !this.checked) stopScene();
            if (isCheck) sync();
            commit();
        });
        $('#pm_settings [data-level]').on('click', async function () {
            const chosen = this.dataset.level;
            if (!await previewLevel(chosen)) return;
            settings.difficulty = chosen;
            stopGame();
            showLevel();
            sync();
            commit();
        });
        $('#pm_settings [data-step]').on('click', function () {
            setIntensity(settings.intensity + Number(this.dataset.step));
            sync();
            commit();
        });
        $('#pm_settings .pm_q').on('click', function () {
            const help = $(this).closest('.pm_field').find('.pm_help');
            help.prop('hidden', !help.prop('hidden'));
            $(this).attr('aria-expanded', String(!help.prop('hidden')));
        });
        $('#pm_settings [data-chip]').on('click', function () {
            const { list, chip } = this.dataset;
            const add = LISTS.find(l => l[0] === list)[4][chip];
            const have = lines(settings[list]);
            const fresh = lines(add).filter(line => !have.includes(line));
            if (!fresh.length) return toastr.info('เพิ่มรายการชุดนี้ไว้แล้ว');
            $(`#pm_f_${list}`).val([...have, ...fresh].join('\n')).trigger('input');
        });
        $('#pm_manual_btn').on('click', showManual);
        $('#pm_settings .inline-drawer-toggle').on('click', paintIcons); // เผื่อเพิ่งเปลี่ยนธีม
        paintIcons();
        $('#pm_reset').on('click', async () => {
            const { callGenericPopup, POPUP_TYPE, POPUP_RESULT } = ctx();
            if (await callGenericPopup('คืนค่าเริ่มต้นทั้งหมด? ข้อความที่แก้ไว้จะหายไป', POPUP_TYPE.CONFIRM) !== POPUP_RESULT.AFFIRMATIVE) return;
            Object.assign(settings, DEFAULTS);
            stopGame();
            load();
            sync();
            commit();
        });
        load();
    }

    // ───────── 10) เริ่มทำงาน ─────────
    jQuery(() => {
        const { extensionSettings, eventSource, event_types } = ctx();
        settings = extensionSettings[ID] = Object.assign({}, DEFAULTS, extensionSettings[ID]);
        for (const key in OLD_DEFAULTS) {
            if (settings[key] === OLD_DEFAULTS[key]) settings[key] = DEFAULTS[key];
        }
        scene = newScene();

        buildChatUI();
        buildSettingsUI();
        sync();

        const later = () => setTimeout(sync, 100);

        eventSource.on(event_types.GENERATION_STARTED, (type, _options, dryRun) => {
            if (dryRun) return;
            generating = true;
            const chat = ctx().chat ?? [];
            if (type === 'quiet' || type === 'impersonate') {
                setPrompt('');
            } else {
                // กำลังเขียนคำตอบล่าสุดใหม่ → คำนวณเฟสโดยไม่นับคำตอบเดิม
                const redo = ['swipe', 'regenerate', 'continue'].includes(type) && isAI(chat.at(-1));
                applyPrompt(redo ? chat.slice(0, -1) : chat);
            }
            render();
        });

        eventSource.on(event_types.MESSAGE_SENT, (id) => {
            const msg = ctx().chat[id] ?? ctx().chat.at(-1);
            if (scene.release === 'pending') {
                clearTimeout(sendTimer);
                scene.release = msg;
            } else if (!scene.release && scene.unlocked && derive().phase === PHASE.HOLD) {
                scene.release = msg; // พิมพ์เองหลังปลดล็อก = ส่งสัญญาณ
            }
            if (scene.result && scene.result.msg === null) scene.result.msg = msg;
            applyPrompt();
            render();
        });

        for (const name of ['GENERATION_ENDED', 'GENERATION_STOPPED']) {
            eventSource.on(event_types[name], () => { generating = false; later(); });
        }
        for (const name of ['CHARACTER_MESSAGE_RENDERED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_DELETED']) {
            eventSource.on(event_types[name], later);
        }
        eventSource.on(event_types.CHAT_CHANGED, () => { generating = false; stopScene(); });
    });
})();
