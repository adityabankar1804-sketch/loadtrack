/**
 * LOAD TRACK — RTO Mobile Officer App Script
 */

const API_BASE = (() => {
    const configured = (window.LOADTRACK_API_BASE || '').trim().replace(/\/$/, '');
    if (configured) return configured;
    if (window.location.protocol === 'file:') return 'http://localhost:5000';
    return '';
})();

let currentOfficer = null;
let sessionToken = localStorage.getItem('rto_session_token') || '';
let pollTimer = null;
let pendingConfirmAction = null;

document.addEventListener('DOMContentLoaded', () => {
    initAuthCheck();
    initLoginForm();
});

function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function showRtoBanner(message, type = 'success') {
    const el = document.getElementById('rtoBanner');
    if (!el) return;
    el.className = `rto-banner ${type}`;
    el.innerHTML = `<i class="fa-solid fa-circle-info"></i> <span>${escapeHtml(message)}</span>`;
    el.classList.remove('hidden');
    clearTimeout(el._hideTimer);
    el._hideTimer = setTimeout(() => el.classList.add('hidden'), 4500);
}

async function authFetch(url, options = {}) {
    const headers = new Headers(options.headers || {});
    if (sessionToken) {
        headers.set('Authorization', `Bearer ${sessionToken}`);
    }
    const res = await fetch(url, {
        ...options,
        headers,
        credentials: 'include'
    });
    if (res.status === 401 && currentOfficer) {
        handleSessionExpired();
    }
    return res;
}

function handleSessionExpired() {
    localStorage.removeItem('rto_session_token');
    localStorage.removeItem('rto_badge_id');
    sessionToken = '';
    currentOfficer = null;
    if (pollTimer) clearInterval(pollTimer);
    showScreen('loginScreen');
    const loginAlert = document.getElementById('loginAlert');
    if (loginAlert) {
        loginAlert.textContent = 'Session expired. Please sign in again.';
        loginAlert.classList.remove('hidden');
    }
}

/* Quick Badge Chip Helper */
function fillLogin(badge) {
    document.getElementById('badgeInput').value = badge;
    document.getElementById('passwordInput').focus();
}

/* Check Existing Authenticated Session */
async function initAuthCheck() {
    if (!sessionToken) {
        showScreen('loginScreen');
        return;
    }

    try {
        const res = await authFetch(`${API_BASE}/api/officer/me`);
        const data = await res.json();
        if (res.ok && data.success && data.officer) {
            onLoginSuccess(data.officer);
            return;
        }
    } catch (e) {
        console.warn('Session restore error:', e);
    }
    localStorage.removeItem('rto_session_token');
    localStorage.removeItem('rto_badge_id');
    sessionToken = '';
    showScreen('loginScreen');
}

/* Login Form Handler */
function initLoginForm() {
    const loginForm = document.getElementById('loginForm');
    const loginAlert = document.getElementById('loginAlert');
    const loginBtn = document.getElementById('loginBtn');

    loginForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        loginAlert.classList.add('hidden');

        const badgeId = document.getElementById('badgeInput').value.trim();
        const password = document.getElementById('passwordInput').value.trim();

        loginBtn.disabled = true;
        loginBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> AUTHENTICATING...';

        try {
            const res = await fetch(`${API_BASE}/api/officer/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'include',
                body: JSON.stringify({ badge_id: badgeId, password: password })
            });

            const data = await res.json();

            if (res.ok && data.success) {
                sessionToken = data.session_token || '';
                localStorage.setItem('rto_session_token', sessionToken);
                localStorage.setItem('rto_badge_id', data.officer.badge_id);
                document.getElementById('passwordInput').value = '';
                onLoginSuccess(data.officer);
            } else {
                loginAlert.textContent = data.error || 'Invalid credentials.';
                loginAlert.classList.remove('hidden');
            }
        } catch (err) {
            console.error('Login error:', err);
            loginAlert.textContent = 'Connection error connecting to Flask backend.';
            loginAlert.classList.remove('hidden');
        } finally {
            loginBtn.disabled = false;
            loginBtn.innerHTML = '<i class="fa-solid fa-right-to-bracket"></i> OFFICER LOGIN';
        }
    });

    document.getElementById('logoutBtn').addEventListener('click', async () => {
        try {
            await authFetch(`${API_BASE}/api/officer/logout`, { method: 'POST' });
        } catch (_) {
            // Best effort server logout
        }
        localStorage.removeItem('rto_session_token');
        localStorage.removeItem('rto_badge_id');
        sessionToken = '';
        if (pollTimer) clearInterval(pollTimer);
        currentOfficer = null;
        showScreen('loginScreen');
    });
}

function onLoginSuccess(officer) {
    currentOfficer = officer;
    document.getElementById('officerName').textContent = officer.name;
    document.getElementById('officerJurisdiction').textContent = officer.jurisdiction_area;

    showScreen('portalScreen');
    const alertsNavBtn = document.querySelector('.nav-item[data-view="notificationsView"]');
    showRtoView('notificationsView', alertsNavBtn);

    loadNotifications();
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(loadNotifications, 5000);
}

function showScreen(screenId) {
    document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
    document.getElementById(screenId).classList.add('active');
}

function showRtoView(viewId, navBtn = null) {
    document.querySelectorAll('.rto-view').forEach(v => v.classList.remove('active'));
    document.getElementById(viewId).classList.add('active');

    if (navBtn) {
        document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
        navBtn.classList.add('active');
    }

    if (viewId === 'notificationsView') {
        loadNotifications();
    } else if (viewId === 'historyView') {
        loadHistory();
    }
}

/* ==================== NOTIFICATIONS POLLING ==================== */
async function loadNotifications() {
    if (!currentOfficer) return;

    try {
        const res = await authFetch(`${API_BASE}/api/officer/notifications`);
        if (res.status === 401) return;
        const data = await res.json();

        if (data.success) {
            const unreadCount = data.unread_count;
            const notifs = data.notifications;

            document.getElementById('unreadCountBadge').textContent = `${unreadCount} NEW`;
            const bottomBadge = document.getElementById('bottomNavBadge');
            if (unreadCount > 0) {
                bottomBadge.textContent = unreadCount;
                bottomBadge.classList.remove('hidden');
            } else {
                bottomBadge.classList.add('hidden');
            }

            const listEl = document.getElementById('notificationsList');
            if (notifs.length === 0) {
                listEl.innerHTML = '<div class="loading-state"><i class="fa-solid fa-shield-check"></i> No active overload alerts in your jurisdiction.</div>';
                return;
            }

            listEl.innerHTML = '';
            notifs.forEach(n => {
                const card = document.createElement('div');
                card.className = `notif-card ${n.is_read ? 'read' : ''}`;

                const formattedTime = new Date(n.created_at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
                const scan = n.scan || {};
                const score = scan.composite_score ?? '--';

                card.innerHTML = `
                    <div class="notif-header">
                        <span class="notif-plate">${escapeHtml(n.plate_number || 'VEHICLE')}</span>
                        <span class="notif-score">Score: ${escapeHtml(score)}%</span>
                    </div>
                    <div class="notif-msg">${escapeHtml(n.message)}</div>
                    <div class="notif-footer">
                        <span><i class="fa-solid fa-clock"></i> ${escapeHtml(formattedTime)}</span>
                        <span style="color:var(--primary-color); font-weight:600;">Tap to Inspect <i class="fa-solid fa-chevron-right"></i></span>
                    </div>
                `;

                card.addEventListener('click', () => openInspectionScreen(n.id));
                listEl.appendChild(card);
            });
        }
    } catch (err) {
        console.error('Polling error:', err);
    }
}

/* ==================== INSPECTION SCREEN ==================== */
async function openInspectionScreen(notifId) {
    pendingConfirmAction = null;
    showRtoView('inspectionView');

    const container = document.getElementById('inspectionDetailContainer');
    container.innerHTML = '<div class="loading-state"><i class="fa-solid fa-spinner fa-spin"></i> Fetching multi-sensor inspection telemetry...</div>';

    try {
        await authFetch(`${API_BASE}/api/officer/notifications/${notifId}/read`, { method: 'POST' });

        const res = await authFetch(`${API_BASE}/api/officer/inspections/${notifId}`);
        const data = await res.json();

        if (res.ok && data.success) {
            const notif = data.notification;
            const scan = data.scan || {};
            const vehicle = data.vehicle || {};
            const images = data.images || {};
            const challan = data.challan;

            const regPhoto = `${API_BASE}${images.registered_rto_photo || '/api/assets/rto-reference-truck.svg'}`;
            const scanPhoto = scan.image_url ? `${API_BASE}${scan.image_url}` : regPhoto;
            const confirmLabel = challan && challan.fine_amount
                ? `CONFIRM VIOLATION → VERIFY CHALLAN (₹${challan.fine_amount.toLocaleString()})`
                : 'CONFIRM VIOLATION & ISSUE CHALLAN';

            container.innerHTML = `
                <div style="background:#16191d; border:1px solid var(--card-border); border-radius:12px; padding:14px; margin-bottom:14px;">
                    <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px; gap:8px; flex-wrap:wrap;">
                        <span class="notif-plate" style="font-size:20px;">${escapeHtml(vehicle.plate_number)}</span>
                        <span class="badge" style="background:rgba(239, 68, 68, 0.2); color:#ef4444; padding:4px 8px; border-radius:6px; font-weight:700; font-size:12px;">
                            ${scan.classification ? escapeHtml(scan.classification.toUpperCase().replace(/_/g, ' ')) : 'VIOLATION'}
                        </span>
                    </div>
                    <div style="font-size:12px; color:var(--text-muted);">${escapeHtml(vehicle.model_name)} • Owner: ${escapeHtml(vehicle.owner_name)} (${escapeHtml(vehicle.owner_phone)})</div>
                </div>

                <h4 style="font-size:12px; color:var(--text-muted); margin-bottom:8px; font-weight:700;">VISUAL PROFILES COMPARISON</h4>
                <div class="photo-compare-box">
                    <div class="photo-card">
                        <img src="${regPhoto}" alt="RTO Base Spec">
                        <div class="photo-card-label">RTO REGISTERED PROFILE</div>
                    </div>
                    <div class="photo-card">
                        <img src="${scanPhoto}" alt="Toll Camera Scan">
                        <div class="photo-card-label">TOLL CAMERA SCAN</div>
                    </div>
                </div>

                <div style="background:#16191d; border:1px solid var(--card-border); border-radius:12px; padding:12px; margin-bottom:14px;">
                    <div style="display:flex; justify-content:space-between; align-items:center;">
                        <span style="font-size:11px; font-weight:700; color:var(--text-muted);">COMPOSITE DEVIATION SCORE</span>
                        <span class="mono-font" style="font-size:20px; font-weight:700; color:var(--primary-color);">${scan.composite_score ?? '--'}%</span>
                    </div>
                </div>

                <h4 style="font-size:12px; color:var(--text-muted); margin-bottom:8px; font-weight:700;">MULTI-SENSOR MEASUREMENTS vs RTO SPEC</h4>
                <div class="telemetry-grid">
                    <div class="telem-item">
                        <div class="telem-label">WEIGHT (WIM)</div>
                        <div class="telem-val" style="color:${scan.weight_deviation_pct > 100 ? '#ef4444' : '#10b981'}">${scan.actual_weight_kg ? scan.actual_weight_kg.toLocaleString() : '--'} kg</div>
                        <div style="font-size:10px; color:var(--text-muted);">Reg: ${vehicle.certified_capacity_kg ? vehicle.certified_capacity_kg.toLocaleString() : '--'} kg (${scan.weight_deviation_pct}%)</div>
                    </div>

                    <div class="telem-item">
                        <div class="telem-label">AXLE COUNT</div>
                        <div class="telem-val" style="color:${scan.axle_deviation_pct > 100 ? '#ef4444' : '#10b981'}">${scan.measured_axle_count} Axles</div>
                        <div style="font-size:10px; color:var(--text-muted);">Reg: ${vehicle.certified_axle_count} Axles (${scan.axle_deviation_pct}%)</div>
                    </div>

                    <div class="telem-item">
                        <div class="telem-label">LiDAR LENGTH</div>
                        <div class="telem-val" style="color:${scan.length_deviation_pct > 100 ? '#ef4444' : '#10b981'}">${scan.measured_length_mm} mm</div>
                        <div style="font-size:10px; color:var(--text-muted);">Reg: ${vehicle.certified_length_mm} mm (${scan.length_deviation_pct}%)</div>
                    </div>

                    <div class="telem-item">
                        <div class="telem-label">IR HEIGHT CURTAIN</div>
                        <div class="telem-val" style="color:${scan.height_deviation_pct > 100 ? '#ef4444' : '#10b981'}">${scan.measured_height_mm} mm</div>
                        <div style="font-size:10px; color:var(--text-muted);">Reg: ${vehicle.certified_height_mm} mm (${scan.height_deviation_pct}%)</div>
                    </div>

                    <div class="telem-item">
                        <div class="telem-label">VOLUME DEVIATION</div>
                        <div class="telem-val">${scan.measured_volume_m3} m³</div>
                        <div style="font-size:10px; color:var(--text-muted);">Reg: ${vehicle.certified_volume_m3} m³ (${scan.volume_deviation_pct}%)</div>
                    </div>

                    <div class="telem-item">
                        <div class="telem-label">CNN SHAPE MATCH</div>
                        <div class="telem-val" style="color:var(--primary-color);">${scan.camera_shape_match_pct ?? 95}%</div>
                        <div style="font-size:10px; color:var(--text-muted);">Visual Profile Match</div>
                    </div>
                </div>

                ${notif.status === 'pending_inspection' ? `
                    <div class="action-buttons-group" id="actionButtonsGroup">
                        <button type="button" class="btn-confirm" id="verifyInspBtn" onclick="promptActionConfirm(${notif.id}, 'verify')">
                            <i class="fa-solid fa-gavel"></i> ${confirmLabel}
                        </button>
                        <button type="button" class="btn-dismiss" id="dismissInspBtn" onclick="promptActionConfirm(${notif.id}, 'dismiss')">
                            <i class="fa-solid fa-xmark"></i> DISMISS (FALSE POSITIVE)
                        </button>
                    </div>
                    <div id="inlineConfirmBox" class="inline-confirm-box hidden"></div>
                ` : `
                    <div style="text-align:center; padding:14px; background:#1e242b; border-radius:10px; font-weight:700; color:${notif.status === 'confirmed' ? '#ef4444' : '#9ca3af'};">
                        STATUS: ${escapeHtml(notif.status.toUpperCase())}
                    </div>
                `}
            `;
        } else {
            container.innerHTML = `<div style="color:var(--status-red);">${escapeHtml(data.error || 'Unable to load inspection.')}</div>`;
        }
    } catch (err) {
        container.innerHTML = '<div style="color:var(--status-red);">Error connecting to inspection backend.</div>';
    }
}

function promptActionConfirm(notifId, actionType) {
    const box = document.getElementById('inlineConfirmBox');
    if (!box) return;
    pendingConfirmAction = actionType;

    const isVerify = actionType === 'verify';
    box.innerHTML = `
        <div>${isVerify
            ? 'Confirm this violation and finalize the enforcement challan?'
            : 'Dismiss this alert as a false positive? No fine will be applied.'
        }</div>
        <div class="inline-confirm-actions">
            <button type="button" style="background:${isVerify ? '#ef4444' : '#ffc933'}; color:${isVerify ? '#fff' : '#000'};"
                onclick="${isVerify ? `actionVerifyViolation(${notifId})` : `actionDismissViolation(${notifId})`}">
                ${isVerify ? 'Yes, Confirm Violation' : 'Yes, Dismiss Alert'}
            </button>
            <button type="button" style="background:#262b33; color:#f3f4f6;" onclick="cancelActionConfirm()">Cancel</button>
        </div>
    `;
    box.classList.remove('hidden');
}

function cancelActionConfirm() {
    pendingConfirmAction = null;
    const box = document.getElementById('inlineConfirmBox');
    if (box) box.classList.add('hidden');
}

async function actionVerifyViolation(notifId) {
    const verifyBtn = document.getElementById('verifyInspBtn');
    const dismissBtn = document.getElementById('dismissInspBtn');
    if (verifyBtn) verifyBtn.disabled = true;
    if (dismissBtn) dismissBtn.disabled = true;

    try {
        const res = await authFetch(`${API_BASE}/api/officer/inspections/${notifId}/verify`, { method: 'POST' });
        const data = await res.json();

        if (res.ok && data.success) {
            showRtoBanner(data.message || 'Violation confirmed and challan verified.', 'success');
            const alertsBtn = document.querySelector('.nav-item[data-view="notificationsView"]');
            showRtoView('notificationsView', alertsBtn);
        } else {
            showRtoBanner(data.error || 'Failed to verify violation.', 'danger');
            if (verifyBtn) verifyBtn.disabled = false;
            if (dismissBtn) dismissBtn.disabled = false;
        }
    } catch (err) {
        showRtoBanner('Connection error verifying violation.', 'danger');
        if (verifyBtn) verifyBtn.disabled = false;
        if (dismissBtn) dismissBtn.disabled = false;
    }
}

async function actionDismissViolation(notifId) {
    const verifyBtn = document.getElementById('verifyInspBtn');
    const dismissBtn = document.getElementById('dismissInspBtn');
    if (verifyBtn) verifyBtn.disabled = true;
    if (dismissBtn) dismissBtn.disabled = true;

    try {
        const res = await authFetch(`${API_BASE}/api/officer/inspections/${notifId}/dismiss`, { method: 'POST' });
        const data = await res.json();

        if (res.ok && data.success) {
            showRtoBanner(data.message || 'Inspection dismissed as false positive.', 'warning');
            const alertsBtn = document.querySelector('.nav-item[data-view="notificationsView"]');
            showRtoView('notificationsView', alertsBtn);
        } else {
            showRtoBanner(data.error || 'Failed to dismiss inspection.', 'danger');
            if (verifyBtn) verifyBtn.disabled = false;
            if (dismissBtn) dismissBtn.disabled = false;
        }
    } catch (err) {
        showRtoBanner('Connection error dismissing inspection.', 'danger');
        if (verifyBtn) verifyBtn.disabled = false;
        if (dismissBtn) dismissBtn.disabled = false;
    }
}

/* ==================== HISTORY VIEW ==================== */
async function loadHistory() {
    if (!currentOfficer) return;
    const listEl = document.getElementById('historyList');
    listEl.innerHTML = '<div class="loading-state"><i class="fa-solid fa-spinner fa-spin"></i> Fetching officer inspection history...</div>';

    try {
        const res = await authFetch(`${API_BASE}/api/officer/history`);
        if (res.status === 401) return;
        const data = await res.json();

        if (data.success && data.history.length > 0) {
            listEl.innerHTML = '';
            data.history.forEach(h => {
                const card = document.createElement('div');
                card.className = 'notif-card read';
                card.style.borderLeftColor = h.status === 'confirmed' ? 'var(--status-red)' : 'var(--text-muted)';

                const time = new Date(h.created_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

                card.innerHTML = `
                    <div class="notif-header">
                        <span class="notif-plate">${escapeHtml(h.plate_number || 'VEHICLE')}</span>
                        <span class="badge" style="background:${h.status === 'confirmed' ? 'rgba(239, 68, 68, 0.2)' : '#262b33'}; color:${h.status === 'confirmed' ? '#ef4444' : '#9ca3af'}; font-size:10px; padding:2px 6px; border-radius:4px;">
                            ${escapeHtml(h.status.toUpperCase())}
                        </span>
                    </div>
                    <div class="notif-msg" style="font-size:11px;">${escapeHtml(h.message)}</div>
                    <div class="notif-footer">
                        <span><i class="fa-solid fa-clock"></i> ${escapeHtml(time)}</span>
                    </div>
                `;
                listEl.appendChild(card);
            });
        } else {
            listEl.innerHTML = '<div class="loading-state"><i class="fa-solid fa-box-archive"></i> No past inspection history found.</div>';
        }
    } catch (err) {
        listEl.innerHTML = '<div class="loading-state" style="color:var(--status-red);">Failed to load history.</div>';
    }
}
