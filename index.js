// Peak Moment v2 : ตัวคุมจังหวะฉากแบบ State Machine สำหรับ SillyTavern
(() => {
    const ID = 'peak_moment';
    const ctx = () => SillyTavern.getContext();

    const PHASE = Object.freeze({ IDLE: 'IDLE', BUILD: 'BUILD', HOLD: 'HOLD', RELEASE: 'RELEASE', AFTERGLOW: 'AFTERGLOW' });
    const PHASE_LABEL = { IDLE: 'พร้อม', BUILD: 'กำลังสร้างจังหวะ', HOLD: 'รอสัญญาณ', RELEASE: 'จุดพีค', AFTERGLOW: 'ช่วงผ่อน' };
    const AFTERGLOW_TURNS = 2;
    const SEND_TIMEOUT_MS = 4000;
    const ZONE = [38, 62]; // Sweet Spot (% ของแถบ)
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
        skipLabel: 'Skip / Auto',
        triggers: "[ใกล้ถึงจุดพีค]\nalmost at the peak",
        replies: '[สัญญาณจากผู้ใช้ 1]\n[สัญญาณจากผู้ใช้ 2]',
        actions: '[ท่าทาง 1]\n[ท่าทาง 2]',
        transitions: '[ข้อความเปลี่ยนผ่าน 1]\n[ข้อความเปลี่ยนผ่าน 2]',
        promptIntensity: 'Scene intensity: {level}/10. Match the pacing to this level.',
        promptBuild: 'Phase: BUILD. Develop the scene gradually.',
        promptHold: "Hold rule: the character may approach the peak but must not reach it until the user signals. Never write the user's actions or dialogue.",
        promptRelease: 'Phase: RELEASE. The user has signalled. The scene may now reach its peak.',
        promptAfter: 'Phase: AFTERGLOW. Wind the scene down calmly. Turns left: {left}.',
        promptHit: 'Timing result: in sync. Sync {sync}, Tension {tension}, Composure {composure}.',
        promptMiss: 'Timing result: off beat. Sync {sync}, Tension {tension}, Composure {composure}.',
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
        result: null,     // { hit, msg } ผลมินิเกมของเทิร์น
        skipped: false,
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

    function cleanText(raw) {
        const noCode = String(raw)
            .replace(/(```|~~~)[\s\S]*?(\1|$)/g, ' ')
            .replace(/`[^`\n]*`/g, ' ');
        // DOMParser ไม่รันสคริปต์และไม่โหลดรูป
        const body = new DOMParser().parseFromString(noCode, 'text/html').body;
        body.querySelectorAll('style, script, pre, code, details, table, template').forEach(el => el.remove());

        // ตัดกล่องสถานะท้ายข้อความ (เฉพาะเมื่อยังมีเนื้อความอยู่ก่อนหน้า)
        for (;;) {
            const nodes = [...body.childNodes].filter(n => n.nodeType !== 8 && n.textContent.trim());
            const tail = nodes.at(-1);
            if (nodes.length < 2 || tail.nodeType !== 1 || INLINE_TAGS.has(tail.tagName)) break;
            tail.remove();
        }
        body.querySelectorAll('br').forEach(el => el.replaceWith('\n'));
        return body.textContent.trim();
    }

    function isPeak(text) {
        const tail = normalize(cleanText(text)).slice(-600);
        return lines(settings.triggers).some(phrase => {
            const p = normalize(phrase);
            const escaped = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const guard = /close$/.test(p) ? '(?!\\s+to\\b)(?!\\w)' : '';
            return new RegExp(escaped + guard, 'u').test(tail);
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
            applyPrompt();
        }
        render();
    }

    function startScene() {
        clearTimeout(sendTimer);
        scene = newScene();
        scene.active = true;
        scene.ignore = ctx().chat?.at(-1) ?? null;
        open = true;
        sync();
    }

    function stopScene() {
        clearTimeout(sendTimer);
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
        if (phase === PHASE.BUILD) {
            parts.push(settings.promptBuild);
            if (settings.holdMode) parts.push(settings.promptHold);
        }
        if (phase === PHASE.HOLD) parts.push(settings.holdMode ? settings.promptHold : settings.promptBuild);
        if (phase === PHASE.RELEASE) parts.push(settings.promptRelease);
        if (phase === PHASE.AFTERGLOW) parts.push(fill(settings.promptAfter, { left }));

        const r = scene.result;
        if (settings.minigame && r && (r.msg === null || r.msg === lastUser(chat))) {
            parts.push(fill(r.hit ? settings.promptHit : settings.promptMiss, scene.stats));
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
        if (String(box.val()).trim()) return toastr.warning('มีข้อความค้างในช่องพิมพ์ กรุณาส่งหรือลบก่อน');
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

    // ───────── 7) มินิเกมจังหวะ ─────────
    const game = { raf: 0, start: 0, pos: 0 };
    const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    function tick(now) {
        game.start ||= now;
        const elapsed = now - game.start;
        const level = settings.intensity;
        if (reducedMotion()) {
            // ไม่เลื่อนต่อเนื่อง: กระโดดทีละขั้น 5 ตำแหน่ง
            const step = Math.floor(elapsed / (950 - level * 35)) % 8;
            game.pos = (step <= 4 ? step : 8 - step) * 25;
        } else {
            const sweep = 2400 - (level - 1) * 165; // ms ต่อหนึ่งเที่ยว
            const t = (elapsed / sweep) % 2;
            game.pos = (t <= 1 ? t : 2 - t) * 100;
        }
        const needle = document.getElementById('pm_needle');
        if (needle) needle.style.left = `${game.pos}%`;
        game.raf = requestAnimationFrame(tick);
    }

    function runGame(on) {
        if (on && !game.raf) {
            game.start = 0;
            game.raf = requestAnimationFrame(tick);
        } else if (!on && game.raf) {
            cancelAnimationFrame(game.raf);
            game.raf = 0;
        }
    }

    function stopTiming() {
        if (!game.raf) return; // กดซ้ำจะไม่นับ
        const hit = game.pos >= ZONE[0] && game.pos <= ZONE[1];
        const s = scene.stats;
        const delta = hit ? { sync: 10, tension: -5, composure: 5 } : { sync: -3, tension: 10, composure: -10 };
        for (const key in delta) s[key] = clamp(s[key] + delta[key], 0, 100);
        scene.result = { hit, msg: null };
        sync();
    }

    function onKey(e) {
        if (e.code !== 'Space' || e.repeat || !game.raf) return;
        const busy = e.target.closest?.('input, textarea, select, button, a, [contenteditable="true"], dialog');
        if (busy && busy.id !== 'pm_tap') return;
        e.preventDefault();
        stopTiming();
    }

    // ───────── 8) UI หน้าแชท ─────────
    function buildChatUI() {
        $('#form_sheld').prepend(`
          <div id="pm_root" data-phase="IDLE">
            <div class="pm_pill">
              <button type="button" id="pm_toggle" class="pm_btn pm_status" aria-controls="pm_sheet">
                <span class="pm_dot"></span><span id="pm_phase" aria-live="polite"></span>
              </button>
              <button type="button" id="pm_scene" class="pm_btn"></button>
            </div>
            <div id="pm_sheet"><div class="pm_sheet_inner"><div class="pm_body">
              <button type="button" id="pm_signal" class="pm_btn pm_primary"></button>
              <button type="button" id="pm_mark" class="pm_btn">เข้าช่วงรอสัญญาณ</button>
              <div id="pm_game">
                <div class="pm_bar">
                  <div class="pm_zone" style="left:${ZONE[0]}%;width:${ZONE[1] - ZONE[0]}%"></div>
                  <div id="pm_needle"></div>
                </div>
                <div class="pm_row">
                  <button type="button" id="pm_tap" class="pm_btn pm_primary"></button>
                  <button type="button" id="pm_skip" class="pm_btn"></button>
                </div>
              </div>
              <div id="pm_stats"></div>
              <div class="pm_intensity_row">
                <span>ความเข้มข้น</span>
                <input type="range" class="pm_level" min="1" max="10" aria-label="ความเข้มข้น">
                <span class="pm_level_text"></span>
              </div>
              <div class="pm_row">
                <button type="button" class="pm_btn" data-pm="action">สุ่มท่าทาง</button>
                <button type="button" class="pm_btn" data-pm="transition">เปลี่ยนผ่าน</button>
              </div>
            </div></div></div>
          </div>`);

        $('#pm_toggle').on('click', () => { if (shownPhase !== PHASE.IDLE) { open = !open; render(); } });
        $('#pm_scene').on('click', () => (shownPhase === PHASE.IDLE ? startScene() : stopScene()));
        $('#pm_signal').on('click', onSignal);
        $('#pm_mark').on('click', () => { scene.hold = 'manual'; sync(); });
        $('#pm_tap').on('pointerdown click', stopTiming);
        $('#pm_skip').on('click', () => { scene.skipped = true; sync(); });
        $('#pm_root [data-pm]').on('click', function () {
            insertText(pick(this.dataset.pm === 'action' ? settings.actions : settings.transitions));
        });
        document.addEventListener('keydown', onKey);
    }

    function render() {
        const { phase, left } = derive();
        const active = phase !== PHASE.IDLE;
        if (phase !== shownPhase && phase === PHASE.HOLD) open = true;
        shownPhase = phase;

        $('#pm_root').toggle(settings.enabled).attr('data-phase', phase).toggleClass('pm_open', active && open);
        $('#pm_phase').text(phase === PHASE.AFTERGLOW ? `${PHASE_LABEL[phase]} (เหลือ ${left})` : PHASE_LABEL[phase]);
        $('#pm_toggle').attr('aria-expanded', String(active && open));
        $('#pm_scene').text(active ? settings.stopLabel : settings.startLabel);
        $('#pm_signal').text(settings.buttonLabel).toggle(phase === PHASE.HOLD);
        $('#pm_mark').toggle(phase === PHASE.BUILD);

        const canPlay = settings.minigame && !generating && !scene.skipped
            && (phase === PHASE.BUILD || phase === PHASE.HOLD)
            && !(scene.result && scene.result.msg === null);
        $('#pm_tap').text(settings.tapLabel);
        $('#pm_skip').text(settings.skipLabel);
        $('#pm_game').toggle(canPlay);
        runGame(canPlay && open);

        const s = scene.stats;
        const last = scene.result?.msg === null ? (scene.result.hit ? 'เข้าจังหวะ • ' : 'พลาดจังหวะ • ') : '';
        $('#pm_stats').toggle(settings.minigame).text(`${last}Sync ${s.sync} · Tension ${s.tension} · Composure ${s.composure}`);
    }

    // ───────── 9) หน้าตั้งค่า ─────────
    function setIntensity(value) {
        settings.intensity = clamp(Math.round(Number(value)) || 1, 1, 10);
        $('.pm_level').val(settings.intensity);
        $('.pm_level_text').text(settings.intensity);
    }

    function buildSettingsUI() {
        const check = (key, label) => `<label class="checkbox_label"><input type="checkbox" data-key="${key}"> ${label}</label>`;
        const input = (key, label) => `<label>${label}</label><input type="text" class="text_pole" data-key="${key}">`;
        const area = (key, label) => `<label>${label}</label><textarea class="text_pole" rows="3" data-key="${key}"></textarea>`;

        $('#extensions_settings2').append(`
          <div id="pm_settings" class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
              <b>✦ Peak Moment</b>
              <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
              ${check('enabled', 'เปิดใช้งาน')}
              ${check('confirm', 'ยืนยันก่อนส่ง')}
              ${check('holdMode', 'โหมดรอ (รอสัญญาณก่อนถึงจุดพีค)')}
              ${check('useIntensity', 'ส่งระดับความเข้มข้นให้ AI')}
              ${check('minigame', 'มินิเกมคุมจังหวะ')}
              <label>ความเข้มข้น: <span class="pm_level_text"></span></label>
              <input type="range" class="pm_level" min="1" max="10">
              ${input('startLabel', 'ปุ่มเริ่มฉาก')}
              ${input('stopLabel', 'ปุ่มจบฉาก')}
              ${input('buttonLabel', 'ปุ่มส่งสัญญาณ')}
              ${input('tapLabel', 'ปุ่มหยุดจังหวะ')}
              ${input('skipLabel', 'ปุ่มข้าม')}
              <small>รายการ: หนึ่งบรรทัด = หนึ่งรายการ</small>
              ${area('triggers', 'คำที่ใช้ตรวจจับ')}
              ${area('replies', 'ข้อความสุ่มเมื่อส่งสัญญาณ')}
              ${area('actions', 'ท่าทางสุ่ม')}
              ${area('transitions', 'ข้อความเปลี่ยนผ่าน')}
              <small>Prompt: ใช้ตัวแปร {level} {left} {sync} {tension} {composure} ได้</small>
              ${area('promptIntensity', 'Prompt: ความเข้มข้น')}
              ${area('promptBuild', 'Prompt: BUILD')}
              ${area('promptHold', 'Prompt: HOLD')}
              ${area('promptRelease', 'Prompt: RELEASE')}
              ${area('promptAfter', 'Prompt: AFTERGLOW')}
              ${area('promptHit', 'Prompt: เข้าจังหวะ')}
              ${area('promptMiss', 'Prompt: พลาดจังหวะ')}
              <button type="button" class="menu_button" id="pm_reset">↺ คืนค่าเริ่มต้น</button>
            </div>
          </div>`);

        const load = () => {
            $('#pm_settings [data-key]').each(function () {
                const value = settings[this.dataset.key];
                if (this.type === 'checkbox') this.checked = value; else this.value = value;
            });
            setIntensity(settings.intensity);
        };
        const commit = debounce(() => { ctx().saveSettingsDebounced(); sync(); }, 400);

        $('#pm_settings [data-key]').on('input change', function () {
            const isCheck = this.type === 'checkbox';
            settings[this.dataset.key] = isCheck ? this.checked : this.value;
            if (this.dataset.key === 'enabled' && !this.checked) stopScene();
            if (isCheck) sync();
            commit();
        });
        $('.pm_level').on('input', function () { setIntensity(this.value); commit(); });
        $('#pm_reset').on('click', () => { Object.assign(settings, DEFAULTS); load(); commit(); });
        load();
    }

    // ───────── 10) เริ่มทำงาน ─────────
    jQuery(() => {
        const { extensionSettings, eventSource, event_types } = ctx();
        settings = extensionSettings[ID] = Object.assign({}, DEFAULTS, extensionSettings[ID]);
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
            }
            if (scene.result && scene.result.msg === null) scene.result.msg = msg;
            scene.skipped = false;
            applyPrompt();
            render();
        });

        eventSource.on(event_types.MESSAGE_RECEIVED, () => { scene.skipped = false; });

        for (const name of ['GENERATION_ENDED', 'GENERATION_STOPPED']) {
            eventSource.on(event_types[name], () => { generating = false; later(); });
        }
        for (const name of ['CHARACTER_MESSAGE_RENDERED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_DELETED']) {
            eventSource.on(event_types[name], later);
        }
        eventSource.on(event_types.CHAT_CHANGED, () => { generating = false; stopScene(); });
    });
})();
