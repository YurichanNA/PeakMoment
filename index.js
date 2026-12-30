// Peak Moment : ปุ่มโต้ตอบแบบเรียลไทม์สำหรับ SillyTavern
(() => {
    const ID = 'peak_moment';
    const ctx = () => SillyTavern.getContext();

    // ───────── 1) ค่าเริ่มต้น (แก้ได้จากหน้าตั้งค่า) ─────────
    const DEFAULTS = {
        enabled: true,
        confirm: false,
        holdMode: true,          // เปิดโหมดรอเป็นค่าเริ่มต้น → เล่นแบบเกมมากขึ้น
        useIntensity: true,
        intensity: 6,
        buttonLabel: 'ฉันก็ใกล้แล้ว 🔥',
        triggers: "ใกล้แล้ว\nใกล้ถึงแล้ว\nเกือบแล้ว\nเกือบถึงแล้ว\nทนไม่ไหว\nจะไม่ไหวแล้ว\nใกล้เสร็จ\nใกล้ cum\nจะเสร็จ\ni'm close\ni am close\nalmost there\nso close\ncan't hold\nabout to cum\ngoing to cum",
        replies: 'ฉันก็ใกล้แล้ว...\nฉันก็เกือบแล้วเหมือนกัน\nรอด้วย ไปพร้อมกันนะ\nอย่าหยุดนะ ฉันเกือบแล้ว\nฉันทนไม่ไหวเหมือนกันแล้ว',
        actions: 'ขยับเข้าไปลึกขึ้นอีก\nจับเอวไว้แน่น\nเร่งจังหวะขึ้น\nช้าลงแล้วบดวน\nกระซิบข้างหูว่าใกล้แล้ว\nจูบคอแรง ๆ\nหยุดนิ่งแล้วดันเข้าสุด',
        transitions: 'เวลาผ่านไปครู่หนึ่ง เสียงหายใจดังขึ้น...\nจังหวะเริ่มเร่งขึ้นโดยไม่ทันตั้งตัว\nบรรยากาศรอบตัวร้อนระอุขึ้นทันที\nหลังความเงียบสั้น ๆ ทั้งคู่ก็ขยับอีกครั้ง',
    };

    let settings;
    let released = false;   // ผู้ใช้กดปุ่มแล้ว (ปลดโหมดรอในเทิร์นนี้)
    let sending = false;    // ข้อความที่กำลังส่งมาจากปุ่มของเรา

    const save = () => ctx().saveSettingsDebounced();
    const lines = (text) => text.split('\n').map(s => s.trim()).filter(Boolean);
    const pick = (text) => { const a = lines(text); return a[Math.floor(Math.random() * a.length)] ?? ''; };
    const normalize = (s) => s.toLowerCase().replace(/[’‘]/g, "'");

    // ───────── 2) การตรวจจับ ─────────
    function isPeak(text) {
        // ดูเฉพาะช่วงท้ายของคำตอบ เพื่อลดการแจ้งเตือนผิด
        const tail = normalize(text).slice(-600);
        return lines(settings.triggers).some(phrase => {
            const p = normalize(phrase).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            // กัน "close to ..." และ "so close to ..." ที่มักหมายถึงระยะทาง
            return new RegExp(p + (/close$/.test(p) ? '(?!\\s+to\\b)(?!\\w)' : ''), 'u').test(tail);
        });
    }

    function checkLastMessage() {
        const last = ctx().chat?.at(-1);
        const show = settings.enabled && !released && last && !last.is_user && !last.is_system && isPeak(last.mes || '');
        $('#pm_peak').toggle(Boolean(show));
    }

    // ───────── 3) คำสั่งที่แทรกเข้า prompt ─────────
    function updatePrompt() {
        const parts = [];
        if (settings.enabled) {
            if (settings.useIntensity) {
                parts.push(`Scene intensity: ${settings.intensity}/10. 1 = slow and teasing, 5 = normal, 10 = extremely intense and rough. Match pacing, breathing, and dirty talk to this level.`);
            }
            if (released) {
                parts.push("The user has signalled they are also close. The character can now fully reach climax together with the user. Describe it vividly.");
            } else if (settings.holdMode) {
                parts.push("HOLD MODE ACTIVE: The character may get very close and say they are almost there, but must NOT finish yet. They hold back, tremble, beg, or tease while waiting for the user's signal. Never write the user's actions or dialogue.");
            }
        }
        // position 1 = แทรกในแชท, depth 0 = ล่าสุด, scan = false, role 0 = system
        ctx().setExtensionPrompt(ID, parts.length ? `[${parts.join(' ')}]` : '', 1, 0, false, 0);
    }

    // ───────── 4) ส่งข้อความเมื่อกดปุ่ม ─────────
    async function onPeakClick() {
        const box = $('#send_textarea');
        if (String(box.val()).trim()) {
            toastr.warning('มีข้อความค้างในช่องพิมพ์ กรุณาส่งหรือลบก่อน');
            return;
        }
        const message = pick(settings.replies);
        if (!message) return toastr.warning('ยังไม่มีข้อความในรายการสุ่ม');

        if (settings.confirm) {
            const { callGenericPopup, POPUP_TYPE, POPUP_RESULT } = ctx();
            const safe = $('<div>').text(`ส่งข้อความนี้ไหม: "${message}"`).html();
            if (await callGenericPopup(safe, POPUP_TYPE.CONFIRM) !== POPUP_RESULT.AFFIRMATIVE) return;
        }

        released = true;
        sending = true;
        updatePrompt();
        $('#pm_peak').hide();
        box.val(message).trigger('input');
        $('#send_but').trigger('click');
    }

    // แผงควบคุมจะ "ใส่ข้อความลงช่องพิมพ์" ให้แก้ก่อนส่ง
    function insertText(text) {
        const box = $('#send_textarea');
        const old = String(box.val()).trim();
        box.val(old ? `${old}\n${text}` : text).trigger('input').trigger('focus');
    }

    function setIntensity(value) {
        settings.intensity = Math.min(10, Math.max(1, Number(value)));
        $('.pm_level').val(settings.intensity);
        $('.pm_level_text').text(settings.intensity);
        save();
        updatePrompt();
    }

    function refresh() {
        $('#pm_panel').toggle(settings.enabled);
        updatePrompt();
        checkLastMessage();
    }

    // ───────── 5) สร้าง UI ─────────
    function buildChatUI() {
        $('#form_sheld').prepend(`
          <div id="pm_root">
            <button id="pm_peak" type="button" style="display:none"></button>
            <details id="pm_panel">
              <summary>แผงควบคุมฉาก · ระดับ <span class="pm_level_text"></span></summary>
              <div class="pm_body">
                <div class="pm_intensity_row">
                  <label>ความเข้มข้น</label>
                  <input type="range" class="pm_level" min="1" max="10" aria-label="ความเข้มข้น">
                  <span class="pm_level_text"></span>
                </div>
                <div class="pm_row">
                  <button type="button" class="menu_button" data-pm="down">↓ ลดความรุนแรง</button>
                  <button type="button" class="menu_button" data-pm="up">↑ เพิ่มความรุนแรง</button>
                  <button type="button" class="menu_button" data-pm="action">สุ่มท่าทาง</button>
                  <button type="button" class="menu_button" data-pm="transition">ข้อความเปลี่ยนผ่าน</button>
                </div>
              </div>
            </details>
          </div>`);
        $('#pm_peak').text(settings.buttonLabel).on('click', onPeakClick);
        $('#pm_panel [data-pm]').on('click', function () {
            const type = $(this).data('pm');
            if (type === 'up') setIntensity(settings.intensity + 1);
            if (type === 'down') setIntensity(settings.intensity - 1);
            if (type === 'action') insertText(`*${pick(settings.actions)}*`);
            if (type === 'transition') insertText(`*${pick(settings.transitions)}*`);
        });
    }

    function buildSettingsUI() {
        const check = (key, label) => `<label class="checkbox_label"><input type="checkbox" data-key="${key}"> ${label}</label>`;
        const field = (key, label) => `<label>${label}</label><textarea class="text_pole" rows="3" data-key="${key}"></textarea>`;
        $('#extensions_settings2').append(`
          <div id="pm_settings" class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
              <b>✦ Peak Moment</b>
              <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
              <div style="display:flex;flex-direction:column;gap:6px;margin-bottom:4px;">
                ${check('enabled', 'เปิดใช้งาน')}
                ${check('confirm', 'ยืนยันก่อนส่ง')}
                ${check('holdMode', 'โหมดรอ (AI ห้ามเสร็จจนกว่าจะกดปุ่ม)')}
                ${check('useIntensity', 'ส่งระดับความเข้มข้นให้ AI')}
              </div>

              <label>ความเข้มข้น: <span class="pm_level_text" style="font-weight:700;"></span></label>
              <input type="range" class="pm_level" min="1" max="10">

              <label>ข้อความบนปุ่ม</label>
              <input type="text" class="text_pole" data-key="buttonLabel">

              <small>รายการด้านล่าง: หนึ่งบรรทัด = หนึ่งรายการ</small>
              ${field('triggers', 'คำที่ใช้ตรวจจับ')}
              ${field('replies', 'ข้อความสุ่มเมื่อกดปุ่ม')}
              ${field('actions', 'ท่าทางสุ่ม')}
              ${field('transitions', 'ข้อความเปลี่ยนผ่าน')}

              <button type="button" class="menu_button" id="pm_reset">↺ คืนค่าเริ่มต้น</button>
            </div>
          </div>`);

        const fill = () => {
            $('#pm_settings [data-key]').each(function () {
                const value = settings[this.dataset.key];
                if (this.type === 'checkbox') this.checked = value; else this.value = value;
            });
            $('#pm_peak').text(settings.buttonLabel);
            setIntensity(settings.intensity);
            refresh();
        };
        $('#pm_settings [data-key]').on('input change', function () {
            settings[this.dataset.key] = this.type === 'checkbox' ? this.checked : this.value;
            $('#pm_peak').text(settings.buttonLabel);
            save();
            refresh();
        });
        $('#pm_reset').on('click', () => { Object.assign(settings, DEFAULTS); fill(); });
        fill();
    }

    // ───────── 6) เริ่มทำงาน ─────────
    jQuery(() => {
        const { extensionSettings, eventSource, event_types } = ctx();
        settings = extensionSettings[ID] = Object.assign({}, DEFAULTS, extensionSettings[ID]);

        buildChatUI();
        buildSettingsUI();
        $('.pm_level').on('input', function () { setIntensity(this.value); });

        eventSource.on(event_types.MESSAGE_SENT, () => {
            if (!sending) released = false; // ข้อความใหม่จากผู้ใช้ = เริ่มเทิร์นใหม่
            sending = false;
            $('#pm_peak').hide();
            updatePrompt();
        });
        eventSource.on(event_types.CHAT_CHANGED, () => { released = sending = false; refresh(); });
        eventSource.on(event_types.GENERATION_STARTED, () => $('#pm_peak').hide());
        for (const name of ['CHARACTER_MESSAGE_RENDERED', 'GENERATION_ENDED', 'GENERATION_STOPPED',
            'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'MESSAGE_DELETED']) {
            eventSource.on(event_types[name], () => setTimeout(checkLastMessage, 100));
        }
    });
})();
