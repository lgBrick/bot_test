(function (global) {
    'use strict';

    // === ВСТАВЬТЕ СЮДА ССЫЛКУ НА ВАШУ YANDEX CLOUD FUNCTION ===
    // Пример: const API_URL = 'https://functions.yandexcloud.net/d4e...';
    const API_URL = 'https://functions.yandexcloud.net/d4eeqvtigfo06afs8dot';

    const REQUEST_TIMEOUT_MS = 8000;
    const MIGRATION_PREFIX = 'lb_migrated_v1_';

    function getTelegramWebApp() {
        try {
            if (global.parent && global.parent !== global && global.parent.Telegram && global.parent.Telegram.WebApp) {
                return global.parent.Telegram.WebApp;
            }
        } catch (e) {
            // Игнорируем возможный cross-origin доступ к window.parent
        }
        try {
            if (global.Telegram && global.Telegram.WebApp) {
                return global.Telegram.WebApp;
            }
        } catch (e) { }
        return null;
    }

    function getCloudStorage() {
        const tg = getTelegramWebApp();
        if (tg && tg.CloudStorage && (!tg.isVersionAtLeast || tg.isVersionAtLeast('6.9'))) {
            return tg.CloudStorage;
        }
        return null;
    }

    function getInitData() {
        const tg = getTelegramWebApp();
        return (tg && tg.initData) ? tg.initData : '';
    }

    const PHONE_RE = /\+?\d[\d\s\-()]{5,}\d/g;
    const WORD_CHAR_RE = /[0-9A-Za-zА-Яа-яЁё_]/;

    function maskPhoneNumbers(name) {
        return String(name == null ? '' : name).replace(PHONE_RE, (raw, offset, full) => {
            const prev = offset > 0 ? full[offset - 1] : '';
            const next = offset + raw.length < full.length ? full[offset + raw.length] : '';
            if (WORD_CHAR_RE.test(prev) || WORD_CHAR_RE.test(next)) return raw;

            const hasPlus = raw.startsWith('+');
            const digits = raw.replace(/\D/g, '');
            const minLen = hasPlus ? 7 : 10;
            if (digits.length < minLen || digits.length > 15) return raw;

            const keepStart = digits.length >= 8 ? 3 : 2;
            const keepEnd = 2;
            const maskedLen = Math.max(3, digits.length - keepStart - keepEnd);
            return (hasPlus ? '+' : '') + digits.slice(0, keepStart) + '*'.repeat(maskedLen) + digits.slice(-keepEnd);
        });
    }

    function getUser() {
        const tg = getTelegramWebApp();
        const u = tg && tg.initDataUnsafe ? tg.initDataUnsafe.user : null;
        if (!u) return null;

        const firstName = (u.first_name || '').trim();
        const username = (u.username || '').trim();
        const rawName = firstName || (username ? `@${username}` : 'Игрок');
        return {
            id: u.id,
            firstName: maskPhoneNumbers(rawName).trim() || 'Игрок'
        };
    }

    function isConfigured() {
        return typeof API_URL === 'string' && API_URL.trim().length > 0;
    }

    function escapeHtml(str) {
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function formatTime(ms) {
        if (ms === null || ms === undefined || isNaN(ms) || ms === Infinity) return '--:--';
        const totalSeconds = Math.floor(ms / 1000);
        const minutes = Math.floor(totalSeconds / 60).toString().padStart(2, '0');
        const seconds = (totalSeconds % 60).toString().padStart(2, '0');
        const centis = Math.floor((ms % 1000) / 10).toString().padStart(2, '0');
        return `${minutes}:${seconds}.${centis}`;
    }

    function formatScore(value) {
        if (value === null || value === undefined || isNaN(value)) return '0';
        return Number(value).toLocaleString('ru-RU');
    }

    function haptic(type) {
        const tg = getTelegramWebApp();
        if (tg && tg.HapticFeedback && tg.HapticFeedback.impactOccurred) {
            try {
                tg.HapticFeedback.impactOccurred(type || 'light');
            } catch (e) { }
        }
    }

    function isBetter(newScore, oldScore, direction) {
        if (oldScore === null || oldScore === undefined || isNaN(oldScore)) return true;
        return direction === 'asc' ? newScore < oldScore : newScore > oldScore;
    }

    function getMigrationKey(game, mode) {
        return `${MIGRATION_PREFIX}${game}_${mode}`;
    }

    function markMigrated(game, modes) {
        (modes || []).forEach(mode => {
            try {
                localStorage.setItem(getMigrationKey(game, mode), '1');
            } catch (e) { }
        });
    }

    function clearMigrationFlags(game, modes) {
        (modes || []).forEach(mode => {
            try {
                localStorage.removeItem(getMigrationKey(game, mode));
            } catch (e) { }
        });
    }

    async function apiRequest(method, { query = null, body = null } = {}) {
        if (!isConfigured()) {
            const err = new Error('NOT_CONFIGURED');
            err.code = 'NOT_CONFIGURED';
            throw err;
        }

        let url = API_URL.trim().replace(/\/+$/, '');
        if (query) {
            const params = new URLSearchParams(query);
            url += `?${params.toString()}`;
        }

        const headers = {};
        const initData = getInitData();
        if (initData) {
            headers['X-Telegram-Init-Data'] = initData;
        }
        if (body !== null) {
            headers['Content-Type'] = 'application/json';
        }

        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;

        try {
            const response = await fetch(url, {
                method,
                headers,
                cache: 'no-store',
                body: body !== null ? JSON.stringify(body) : undefined,
                signal: controller ? controller.signal : undefined
            });

            const text = await response.text();
            let data = null;
            try {
                data = text ? JSON.parse(text) : null;
            } catch (e) {
                data = null;
            }

            if (!response.ok) {
                const err = new Error((data && data.error) || `HTTP ${response.status}`);
                err.status = response.status;
                throw err;
            }

            return data;
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    async function fetchLeaderboard(game, mode) {
        return apiRequest('GET', { query: { game, mode } });
    }

    async function submitScore(game, mode, score) {
        if (!isConfigured() || !getInitData()) {
            return { skipped: true };
        }
        if (typeof score !== 'number' || !isFinite(score) || score <= 0) {
            return { skipped: true };
        }
        return apiRequest('POST', { body: { game, mode, score: Math.round(score) } });
    }

    async function deleteGames(games) {
        if (!isConfigured()) {
            return { skipped: true, reason: 'NOT_CONFIGURED' };
        }
        if (!getInitData()) {
            return { skipped: true, reason: 'NO_INIT_DATA' };
        }
        if (!Array.isArray(games) || games.length === 0) {
            return { skipped: true, reason: 'EMPTY' };
        }
        return apiRequest('DELETE', { query: { games: games.join(',') } });
    }

    function readLegacyCloudValue(cloudKey) {
        return new Promise((resolve) => {
            const cs = getCloudStorage();
            if (!cs || !cloudKey) {
                resolve({ ok: false, value: null });
                return;
            }
            try {
                cs.getItem(cloudKey, (err, val) => {
                    if (err) {
                        resolve({ ok: false, value: null });
                        return;
                    }
                    const parsed = val ? parseInt(val, 10) : NaN;
                    resolve({ ok: true, value: isNaN(parsed) || parsed <= 0 ? null : parsed });
                });
            } catch (e) {
                resolve({ ok: false, value: null });
            }
        });
    }

    /**
     * Синхронизирует лучший результат игрока с сервером (YDB) — единственный источник правды.
     * Один раз читает старый рекорд из Telegram CloudStorage для бесшовной миграции,
     * но новые рекорды обратно в CloudStorage НЕ записывает.
     */
    async function syncPersonalBest({ game, mode, cloudKey, localKey, direction, onBest }) {
        let localVal = null;
        try {
            const raw = localStorage.getItem(localKey);
            const parsed = raw ? parseInt(raw, 10) : NaN;
            if (!isNaN(parsed) && parsed > 0) localVal = parsed;
        } catch (e) { }

        if (onBest && localVal !== null) {
            onBest(localVal, { source: 'local' });
        }

        const migKey = getMigrationKey(game, mode);
        let alreadyMigrated = false;
        try {
            alreadyMigrated = localStorage.getItem(migKey) === '1';
        } catch (e) { }

        let candidate = localVal;
        let cloudReadOk = false;

        if (!alreadyMigrated && cloudKey) {
            const cloudRes = await readLegacyCloudValue(cloudKey);
            cloudReadOk = cloudRes.ok;
            if (cloudRes.value !== null && isBetter(cloudRes.value, candidate, direction)) {
                candidate = cloudRes.value;
                try {
                    localStorage.setItem(localKey, String(candidate));
                } catch (e) { }
                if (onBest) onBest(candidate, { source: 'legacy-cloud' });
            }
        }

        if (!isConfigured()) {
            return { best: candidate, remote: false };
        }

        try {
            let remoteBest = null;

            // Если есть кандидат (локальный или из старого CloudStorage) и миграция ещё не отмечена — отправляем
            if (candidate !== null && !alreadyMigrated && getInitData()) {
                const postRes = await submitScore(game, mode, candidate);
                if (postRes && postRes.leaderboard) {
                    if (postRes.leaderboard.me) {
                        remoteBest = postRes.leaderboard.me.score;
                    }
                    if (!postRes.skipped) {
                        try {
                            localStorage.setItem(migKey, '1');
                        } catch (e) { }
                    }
                }
            } else {
                const data = await fetchLeaderboard(game, mode);
                if (data && data.me) {
                    remoteBest = data.me.score;
                }
                if (cloudReadOk && !alreadyMigrated && candidate === null) {
                    try {
                        localStorage.setItem(migKey, '1');
                    } catch (e) { }
                }
            }

            if (remoteBest !== null && isBetter(remoteBest, candidate, direction)) {
                try {
                    localStorage.setItem(localKey, String(remoteBest));
                } catch (e) { }
                if (onBest) onBest(remoteBest, { source: 'remote' });
                return { best: remoteBest, remote: true };
            }

            return { best: candidate !== null ? candidate : remoteBest, remote: true };
        } catch (err) {
            console.warn('[Leaderboard] Sync failed:', err.message);
            return { best: candidate, remote: false, error: err };
        }
    }

    // === МОДАЛЬНОЕ ОКНО ТАБЛИЦЫ РЕКОРДОВ ===
    let stylesInjected = false;
    let modalEl = null;

    function injectStyles() {
        if (stylesInjected) return;
        stylesInjected = true;

        const style = document.createElement('style');
        style.id = 'arcade-leaderboard-styles';
        style.textContent = `
            .lb-overlay {
                position: fixed;
                inset: 0;
                background: rgba(0, 0, 0, 0.58);
                backdrop-filter: blur(6px);
                -webkit-backdrop-filter: blur(6px);
                display: flex;
                align-items: center;
                justify-content: center;
                z-index: 2000;
                padding: 16px;
                box-sizing: border-box;
                opacity: 0;
                pointer-events: none;
                transition: opacity 0.22s ease;
            }
            .lb-overlay.open {
                opacity: 1;
                pointer-events: auto;
            }
            .lb-dialog {
                width: 100%;
                max-width: 360px;
                max-height: 82vh;
                background: var(--tg-theme-bg-color, #ffffff);
                color: var(--tg-theme-text-color, #000000);
                border-radius: 20px;
                box-shadow: 0 20px 44px rgba(0, 0, 0, 0.28);
                display: flex;
                flex-direction: column;
                overflow: hidden;
                transform: scale(0.94);
                transition: transform 0.22s cubic-bezier(0.34, 1.56, 0.64, 1);
                font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', Roboto, Helvetica, Arial, sans-serif;
            }
            .lb-overlay.open .lb-dialog {
                transform: scale(1);
            }
            .lb-header {
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 16px 18px 12px;
                border-bottom: 1px solid rgba(120, 120, 128, 0.14);
            }
            .lb-title {
                margin: 0;
                font-size: 19px;
                font-weight: 800;
                letter-spacing: -0.3px;
            }
            .lb-close-x {
                width: 30px;
                height: 30px;
                border: none;
                border-radius: 50%;
                background: var(--tg-theme-secondary-bg-color, #f0f2f5);
                color: var(--tg-theme-hint-color, #8e8e93);
                font-size: 18px;
                line-height: 1;
                cursor: pointer;
                display: flex;
                align-items: center;
                justify-content: center;
            }
            .lb-close-x:active {
                opacity: 0.7;
            }
            .lb-tabs {
                display: flex;
                gap: 6px;
                padding: 10px 16px 4px;
            }
            .lb-tab {
                flex: 1;
                border: none;
                border-radius: 10px;
                padding: 8px 6px;
                font-size: 13px;
                font-weight: 600;
                background: var(--tg-theme-secondary-bg-color, #f0f2f5);
                color: var(--tg-theme-text-color, #000000);
                cursor: pointer;
                transition: background 0.18s ease, color 0.18s ease;
                white-space: nowrap;
            }
            .lb-tab.active {
                background: var(--tg-theme-button-color, #3390ec);
                color: var(--tg-theme-button-text-color, #ffffff);
            }
            .lb-body {
                flex: 1;
                overflow-y: auto;
                padding: 12px 16px;
                min-height: 160px;
            }
            .lb-list {
                display: flex;
                flex-direction: column;
                gap: 6px;
            }
            .lb-row {
                display: flex;
                align-items: center;
                gap: 10px;
                padding: 10px 12px;
                border-radius: 12px;
                background: var(--tg-theme-secondary-bg-color, #f0f2f5);
            }
            .lb-row.is-me {
                box-shadow: inset 0 0 0 1.5px var(--tg-theme-button-color, #3390ec);
                background: rgba(51, 144, 236, 0.12);
            }
            .lb-rank {
                width: 28px;
                text-align: center;
                font-size: 14px;
                font-weight: 700;
                color: var(--tg-theme-hint-color, #8e8e93);
                flex-shrink: 0;
            }
            .lb-rank.top {
                font-size: 18px;
            }
            .lb-name {
                flex: 1;
                min-width: 0;
                font-size: 15px;
                font-weight: 600;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
            .lb-me-badge {
                display: inline-block;
                margin-left: 6px;
                padding: 1px 6px;
                border-radius: 6px;
                font-size: 10px;
                font-weight: 700;
                text-transform: uppercase;
                background: var(--tg-theme-button-color, #3390ec);
                color: var(--tg-theme-button-text-color, #ffffff);
                vertical-align: middle;
            }
            .lb-score {
                font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
                font-size: 14px;
                font-weight: 700;
                color: var(--tg-theme-link-color, #007aff);
                flex-shrink: 0;
            }
            .lb-divider {
                text-align: center;
                font-size: 12px;
                color: var(--tg-theme-hint-color, #8e8e93);
                margin: 4px 0;
                letter-spacing: 2px;
            }
            .lb-state {
                display: flex;
                flex-direction: column;
                align-items: center;
                justify-content: center;
                text-align: center;
                padding: 28px 12px;
                gap: 10px;
                color: var(--tg-theme-hint-color, #8e8e93);
                font-size: 14px;
                line-height: 1.4;
            }
            .lb-spinner {
                width: 26px;
                height: 26px;
                border: 3px solid rgba(120, 120, 128, 0.25);
                border-top-color: var(--tg-theme-button-color, #3390ec);
                border-radius: 50%;
                animation: lb-spin 0.8s linear infinite;
            }
            @keyframes lb-spin {
                to { transform: rotate(360deg); }
            }
            .lb-note {
                font-size: 12px;
                color: var(--tg-theme-hint-color, #8e8e93);
                text-align: center;
                margin-top: 10px;
                line-height: 1.35;
            }
            .lb-retry-btn {
                border: none;
                border-radius: 10px;
                padding: 9px 16px;
                font-size: 14px;
                font-weight: 600;
                background: var(--tg-theme-button-color, #3390ec);
                color: var(--tg-theme-button-text-color, #ffffff);
                cursor: pointer;
            }
            .lb-footer {
                padding: 10px 16px 14px;
                border-top: 1px solid rgba(120, 120, 128, 0.14);
                display: flex;
                justify-content: space-between;
                align-items: center;
                gap: 10px;
            }
            .lb-total {
                font-size: 12px;
                color: var(--tg-theme-hint-color, #8e8e93);
            }
            .lb-footer-btn {
                border: none;
                border-radius: 10px;
                padding: 9px 18px;
                font-size: 14px;
                font-weight: 600;
                background: var(--tg-theme-secondary-bg-color, #f0f2f5);
                color: var(--tg-theme-text-color, #000000);
                cursor: pointer;
            }
            .lb-footer-btn:active {
                opacity: 0.75;
            }
        `;
        document.head.appendChild(style);
    }

    function ensureModal() {
        injectStyles();
        if (modalEl) return modalEl;

        modalEl = document.createElement('div');
        modalEl.className = 'lb-overlay';
        modalEl.innerHTML = `
            <div class="lb-dialog" role="dialog" aria-modal="true">
                <div class="lb-header">
                    <h2 class="lb-title"></h2>
                    <button type="button" class="lb-close-x" aria-label="Закрыть">×</button>
                </div>
                <div class="lb-tabs" style="display:none;"></div>
                <div class="lb-body"></div>
                <div class="lb-footer">
                    <span class="lb-total"></span>
                    <button type="button" class="lb-footer-btn">Закрыть</button>
                </div>
            </div>
        `;

        const close = () => {
            haptic('light');
            modalEl.classList.remove('open');
        };

        modalEl.querySelector('.lb-close-x').addEventListener('click', close);
        modalEl.querySelector('.lb-footer-btn').addEventListener('click', close);
        modalEl.addEventListener('click', (e) => {
            if (e.target === modalEl) close();
        });

        document.body.appendChild(modalEl);
        return modalEl;
    }

    function renderRank(rank) {
        if (rank === 1) return '<span class="lb-rank top">🥇</span>';
        if (rank === 2) return '<span class="lb-rank top">🥈</span>';
        if (rank === 3) return '<span class="lb-rank top">🥉</span>';
        return `<span class="lb-rank">${rank}</span>`;
    }

    function renderRow(entry, formatFn, isMe) {
        const badge = isMe ? '<span class="lb-me-badge">Вы</span>' : '';
        return `
            <div class="lb-row ${isMe ? 'is-me' : ''}">
                ${renderRank(entry.rank)}
                <div class="lb-name">${escapeHtml(maskPhoneNumbers(entry.name))}${badge}</div>
                <div class="lb-score">${escapeHtml(formatFn(entry.score))}</div>
            </div>
        `;
    }

    /**
     * Открывает модальное окно таблицы рекордов.
     * @param {Object} options
     * @param {string} options.game - '2048' | 'minesweeper'
     * @param {string} options.title - Заголовок окна
     * @param {Array<{mode:string, label:string, getLocalBest?:()=>number|null}>} options.tabs
     * @param {string} [options.initialMode]
     * @param {(val:number)=>string} [options.formatValue]
     * @param {()=>Promise<void>} [options.onBeforeLoad] - например, доотправить свежий локальный рекорд
     */
    function openModal(options) {
        const el = ensureModal();
        const titleEl = el.querySelector('.lb-title');
        const tabsEl = el.querySelector('.lb-tabs');
        const bodyEl = el.querySelector('.lb-body');
        const totalEl = el.querySelector('.lb-total');

        const tabs = options.tabs || [];
        const formatFn = options.formatValue || formatScore;
        let currentMode = options.initialMode || (tabs[0] && tabs[0].mode) || 'classic';
        let reqToken = 0;

        titleEl.textContent = options.title || 'Таблица рекордов';

        if (tabs.length > 1) {
            tabsEl.style.display = 'flex';
            tabsEl.innerHTML = tabs.map(t => (
                `<button type="button" class="lb-tab ${t.mode === currentMode ? 'active' : ''}" data-mode="${escapeHtml(t.mode)}">${escapeHtml(t.label)}</button>`
            )).join('');

            tabsEl.querySelectorAll('.lb-tab').forEach(btn => {
                btn.addEventListener('click', () => {
                    const nextMode = btn.dataset.mode;
                    if (nextMode === currentMode) return;
                    haptic('light');
                    currentMode = nextMode;
                    tabsEl.querySelectorAll('.lb-tab').forEach(b => {
                        b.classList.toggle('active', b.dataset.mode === currentMode);
                    });
                    loadMode(currentMode);
                });
            });
        } else {
            tabsEl.style.display = 'none';
            tabsEl.innerHTML = '';
        }

        function getActiveTab(mode) {
            return tabs.find(t => t.mode === mode) || tabs[0];
        }

        async function loadMode(mode) {
            const token = ++reqToken;
            totalEl.textContent = '';

            if (!isConfigured()) {
                const tab = getActiveTab(mode);
                const localBest = tab && tab.getLocalBest ? tab.getLocalBest() : null;
                const user = getUser();
                const displayName = user ? user.firstName : 'Вы';

                if (localBest !== null && localBest > 0) {
                    bodyEl.innerHTML = `
                        <div class="lb-list">
                            ${renderRow({ rank: 1, name: displayName, score: localBest }, formatFn, true)}
                        </div>
                        <div class="lb-note">Общий рейтинг пока не подключён — добавьте ссылку Yandex Cloud Function в <code>API_URL</code>. Сейчас показан ваш локальный рекорд.</div>
                    `;
                } else {
                    bodyEl.innerHTML = `
                        <div class="lb-state">
                            <div>Пока нет рекордов</div>
                            <div class="lb-note">Общий рейтинг заработает сразу после подключения ссылки Yandex Cloud Function в <code>API_URL</code>.</div>
                        </div>
                    `;
                }
                return;
            }

            bodyEl.innerHTML = `
                <div class="lb-state">
                    <div class="lb-spinner"></div>
                    <div>Загрузка рекордов...</div>
                </div>
            `;

            try {
                if (options.onBeforeLoad) {
                    try {
                        await options.onBeforeLoad(mode);
                    } catch (e) { }
                }

                const data = await fetchLeaderboard(options.game, mode);
                if (token !== reqToken) return;

                const top = (data && Array.isArray(data.top)) ? data.top : [];
                const me = data ? data.me : null;
                const total = (data && typeof data.total === 'number') ? data.total : top.length;

                totalEl.textContent = total > 0 ? `Игроков: ${total}` : '';

                if (top.length === 0) {
                    bodyEl.innerHTML = `
                        <div class="lb-state">
                            <div>🏆</div>
                            <div>Пока никто не поставил рекорд.<br>Станьте первым!</div>
                        </div>
                    `;
                    return;
                }

                let html = '<div class="lb-list">';
                html += top.map(row => renderRow(row, formatFn, Boolean(row.isMe))).join('');

                if (me && !top.some(r => r.isMe)) {
                    html += '<div class="lb-divider">• • •</div>';
                    html += renderRow(me, formatFn, true);
                }
                html += '</div>';

                bodyEl.innerHTML = html;
            } catch (err) {
                if (token !== reqToken) return;
                bodyEl.innerHTML = `
                    <div class="lb-state">
                        <div>Не удалось загрузить таблицу</div>
                        <button type="button" class="lb-retry-btn">Повторить</button>
                    </div>
                `;
                bodyEl.querySelector('.lb-retry-btn').addEventListener('click', () => {
                    haptic('light');
                    loadMode(mode);
                });
            }
        }

        haptic('light');
        el.classList.add('open');
        loadMode(currentMode);
    }

    global.ArcadeLeaderboard = {
        API_URL,
        isConfigured,
        getTelegramWebApp,
        getCloudStorage,
        getInitData,
        getUser,
        formatTime,
        formatScore,
        markMigrated,
        clearMigrationFlags,
        fetchLeaderboard,
        submitScore,
        deleteGames,
        syncPersonalBest,
        openModal
    };
})(window);
