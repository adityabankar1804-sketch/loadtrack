/**
 * LOAD TRACK — Frontend Application Logic
 * Integrates plain HTML/JS with Flask REST API via fetch()
 */

const API_BASE = (() => {
    const configured = (window.LOADTRACK_API_BASE || '').trim().replace(/\/$/, '');
    if (configured) return configured;
    if (window.location.protocol === 'file:') return 'http://localhost:5000';
    return '';
})();

const FALLBACK_PLATE_SVG =
    'data:image/svg+xml;charset=UTF-8,' +
    encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="220" height="100" viewBox="0 0 220 100">' +
        '<rect width="220" height="100" fill="#1a1d21"/>' +
        '<text x="110" y="55" text-anchor="middle" fill="#ffc933" font-family="monospace" font-size="13" font-weight="bold">NO PLATE IMAGE</text>' +
        '</svg>'
    );

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/bmp'];

let selectedSampleFilename = null;
let uploadedFile = null;
let currentTab = 'operatorTab';
let pendingUnregisteredPlate = null;
let vehiclesCache = [];

document.addEventListener('DOMContentLoaded', () => {
    initClock();
    checkServerHealth();
    setInterval(checkServerHealth, 30000);
    initTabs();
    initDropzone();
    initSampleGrid();
    initEventListeners();
    loadDashboardStats();
    loadChallansTable();
    loadTollGateDashboard();
    loadVehiclesTable();
});

/* ==================== UTILITIES ==================== */
function escapeHtml(value) {
    if (value === null || value === undefined) return '';
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/* ==================== SYSTEM CLOCK & HEALTH ==================== */
function initClock() {
    const clockEl = document.getElementById('systemClock');
    const updateTime = () => {
        const now = new Date();
        clockEl.textContent = now.toLocaleTimeString('en-US', { hour12: false });
    };
    updateTime();
    setInterval(updateTime, 1000);
}

async function checkServerHealth() {
    const indicator = document.getElementById('systemStatusIndicator');
    const textEl = document.getElementById('systemStatusText');
    if (!indicator || !textEl) return;

    try {
        const res = await fetch(`${API_BASE}/api/health`);
        const data = await res.json();
        if (res.ok && data.success) {
            indicator.classList.remove('offline');
            textEl.textContent = 'SYSTEM ONLINE';
        } else {
            indicator.classList.add('offline');
            textEl.textContent = 'DB DISCONNECTED';
        }
    } catch (_) {
        indicator.classList.add('offline');
        textEl.textContent = 'SERVER OFFLINE';
    }
}

/* ==================== TAB NAVIGATION ==================== */
function initTabs() {
    const tabs = document.querySelectorAll('.nav-tab');

    window.switchAppTab = (targetId) => {
        const tabBtn = document.querySelector(`.nav-tab[data-tab="${targetId}"]`);
        if (!tabBtn) return;
        tabs.forEach(t => t.classList.remove('active'));
        document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));

        tabBtn.classList.add('active');
        const targetEl = document.getElementById(targetId);
        if (targetEl) targetEl.classList.add('active');
        currentTab = targetId;

        if (targetId === 'rtoTab') {
            loadDashboardStats();
            loadChallansTable();
        } else if (targetId === 'liveDashboardTab') {
            loadTollGateDashboard();
        } else if (targetId === 'vehiclesTab') {
            loadVehiclesTable();
        }
    };

    tabs.forEach(tab => {
        tab.addEventListener('click', () => {
            window.switchAppTab(tab.getAttribute('data-tab'));
        });
    });

    const urlParams = new URLSearchParams(window.location.search);
    const paramTab = urlParams.get('tab');
    const hashTab = window.location.hash.replace('#', '');
    const activeTabTarget = paramTab || hashTab;

    if (activeTabTarget && document.getElementById(activeTabTarget)) {
        window.switchAppTab(activeTabTarget);
    }
}

/* ==================== SAMPLE IMAGES GRID ==================== */
async function initSampleGrid() {
    const gridEl = document.getElementById('sampleGrid');
    try {
        const response = await fetch(`${API_BASE}/api/samples`);
        const data = await response.json();

        if (data.success && data.samples.length > 0) {
            gridEl.innerHTML = '';
            data.samples.forEach(sample => {
                const card = document.createElement('div');
                card.className = 'sample-card';
                card.innerHTML = `
                    <img src="${API_BASE}${escapeHtml(sample.url)}" alt="${escapeHtml(sample.plate)}">
                    <span>${escapeHtml(sample.plate)}</span>
                `;
                card.addEventListener('click', () => selectSampleImage(sample.filename, card));
                gridEl.appendChild(card);
            });
        } else {
            gridEl.innerHTML = '<div class="sample-loading">No sample images available</div>';
        }
    } catch (err) {
        console.error('Failed to load sample images:', err);
        gridEl.innerHTML = '<div class="sample-loading">Samples offline</div>';
    }
}

function selectSampleImage(filename, cardElement) {
    document.querySelectorAll('.sample-card').forEach(c => c.classList.remove('active'));
    cardElement.classList.add('active');
    selectedSampleFilename = filename;
    uploadedFile = null;

    document.getElementById('dropzoneContent').classList.remove('hidden');
    document.getElementById('previewBox').classList.add('hidden');
    document.getElementById('imageInput').value = '';

    const cleanLabel = filename.replace(/\.[^.]+$/, '').replace(/_/g, ' ');
    showToast(`Selected test plate sample: ${cleanLabel}`, 'info');
}

/* ==================== DROPZONE & FILE UPLOAD ==================== */
function initDropzone() {
    const dropzone = document.getElementById('dropzone');
    const imageInput = document.getElementById('imageInput');
    const dropzoneContent = document.getElementById('dropzoneContent');
    const previewBox = document.getElementById('previewBox');
    const removeImgBtn = document.getElementById('removeImgBtn');

    imageInput.addEventListener('change', (e) => {
        if (e.target.files && e.target.files[0]) {
            handleFileSelection(e.target.files[0]);
        }
    });

    ['dragenter', 'dragover'].forEach(evtName => {
        dropzone.addEventListener(evtName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            dropzone.classList.add('drag-over');
        });
    });

    ['dragleave', 'drop'].forEach(evtName => {
        dropzone.addEventListener(evtName, (e) => {
            e.preventDefault();
            e.stopPropagation();
            dropzone.classList.remove('drag-over');
        });
    });

    dropzone.addEventListener('drop', (e) => {
        const files = e.dataTransfer && e.dataTransfer.files;
        if (files && files[0]) {
            handleFileSelection(files[0]);
        }
    });

    removeImgBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        uploadedFile = null;
        imageInput.value = '';
        dropzoneContent.classList.remove('hidden');
        previewBox.classList.add('hidden');
    });
}

function handleFileSelection(file) {
    if (!ALLOWED_IMAGE_TYPES.includes(file.type) && !/\.(jpe?g|png|webp|bmp)$/i.test(file.name)) {
        showToast('Unsupported file format. Upload JPG, PNG, WEBP, or BMP.', 'danger');
        return;
    }
    if (file.size > MAX_IMAGE_BYTES) {
        showToast('Image exceeds 5MB limit. Please choose a smaller image.', 'danger');
        return;
    }

    uploadedFile = file;
    selectedSampleFilename = null;
    document.querySelectorAll('.sample-card').forEach(c => c.classList.remove('active'));

    const reader = new FileReader();
    reader.onload = (e) => {
        document.getElementById('imagePreview').src = e.target.result;
        document.getElementById('dropzoneContent').classList.add('hidden');
        document.getElementById('previewBox').classList.remove('hidden');
    };
    reader.readAsDataURL(file);
}

/* ==================== EVENT LISTENERS ==================== */
function initEventListeners() {
    document.getElementById('autoSimulateBtn').addEventListener('click', () => {
        const weights = [26500, 31000, 35000, 39800, 44500, 48200, 52100];
        const randomWeight = weights[Math.floor(Math.random() * weights.length)];
        document.getElementById('weightInput').value = randomWeight;
        showToast(`Sample weighbridge reading set to ${randomWeight.toLocaleString()} kg`, 'info');
    });

    document.getElementById('scanBtn').addEventListener('click', handleScanVehicle);

    document.getElementById('refreshTableBtn').addEventListener('click', () => {
        loadDashboardStats();
        loadChallansTable();
        showToast('RTO Registry refreshed', 'info');
    });

    document.getElementById('refreshLiveDashboardBtn').addEventListener('click', () => {
        loadTollGateDashboard();
        showToast('Toll Gate Dashboard feeds updated', 'info');
    });

    document.getElementById('statusFilter').addEventListener('change', loadChallansTable);

    document.getElementById('closeModalBtn').addEventListener('click', () => {
        document.getElementById('vehicleModal').classList.add('hidden');
    });
    document.getElementById('vehicleModal').addEventListener('click', (e) => {
        if (e.target.id === 'vehicleModal') {
            document.getElementById('vehicleModal').classList.add('hidden');
        }
    });

    // Vehicle Registry controls
    document.getElementById('openRegisterVehicleBtn').addEventListener('click', () => openVehicleFormModal('create'));
    document.getElementById('refreshVehiclesBtn').addEventListener('click', () => {
        loadVehiclesTable();
        showToast('Vehicle registry refreshed', 'info');
    });
    document.getElementById('vehicleSearchInput').addEventListener('input', () => loadVehiclesTable());

    document.getElementById('closeVehicleFormBtn').addEventListener('click', () => {
        document.getElementById('vehicleFormModal').classList.add('hidden');
    });
    document.getElementById('vehicleFormModal').addEventListener('click', (e) => {
        if (e.target.id === 'vehicleFormModal') {
            document.getElementById('vehicleFormModal').classList.add('hidden');
        }
    });
    document.getElementById('vehicleForm').addEventListener('submit', handleVehicleFormSubmit);

    document.getElementById('registerDetectedBtn').addEventListener('click', () => {
        openVehicleFormModal('create', pendingUnregisteredPlate || '');
    });
}

/* ==================== SCAN VEHICLE FUNCTION ==================== */
async function handleScanVehicle() {
    const scanBtn = document.getElementById('scanBtn');
    const weightInput = document.getElementById('weightInput');
    const manualPlateInput = document.getElementById('manualPlateInput');
    const plazaSelect = document.getElementById('plazaSelect');
    const simModeSelect = document.getElementById('simModeSelect');
    const unregPrompt = document.getElementById('unregisteredPrompt');

    unregPrompt.classList.add('hidden');
    pendingUnregisteredPlate = null;

    const weightVal = parseInt(weightInput.value, 10);
    if (!weightVal || weightVal < 500 || weightVal > 200000) {
        showToast('Enter a valid weighbridge scale weight between 500 and 200,000 kg.', 'warning');
        weightInput.focus();
        return;
    }

    if (!uploadedFile && !selectedSampleFilename && !manualPlateInput.value.trim()) {
        showToast('Select a sample plate, upload an image, or enter a plate number.', 'warning');
        return;
    }

    const formData = new FormData();
    formData.append('weight', weightVal);
    formData.append('toll_plaza', plazaSelect.value);
    formData.append('simulation_mode', simModeSelect.value);

    if (manualPlateInput.value.trim()) {
        formData.append('plate_number', manualPlateInput.value.trim());
    }

    if (uploadedFile) {
        formData.append('image', uploadedFile);
    } else if (selectedSampleFilename) {
        formData.append('sample_filename', selectedSampleFilename);
    }

    scanBtn.disabled = true;
    scanBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> RUNNING OCR & SENSOR AUDIT...';

    try {
        const response = await fetch(`${API_BASE}/api/scan`, {
            method: 'POST',
            body: formData
        });

        const data = await response.json();

        if (response.ok && data.success) {
            renderScanResult(data);
            showToast(`Scan complete for ${data.vehicle.plate_number}. Score: ${data.composite_score}%`, 'success');
            if (data.ocr && !data.ocr.detected_plate && data.ocr.error) {
                showToast(`OCR could not read image; used manual plate: ${data.vehicle.plate_number}`, 'warning');
            }
            loadDashboardStats();
            loadTollGateDashboard();
            loadChallansTable();
            loadVehiclesTable();
        } else if (response.status === 404 && data.code === 'VEHICLE_NOT_REGISTERED') {
            pendingUnregisteredPlate = data.detected_plate;
            document.getElementById('emptyResultState').classList.add('hidden');
            document.getElementById('resultContainer').classList.add('hidden');
            document.getElementById('unregisteredTitle').textContent = `Unregistered Plate: ${data.detected_plate}`;
            document.getElementById('unregisteredDesc').textContent = data.error;
            unregPrompt.classList.remove('hidden');
            document.getElementById('resultBadge').className = 'badge badge-warning';
            document.getElementById('resultBadge').textContent = 'UNREGISTERED VEHICLE';
            showToast(data.error, 'warning');
        } else {
            showToast(data.error || 'Scan processing failed.', 'danger');
        }
    } catch (err) {
        console.error('Scan API Error:', err);
        showToast('Connection error connecting to Flask backend.', 'danger');
    } finally {
        scanBtn.disabled = false;
        scanBtn.innerHTML = '<i class="fa-solid fa-bolt"></i> SCAN VEHICLE &amp; PROCESS SENSORS';
    }
}

/* ==================== RENDER SCAN RESULT ==================== */
function renderScanResult(data) {
    document.getElementById('emptyResultState').classList.add('hidden');
    document.getElementById('unregisteredPrompt').classList.add('hidden');
    document.getElementById('resultContainer').classList.remove('hidden');

    const vehicle = data.vehicle;
    const scan = data.scan;
    const ocr = data.ocr || {};
    const challan = data.challan;

    const badgeEl = document.getElementById('resultBadge');
    if (data.classification === 'underload') {
        badgeEl.className = 'badge badge-success';
        badgeEl.textContent = 'PASSED • UNDERLOAD';
    } else if (data.classification === 'moderate') {
        badgeEl.className = 'badge badge-warning';
        badgeEl.textContent = 'PASSED • MODERATE';
    } else if (data.classification === 'overload_modification_flag') {
        badgeEl.className = 'badge badge-danger';
        badgeEl.textContent = 'FLAGGED • STRUCTURAL MODIFICATION';
    } else {
        badgeEl.className = 'badge badge-danger';
        badgeEl.textContent = 'VIOLATION • OVERLOAD';
    }

    document.getElementById('resultPlateNumber').textContent = vehicle.plate_number;
    const ocrTagEl = document.getElementById('resultOcrTag');
    const confEl = document.getElementById('resultConfidence');

    if (ocr.detected_plate) {
        const confPct = ocr.confidence ? Math.round(ocr.confidence * 100) : 0;
        ocrTagEl.textContent = 'OCR DETECTED';
        confEl.innerHTML = `<i class="fa-solid fa-microchip"></i> OCR Match (${confPct}% confidence) • Raw: ${escapeHtml(ocr.raw_text || ocr.detected_plate)}`;
    } else {
        ocrTagEl.textContent = 'MANUAL ENTRY';
        confEl.innerHTML = `<i class="fa-solid fa-keyboard"></i> Matched via Manual Plate Entry`;
    }

    const plateImg = document.getElementById('resultPlateImg');
    plateImg.src = ocr.image_url ? `${API_BASE}${ocr.image_url}` : FALLBACK_PLATE_SVG;

    document.getElementById('compositeScoreVal').textContent = `${scan.composite_score}%`;

    document.getElementById('resModel').textContent = vehicle.model_name;
    document.getElementById('resOwner').textContent = vehicle.owner_name;
    document.getElementById('resCapacity').textContent = `${vehicle.certified_capacity_kg.toLocaleString()} kg`;
    document.getElementById('resDimensions').textContent =
        `${vehicle.certified_length_mm}×${vehicle.certified_width_mm}×${vehicle.certified_height_mm}mm (${vehicle.certified_axle_count} Axles)`;

    document.getElementById('sensorWeight').textContent = `${scan.actual_weight_kg.toLocaleString()} kg (${scan.weight_deviation_pct}%)`;
    document.getElementById('sensorAxles').textContent = `${scan.measured_axle_count} Axles (${scan.axle_deviation_pct}%)`;
    document.getElementById('sensorLength').textContent = `${scan.measured_length_mm} mm (${scan.length_deviation_pct}%)`;
    document.getElementById('sensorHeight').textContent = `${scan.measured_height_mm} mm (${scan.height_deviation_pct}%)`;
    document.getElementById('sensorVolume').textContent = `${scan.measured_volume_m3} m³ (${scan.volume_deviation_pct}%)`;
    document.getElementById('sensorShapeMatch').textContent = `${scan.camera_shape_match_pct}% Match`;

    const pct = scan.weight_deviation_pct ?? scan.load_percentage ?? data.load_percentage ?? 0;
    document.getElementById('resLoadPct').textContent = `${pct}%`;
    document.getElementById('resActualWeight').textContent = `${scan.actual_weight_kg.toLocaleString()} kg`;
    document.getElementById('resCertifiedWeight').textContent = `${vehicle.certified_capacity_kg.toLocaleString()} kg`;

    const fillBar = document.getElementById('meterBarFill');
    const capPct = Math.min(135, Math.max(0, pct));
    fillBar.style.width = `${(capPct / 135) * 100}%`;

    const cardEl = document.getElementById('classificationCard');
    const iconEl = document.getElementById('classIcon');
    const titleEl = document.getElementById('classTitle');
    const descEl = document.getElementById('classDesc');

    if (data.classification === 'underload') {
        cardEl.className = 'classification-card underload mt-16';
        iconEl.innerHTML = '<i class="fa-solid fa-circle-check"></i>';
        titleEl.textContent = 'COMPLIANT LOAD (UNDERLOAD)';
        descEl.textContent = `Vehicle load and dimensions are within certified limits (Score: ${scan.composite_score}%).`;
    } else if (data.classification === 'moderate') {
        cardEl.className = 'classification-card moderate mt-16';
        iconEl.innerHTML = '<i class="fa-solid fa-circle-exclamation"></i>';
        titleEl.textContent = 'NEAR CAPACITY (MODERATE)';
        descEl.textContent = `Vehicle operating near rated specs (Score: ${scan.composite_score}%). Cleared without penalty.`;
    } else if (data.classification === 'overload_modification_flag') {
        cardEl.className = 'classification-card overload mt-16';
        iconEl.innerHTML = '<i class="fa-solid fa-triangle-exclamation"></i>';
        titleEl.textContent = 'STRUCTURAL MODIFICATION & OVERLOAD FLAGGED';
        descEl.textContent = `Critical parameter deviation detected (Score: ${scan.composite_score}%). Flagged for RTO Officer inspection & penalty.`;
    } else {
        cardEl.className = 'classification-card overload mt-16';
        iconEl.innerHTML = '<i class="fa-solid fa-triangle-exclamation"></i>';
        titleEl.textContent = 'ILLEGAL OVERLOAD DETECTED';
        descEl.textContent = `Vehicle weight exceeds certified GVW capacity (${pct}%). Automated challan issued.`;
    }

    const challanBox = document.getElementById('challanAlertBox');
    if (challan) {
        challanBox.classList.remove('hidden');
        document.getElementById('chOffense').textContent =
            challan.offense_number === 1 ? '1st Offense' : `Repeat Offense (#${challan.offense_number})`;
        document.getElementById('chFine').textContent = `₹${challan.fine_amount.toLocaleString()}`;
        document.getElementById('chStatus').textContent = challan.status.replace(/_/g, ' ').toUpperCase();
        document.getElementById('chStatus').className =
            challan.status === 'escalated' ? 'badge badge-danger' : 'badge badge-warning';

        const smsEl = document.getElementById('chSms');
        if (smsEl) {
            const smsInfo = challan.sms_dispatch || {};
            const isReal = smsInfo.mode === 'real_twilio';
            const label = isReal
                ? 'TWILIO SMS DISPATCHED'
                : smsInfo.fallback
                    ? 'SIMULATED FALLBACK (TWILIO ERR)'
                    : 'SIMULATED SMS DISPATCHED';
            smsEl.innerHTML = `<i class="fa-solid fa-paper-plane"></i> ${label}`;
            smsEl.className = isReal ? 'sms-badge sms-real' : 'sms-badge';
        }
    } else {
        challanBox.classList.add('hidden');
    }
}

/* ==================== TOLL GATE LIVE DASHBOARD TABLE ==================== */
async function loadTollGateDashboard() {
    const tbody = document.getElementById('tollDashboardTbody');
    if (!tbody) return;

    try {
        const res = await fetch(`${API_BASE}/api/scans?limit=30`);
        const data = await res.json();

        const scans = (data.success && Array.isArray(data.scans)) ? data.scans : [];
        updateLaneSummaryCards(scans);

        const syncEl = document.getElementById('liveSyncStatus');
        if (syncEl) {
            syncEl.innerHTML = `<i class="fa-solid fa-clock"></i> Synced: ${new Date().toLocaleTimeString()}`;
        }

        if (scans.length > 0) {
            tbody.innerHTML = '';
            scans.forEach(s => {
                const tr = document.createElement('tr');
                let rowStyle = '';
                let classBadge = '';

                if (s.classification === 'underload' || s.classification === 'false_positive') {
                    rowStyle = 'border-left: 4px solid #22c55e; background: rgba(34, 197, 94, 0.05);';
                    classBadge = s.classification === 'false_positive'
                        ? '<span class="badge badge-neutral">Dismissed</span>'
                        : '<span class="badge badge-success">Underload</span>';
                } else if (s.classification === 'moderate') {
                    rowStyle = 'border-left: 4px solid #eab308; background: rgba(234, 179, 8, 0.05);';
                    classBadge = '<span class="badge badge-warning">Moderate</span>';
                } else if (s.classification === 'overload_modification_flag') {
                    rowStyle = 'border-left: 4px solid #ef4444; background: rgba(239, 68, 68, 0.10);';
                    classBadge = '<span class="badge badge-danger"><i class="fa-solid fa-triangle-exclamation"></i> Modification Flag</span>';
                } else {
                    rowStyle = 'border-left: 4px solid #ef4444; background: rgba(239, 68, 68, 0.08);';
                    classBadge = '<span class="badge badge-danger">Overload</span>';
                }

                tr.style.cssText = rowStyle;
                tr.setAttribute('data-scan-id', s.id);
                const isRechecked = Boolean(s.recheck_flag);

                tr.innerHTML = `
                    <td>
                        <strong class="mono-font" style="font-size:14px; color:var(--accent-yellow);">${escapeHtml(s.plate_number)}</strong>
                        <div style="font-size:11px; color:var(--text-muted);">${escapeHtml(s.model_name || 'Commercial Truck')}</div>
                    </td>
                    <td class="mono-font"><strong>${s.weight_deviation_pct}%</strong></td>
                    <td class="mono-font">${s.axle_deviation_pct}%</td>
                    <td class="mono-font">${s.length_deviation_pct}%</td>
                    <td class="mono-font">${s.height_deviation_pct}%</td>
                    <td class="mono-font">${s.volume_deviation_pct}%</td>
                    <td class="mono-font" style="font-size:14px; font-weight:700;">${s.composite_score}%</td>
                    <td>${classBadge}</td>
                    <td>
                        <div style="display:flex; gap:6px; align-items:center;">
                            <button type="button" class="btn btn-secondary btn-sm" onclick="toggleDetailRow(${s.id}, event)" title="View sensor breakdown">
                                <i class="fa-solid fa-circle-info"></i> Details
                            </button>
                            <button type="button" class="btn btn-warning btn-sm" id="recheckBtn_${s.id}" onclick="flagForRecheck(${s.id}, event)" ${isRechecked ? 'disabled' : ''}>
                                ${isRechecked ? '<i class="fa-solid fa-check-double"></i> Flagged' : '<i class="fa-solid fa-flag"></i> Flag Re-check'}
                            </button>
                        </div>
                    </td>
                `;
                tbody.appendChild(tr);

                const detailTr = document.createElement('tr');
                detailTr.id = `detailRow_${s.id}`;
                detailTr.className = 'detail-drawer-row hidden';
                detailTr.innerHTML = `
                    <td colspan="9" class="detail-drawer-cell">
                        <div class="detail-drawer-grid">
                            <div>
                                <img src="${s.image_url ? (API_BASE + escapeHtml(s.image_url)) : FALLBACK_PLATE_SVG}"
                                     alt="Camera Scan" class="detail-drawer-img">
                                <div class="detail-drawer-caption">
                                    Toll Camera Capture • ${escapeHtml(s.toll_plaza)}
                                </div>
                            </div>
                            <div>
                                <h4 class="mono-font detail-drawer-title">
                                    FULL SENSOR TELEMETRY &amp; BREAKDOWN — SCAN #${s.id}
                                </h4>
                                <div class="detail-metrics-grid">
                                    <div class="detail-metric-card">
                                        <div class="detail-metric-label">WEIGHBRIDGE (WIM)</div>
                                        <div><strong>${s.actual_weight_kg ? s.actual_weight_kg.toLocaleString() : '--'} kg</strong> / ${s.certified_capacity_kg ? s.certified_capacity_kg.toLocaleString() : '--'} kg</div>
                                        <div style="color:${s.weight_deviation_pct > 100 ? '#ef4444' : '#22c55e'}; font-weight:700;">Dev: ${s.weight_deviation_pct}%</div>
                                    </div>
                                    <div class="detail-metric-card">
                                        <div class="detail-metric-label">AXLE COUNTER</div>
                                        <div><strong>${s.measured_axle_count} Axles</strong> / Reg: ${s.certified_axle_count || 3}</div>
                                        <div style="color:${s.axle_deviation_pct > 100 ? '#ef4444' : '#22c55e'}; font-weight:700;">Dev: ${s.axle_deviation_pct}%</div>
                                    </div>
                                    <div class="detail-metric-card">
                                        <div class="detail-metric-label">LiDAR LENGTH × WIDTH</div>
                                        <div><strong>${s.measured_length_mm} × ${s.measured_width_mm} mm</strong></div>
                                        <div style="color:${s.length_deviation_pct > 100 ? '#ef4444' : '#22c55e'}; font-weight:700;">Len Dev: ${s.length_deviation_pct}%</div>
                                    </div>
                                    <div class="detail-metric-card">
                                        <div class="detail-metric-label">IR HEIGHT CURTAIN</div>
                                        <div><strong>${s.measured_height_mm} mm</strong> / Reg: ${s.certified_height_mm || 3800}mm</div>
                                        <div style="color:${s.height_deviation_pct > 100 ? '#ef4444' : '#22c55e'}; font-weight:700;">Dev: ${s.height_deviation_pct}%</div>
                                    </div>
                                    <div class="detail-metric-card">
                                        <div class="detail-metric-label">VOLUME &amp; CLEARANCE</div>
                                        <div><strong>${s.measured_volume_m3 || '--'} m³</strong> | Clearance: ${s.measured_ground_clearance_mm || 290}mm</div>
                                        <div style="color:${s.volume_deviation_pct > 100 ? '#ef4444' : '#22c55e'}; font-weight:700;">Vol Dev: ${s.volume_deviation_pct}%</div>
                                    </div>
                                    <div class="detail-metric-card">
                                        <div class="detail-metric-label">CNN VISUAL SHAPE MATCH</div>
                                        <div style="font-size:16px; font-weight:700; color:var(--accent-yellow);">${s.camera_shape_match_pct || 95.0}% Match</div>
                                        <div style="font-size:10px; color:var(--text-muted);">Against RTO Base Profile</div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </td>
                `;
                tbody.appendChild(detailTr);
            });
        } else {
            tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:30px; color:var(--text-muted);">No scan records present on toll gate dashboard.</td></tr>';
        }
    } catch (err) {
        console.error('Error loading toll gate dashboard:', err);
        tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; color:var(--status-red);">Failed to fetch live toll dashboard feeds.</td></tr>';
    }
}

function updateLaneSummaryCards(scans) {
    const compliant = scans.filter(s => s.classification === 'underload' || s.classification === 'false_positive').length;
    const moderate = scans.filter(s => s.classification === 'moderate').length;
    const violations = scans.filter(s => s.classification === 'overload' || s.classification === 'overload_modification_flag');
    const rechecks = scans.filter(s => Boolean(s.recheck_flag)).length;

    const setEl = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = val;
    };
    setEl('laneCompliantCount', `${compliant} Scans`);
    setEl('laneModerateCount', `${moderate} Scans`);
    setEl('laneViolationCount', `${violations.length} Flagged`);
    setEl('laneLatestFlagged', violations.length > 0 ? violations[0].plate_number : 'None');
    setEl('laneRecheckCount', `${rechecks} Pending`);
    setEl('laneTotalCount', `${scans.length} Recent`);
}

function toggleDetailRow(scanId, event) {
    if (event) event.stopPropagation();
    const detailRow = document.getElementById(`detailRow_${scanId}`);
    if (detailRow) detailRow.classList.toggle('hidden');
}

async function flagForRecheck(scanId, event) {
    if (event) event.stopPropagation();
    const btn = document.getElementById(`recheckBtn_${scanId}`);
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Flagging...';
    }

    try {
        const response = await fetch(`${API_BASE}/api/scan/${scanId}/recheck`, { method: 'POST' });
        const data = await response.json();

        if (response.ok && data.success) {
            showToast(`Scan #${scanId} flagged for human officer review!`, 'warning');
            if (btn) btn.innerHTML = '<i class="fa-solid fa-check-double"></i> Flagged';
            loadTollGateDashboard();
        } else {
            showToast(data.error || 'Failed to flag scan.', 'danger');
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = '<i class="fa-solid fa-flag"></i> Flag Re-check';
            }
        }
    } catch (err) {
        console.error('Flag recheck error:', err);
        showToast('Error flagging scan for re-check.', 'danger');
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-flag"></i> Flag Re-check';
        }
    }
}

/* ==================== RTO DASHBOARD STATS ==================== */
async function loadDashboardStats() {
    try {
        const res = await fetch(`${API_BASE}/api/stats`);
        const data = await res.json();
        if (data.success) {
            const stats = data.stats;
            document.getElementById('statScanned').textContent = stats.scanned_today;
            document.getElementById('statOverloads').textContent = stats.overloads_today;
            document.getElementById('statChallans').textContent = stats.active_challans;
            document.getElementById('statSeizures').textContent = stats.seizure_orders;
        }
    } catch (err) {
        console.error('Failed to load stats:', err);
    }
}

/* ==================== CHALLANS TABLE ==================== */
async function loadChallansTable() {
    const tbody = document.getElementById('challansTbody');
    const filterVal = document.getElementById('statusFilter').value;

    try {
        let url = `${API_BASE}/api/challans`;
        if (filterVal) url += `?status=${encodeURIComponent(filterVal)}`;

        const res = await fetch(url);
        const data = await res.json();

        if (data.success && data.challans.length > 0) {
            tbody.innerHTML = '';
            data.challans.forEach(c => {
                const tr = document.createElement('tr');
                const formattedDate = new Date(c.created_at).toLocaleString('en-IN', {
                    day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit'
                });

                let statusBadge = '';
                if (c.status === 'pending_rto_verification') {
                    statusBadge = '<span class="badge badge-warning">PENDING RTO</span>';
                } else if (c.status === 'confirmed') {
                    statusBadge = '<span class="badge badge-success">CONFIRMED</span>';
                } else if (c.status === 'dismissed') {
                    statusBadge = '<span class="badge badge-neutral">DISMISSED</span>';
                } else {
                    statusBadge = '<span class="badge badge-danger">ESCALATED / SEIZURE</span>';
                }

                const safePlate = escapeHtml(c.plate_number);

                tr.innerHTML = `
                    <td class="mono-font">#CH-${c.id}</td>
                    <td>
                        <a href="#" class="plate-link mono-font" onclick="openVehicleModal('${safePlate}'); return false;">
                            ${safePlate}
                        </a>
                    </td>
                    <td>${escapeHtml(c.model_name || '--')}</td>
                    <td>
                        <strong class="mono-font">${c.actual_weight_kg ? c.actual_weight_kg.toLocaleString() : '--'} kg</strong>
                        <div style="font-size:10px; color:var(--text-muted);">Score: ${c.composite_score ?? c.load_percentage ?? '--'}%</div>
                    </td>
                    <td><span class="badge badge-neutral">Offense #${c.offense_number}</span></td>
                    <td class="mono-font price-tag">₹${c.fine_amount.toLocaleString()}</td>
                    <td>${statusBadge}</td>
                    <td style="font-size:11px; color:var(--text-muted);">${escapeHtml(formattedDate)}</td>
                    <td>
                        ${c.status === 'pending_rto_verification'
                            ? `<button type="button" class="btn btn-secondary btn-sm" id="verifyBtn_${c.id}" onclick="verifyChallan(${c.id})"><i class="fa-solid fa-check"></i> Verify</button>`
                            : `<span style="font-size:11px; color:var(--status-green);"><i class="fa-solid fa-circle-check"></i> Processed</span>`
                        }
                    </td>
                `;
                tbody.appendChild(tr);
            });
        } else {
            tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; padding:30px; color:var(--text-muted);">No challan records found matching selected filter.</td></tr>';
        }
    } catch (err) {
        console.error('Error loading table:', err);
        tbody.innerHTML = '<tr><td colspan="9" style="text-align:center; color:var(--status-red);">Failed to connect to backend server.</td></tr>';
    }
}

async function verifyChallan(challanId) {
    const btn = document.getElementById(`verifyBtn_${challanId}`);
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Verifying...';
    }

    try {
        const response = await fetch(`${API_BASE}/api/challans/${challanId}/verify`, { method: 'POST' });
        const data = await response.json();

        if (response.ok && data.success) {
            showToast(`Challan #${challanId} verified & confirmed by RTO officer.`, 'success');
            loadDashboardStats();
            loadChallansTable();
            loadVehiclesTable();
        } else {
            showToast(data.error || 'Verification failed.', 'danger');
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = '<i class="fa-solid fa-check"></i> Verify';
            }
        }
    } catch (err) {
        console.error('Verify error:', err);
        showToast('Error verifying challan.', 'danger');
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-check"></i> Verify';
        }
    }
}

/* ==================== VEHICLE REGISTRY & MANAGEMENT ==================== */
async function loadVehiclesTable() {
    const tbody = document.getElementById('vehiclesTbody');
    const searchInput = document.getElementById('vehicleSearchInput');
    if (!tbody) return;

    const search = searchInput ? searchInput.value.trim() : '';
    try {
        const url = search
            ? `${API_BASE}/api/vehicles?search=${encodeURIComponent(search)}`
            : `${API_BASE}/api/vehicles`;
        const res = await fetch(url);
        const data = await res.json();

        if (data.success && data.vehicles.length > 0) {
            vehiclesCache = data.vehicles;
            tbody.innerHTML = '';
            data.vehicles.forEach(v => {
                const tr = document.createElement('tr');
                const safePlate = escapeHtml(v.plate_number);

                let statusBadge = '<span class="badge badge-success">COMPLIANT</span>';
                if (v.status === '1st_offense') statusBadge = '<span class="badge badge-warning">1ST OFFENSE</span>';
                else if (v.status === 'escalated' || v.status === 'seized') statusBadge = '<span class="badge badge-danger">ESCALATED</span>';

                tr.innerHTML = `
                    <td>
                        <a href="#" class="plate-link mono-font" onclick="openVehicleModal('${safePlate}'); return false;">${safePlate}</a>
                    </td>
                    <td>
                        <strong>${escapeHtml(v.model_name)}</strong>
                        <div style="font-size:11px; color:var(--text-muted);">${escapeHtml(v.manufacturer)}</div>
                    </td>
                    <td class="mono-font"><strong>${v.certified_capacity_kg.toLocaleString()} kg</strong></td>
                    <td class="mono-font" style="font-size:11px;">
                        ${v.certified_length_mm}×${v.certified_width_mm}×${v.certified_height_mm}mm<br>
                        <span style="color:var(--text-muted);">${v.certified_axle_count} Axles • ${v.certified_volume_m3} m³</span>
                    </td>
                    <td>
                        <div>${escapeHtml(v.owner_name)}</div>
                        <div class="mono-font" style="font-size:11px; color:var(--text-muted);">${escapeHtml(v.owner_phone)}</div>
                    </td>
                    <td class="mono-font">${v.violation_count}</td>
                    <td>${statusBadge}</td>
                    <td>
                        <div style="display:flex; gap:6px; align-items:center;">
                            <button type="button" class="btn btn-secondary btn-sm" onclick="openVehicleModal('${safePlate}')">
                                <i class="fa-solid fa-eye"></i> Dossier
                            </button>
                            <button type="button" class="btn btn-warning btn-sm" onclick="openEditVehicleByPlate('${safePlate}')">
                                <i class="fa-solid fa-pen"></i> Edit
                            </button>
                        </div>
                    </td>
                `;
                tbody.appendChild(tr);
            });
        } else {
            tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; padding:30px; color:var(--text-muted);">No matching registered vehicles found.</td></tr>';
        }
    } catch (err) {
        console.error('Error loading vehicles:', err);
        tbody.innerHTML = '<tr><td colspan="8" style="text-align:center; color:var(--status-red);">Failed to load vehicle database.</td></tr>';
    }
}

function openEditVehicleByPlate(plateNumber) {
    const vehicle = vehiclesCache.find(v => v.plate_number === plateNumber);
    if (vehicle) openVehicleFormModal('edit', plateNumber, vehicle);
}

function openVehicleFormModal(mode, platePrefill = '', vehicle = null) {
    const modal = document.getElementById('vehicleFormModal');
    const titleEl = document.getElementById('vehicleFormTitle');
    const modeInput = document.getElementById('vfMode');
    const plateInput = document.getElementById('vfPlate');

    modeInput.value = mode;
    if (mode === 'edit' && vehicle) {
        titleEl.innerHTML = `<i class="fa-solid fa-pen"></i> EDIT VEHICLE — ${escapeHtml(vehicle.plate_number)}`;
        plateInput.value = vehicle.plate_number;
        plateInput.disabled = true;
        document.getElementById('vfCapacity').value = vehicle.certified_capacity_kg;
        document.getElementById('vfModel').value = vehicle.model_name;
        document.getElementById('vfManufacturer').value = vehicle.manufacturer;
        document.getElementById('vfOwner').value = vehicle.owner_name;
        document.getElementById('vfPhone').value = vehicle.owner_phone;
        document.getElementById('vfLength').value = vehicle.certified_length_mm;
        document.getElementById('vfWidth').value = vehicle.certified_width_mm;
        document.getElementById('vfHeight').value = vehicle.certified_height_mm;
        document.getElementById('vfAxles').value = vehicle.certified_axle_count;
    } else {
        titleEl.innerHTML = '<i class="fa-solid fa-plus"></i> REGISTER NEW VEHICLE';
        document.getElementById('vehicleForm').reset();
        plateInput.disabled = false;
        plateInput.value = platePrefill || '';
        document.getElementById('vfLength').value = 10500;
        document.getElementById('vfWidth').value = 2500;
        document.getElementById('vfHeight').value = 3800;
        document.getElementById('vfAxles').value = 3;
    }

    modal.classList.remove('hidden');
}

async function handleVehicleFormSubmit(e) {
    e.preventDefault();
    const submitBtn = document.getElementById('vfSubmitBtn');
    const mode = document.getElementById('vfMode').value;
    const plate = document.getElementById('vfPlate').value.trim();

    const payload = {
        plate_number: plate,
        certified_capacity_kg: parseInt(document.getElementById('vfCapacity').value, 10),
        model_name: document.getElementById('vfModel').value.trim(),
        manufacturer: document.getElementById('vfManufacturer').value.trim(),
        owner_name: document.getElementById('vfOwner').value.trim(),
        owner_phone: document.getElementById('vfPhone').value.trim(),
        certified_length_mm: parseInt(document.getElementById('vfLength').value, 10),
        certified_width_mm: parseInt(document.getElementById('vfWidth').value, 10),
        certified_height_mm: parseInt(document.getElementById('vfHeight').value, 10),
        certified_axle_count: parseInt(document.getElementById('vfAxles').value, 10)
    };

    submitBtn.disabled = true;
    submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> SAVING...';

    try {
        const url = mode === 'edit'
            ? `${API_BASE}/api/vehicles/${encodeURIComponent(plate)}`
            : `${API_BASE}/api/vehicles`;
        const method = mode === 'edit' ? 'PUT' : 'POST';

        const res = await fetch(url, {
            method,
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await res.json();

        if (res.ok && data.success) {
            showToast(data.message, 'success');
            document.getElementById('vehicleFormModal').classList.add('hidden');
            if (mode === 'create' && pendingUnregisteredPlate) {
                document.getElementById('manualPlateInput').value = data.vehicle.plate_number;
                document.getElementById('unregisteredPrompt').classList.add('hidden');
                pendingUnregisteredPlate = null;
            }
            loadVehiclesTable();
        } else {
            showToast(data.error || 'Failed to save vehicle.', 'danger');
        }
    } catch (err) {
        console.error('Save vehicle error:', err);
        showToast('Connection error saving vehicle.', 'danger');
    } finally {
        submitBtn.disabled = false;
        submitBtn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> SAVE VEHICLE RECORD';
    }
}

/* ==================== VEHICLE DOSSIER MODAL ==================== */
async function openVehicleModal(plateNumber) {
    const modal = document.getElementById('vehicleModal');
    const modalBody = document.getElementById('modalBody');
    modal.classList.remove('hidden');
    modalBody.innerHTML = '<div class="modal-loading"><i class="fa-solid fa-spinner fa-spin"></i> Fetching vehicle audit dossier...</div>';

    try {
        const res = await fetch(`${API_BASE}/api/vehicles/${encodeURIComponent(plateNumber)}`);
        const data = await res.json();

        if (data.success) {
            const v = data.vehicle;
            const scans = data.scans;
            const challans = data.challans;

            const historyHtml = `
                <div style="margin-bottom:16px; background:#181b1e; padding:14px; border-radius:6px; border:1px solid var(--border-color);">
                    <h4 class="mono-font" style="color:var(--accent-yellow); font-size:20px;">${escapeHtml(v.plate_number)}</h4>
                    <p style="font-size:13px; color:var(--text-muted);">${escapeHtml(v.model_name)} (${escapeHtml(v.manufacturer)})</p>
                    <div class="modal-specs-grid">
                        <div><strong>Owner:</strong> ${escapeHtml(v.owner_name)}</div>
                        <div><strong>Phone:</strong> ${escapeHtml(v.owner_phone)}</div>
                        <div><strong>Certified Specs:</strong> ${v.certified_length_mm}×${v.certified_width_mm}×${v.certified_height_mm}mm (${v.certified_axle_count} Axles)</div>
                        <div><strong>GVW Capacity:</strong> ${v.certified_capacity_kg.toLocaleString()} kg</div>
                        <div><strong>Violation Count:</strong> ${v.violation_count}</div>
                        <div><strong>Status:</strong> ${escapeHtml(v.status)}</div>
                    </div>
                </div>

                <h4 style="font-family:var(--font-heading); margin-bottom:10px;">MULTI-SENSOR SCAN HISTORY (${scans.length})</h4>
                <div class="table-responsive" style="max-height:180px; overflow-y:auto; margin-bottom:16px;">
                    <table class="data-table" style="font-size:11px;">
                        <thead>
                            <tr><th>Time</th><th>Weight</th><th>Axles</th><th>Dimensions</th><th>Score</th><th>Class</th></tr>
                        </thead>
                        <tbody>
                            ${scans.length === 0 ? '<tr><td colspan="6" style="text-align:center; color:var(--text-muted);">No scans recorded yet.</td></tr>' : scans.map(s => `
                                <tr>
                                    <td>${escapeHtml(new Date(s.timestamp).toLocaleString('en-IN'))}</td>
                                    <td class="mono-font">${s.actual_weight_kg.toLocaleString()} kg</td>
                                    <td class="mono-font">${s.measured_axle_count}</td>
                                    <td class="mono-font">${s.measured_length_mm}×${s.measured_height_mm}mm</td>
                                    <td class="mono-font" style="font-weight:700;">${s.composite_score}%</td>
                                    <td><span class="badge badge-${s.classification.includes('overload') ? 'danger' : s.classification === 'moderate' ? 'warning' : 'success'}">${escapeHtml(s.classification)}</span></td>
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                </div>

                <h4 style="font-family:var(--font-heading); margin-bottom:10px;">CHALLAN RECORD (${challans.length})</h4>
                <div class="table-responsive">
                    ${challans.length === 0 ? '<p style="font-size:12px; color:var(--text-muted);">No challans issued for this vehicle.</p>' : `
                        <table class="data-table" style="font-size:11px;">
                            <thead><tr><th>ID</th><th>Offense</th><th>Fine</th><th>Status</th></tr></thead>
                            <tbody>
                                ${challans.map(c => `
                                    <tr>
                                        <td class="mono-font">#CH-${c.id}</td>
                                        <td>Offense #${c.offense_number}</td>
                                        <td class="mono-font price-tag">₹${c.fine_amount.toLocaleString()}</td>
                                        <td>${escapeHtml(c.status)}</td>
                                    </tr>
                                `).join('')}
                            </tbody>
                        </table>
                    `}
                </div>
            `;
            modalBody.innerHTML = historyHtml;
        } else {
            modalBody.innerHTML = `<div style="color:var(--status-red);">${escapeHtml(data.error)}</div>`;
        }
    } catch (err) {
        modalBody.innerHTML = '<div style="color:var(--status-red);">Failed to connect to backend server.</div>';
    }
}

/* ==================== TOAST NOTIFICATIONS ==================== */
function showToast(message, type = 'info') {
    const container = document.getElementById('toastContainer');
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;

    let icon = 'fa-circle-info';
    if (type === 'success') icon = 'fa-circle-check';
    if (type === 'warning') icon = 'fa-triangle-exclamation';
    if (type === 'danger') icon = 'fa-circle-xmark';

    toast.innerHTML = `<i class="fa-solid ${icon}"></i> <span>${escapeHtml(message)}</span>`;
    container.appendChild(toast);

    setTimeout(() => {
        toast.style.opacity = '0';
        setTimeout(() => toast.remove(), 300);
    }, 4000);
}
