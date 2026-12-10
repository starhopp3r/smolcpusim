import { assemble, disassembleWord, AssemblyError, PRESET_PROGRAMS } from './smolcpu_asm.js';
import { createCustomSelect } from './custom_select.js';

const $ = (id) => document.getElementById(id);

const hex2 = (v) => ((v ?? 0) & 0xff).toString(16).toUpperCase().padStart(2, '0');
const hex3 = (v) => ((v ?? 0) & 0xfff).toString(16).toUpperCase().padStart(3, '0');
const hex4 = (v) => ((v ?? 0) & 0xffff).toString(16).toUpperCase().padStart(4, '0');
const hex6 = (v) => ((v ?? 0) & 0xffffff).toString(16).toUpperCase().padStart(6, '0');

const PMOD_PINS = [
    { pmod: 'P1', name: 'CS0', sub: 'FLASH', bit: 0, key: 'csFlash', csKey: 'flash' },
    { pmod: 'P2', name: 'SD0', sub: 'MOSI',  bit: 1, key: 'mosi',    csKey: null },
    { pmod: 'P3', name: 'SD1', sub: 'MISO',  bit: 2, key: 'miso',    csKey: null },
    { pmod: 'P4', name: 'SCK', sub: 'CLK',   bit: 3, key: 'sck',     csKey: null },
    { pmod: 'P5', name: 'SD2', sub: 'WP#',   bit: 4, key: 'sd2',     csKey: null },
    { pmod: 'P6', name: 'SD3', sub: 'HLD#',  bit: 5, key: 'sd3',     csKey: null },
    { pmod: 'P7', name: 'CS1', sub: 'RAM_A', bit: 6, key: 'csRamA',  csKey: 'ramA' },
    { pmod: 'P8', name: 'CS2', sub: 'RAM_B', bit: 7, key: 'csRamB',  csKey: 'ramB' },
];

function escapeHtml(str) {
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

function stopHeaderDragPropagation(el) {
    if (!el) return;
    el.addEventListener('mousedown', (e) => e.stopPropagation());
}

export function initQspiAndAsmUI(viewer, { forceShowPanel, forceHidePanel, simStore }) {
    // Prevent draggable.js panel-header mousedown handler from blocking buttons/selects
    stopHeaderDragPropagation($('qspiEnableBtn'));
    stopHeaderDragPropagation($('asmPresetSelect'));
    stopHeaderDragPropagation($('close-qspiPanel'));
    stopHeaderDragPropagation($('close-asmPanel'));

    // Internal UI State
    let lastQspi = null;
    let activeTab = 'log';
    let ramAPage = 0;
    let ramBPage = 0;
    let isFlashed = false;
    let lastAssembled = null;
    let highlightedPc = null;
    let listingRowByPc = new Map();
    let lastLineCount = 0;
    let lastLogSig = '';
    let lastUoOutVal = -1;
    let lastDebugMode = -1;
    let lastHaltBit = -1;
    let lastEnabledState = null;
    let lastActiveChip = null;
    let lastActiveDevKey = null;
    let lastActiveDevTime = 0;
    let prevBusTotals = { flash: 0, ramA: 0, ramB: 0 };
    let lastCycleCount = -1;
    let lastViolationText = null;
    let lastStatsSig = '';

    const autoState = {
        qspiOpened: false,
        asmOpened: false,
        autoFlashed: false,
        isSmolCpu: false,
        hasQspiPmod: false,
    };

    // MARK: - Helpers

    function ensureStateMixVisible() {
        const currentMix = viewer.view ? viewer.view.stateMix : 0;
        if (!currentMix || currentMix <= 0) {
            if (viewer.view) {
                viewer.view.stateMix = 0.75;
                viewer.requestFrame?.();
            }
        }
    }

    function findUiInWireId(bitIdx) {
        if (!viewer.wireNames || !viewer.wireNames.length) return null;
        const re = new RegExp(`^ui(?:_in)?\\[${bitIdx}\\]$`, 'i');
        const match = viewer.wireNames.find((w) => re.test(w.name));
        return match ? match.id : null;
    }

    function getUiInBit(bitIdx) {
        if (lastQspi && typeof lastQspi.uiIn === 'number') {
            return (lastQspi.uiIn >> bitIdx) & 1;
        }
        const wireId = findUiInWireId(bitIdx);
        if (wireId !== null && viewer.netStateData) {
            return viewer.netStateData[wireId] & 1;
        }
        return 0;
    }

    function toggleUiInBit(bitIdx) {
        const wireId = findUiInWireId(bitIdx);
        if (wireId === null) return;
        const nextVal = getUiInBit(bitIdx) ? 0 : 1;
        viewer.setWireValue?.(wireId, nextVal);
    }

    function setEnableButtonUI(enabled) {
        if (lastEnabledState === enabled) return;
        lastEnabledState = enabled;
        const btn = $('qspiEnableBtn');
        if (!btn) return;
        btn.textContent = enabled ? 'Connected' : 'Disconnected';
        btn.classList.toggle('btn-active', !!enabled);
        btn.classList.toggle('btn-inactive', !enabled);
    }

    // MARK: - Build Static Cached DOM for QSPI Panel

    // 1. uo_out LED bar
    const uoContainer = $('qspiUoOut');
    let uoModeBadge = null;
    let uoValText = null;
    const uoLedEls = [];
    if (uoContainer) {
        uoContainer.innerHTML = '';
        const left = document.createElement('div');
        left.className = 'flex flex-center flex-gap-small';

        uoModeBadge = document.createElement('span');
        uoModeBadge.className = 'qspi-mode-badge';
        uoModeBadge.textContent = 'OUT';

        uoValText = document.createElement('span');
        uoValText.textContent = 'uo_out: 0x00 (  0)';

        left.appendChild(uoModeBadge);
        left.appendChild(uoValText);

        const leds = document.createElement('div');
        leds.className = 'qspi-led-strip';
        for (let b = 7; b >= 0; b--) {
            const dot = document.createElement('span');
            dot.className = 'qspi-led';
            dot.dataset.tooltip = `uo_out[${b}]`;
            leds.appendChild(dot);
            uoLedEls[b] = dot;
        }

        uoContainer.appendChild(left);
        uoContainer.appendChild(leds);
    }

    // 2. 8-pin Pmod bus strip
    const pinStrip = $('qspiPinStrip');
    const pinNodes = [];
    if (pinStrip) {
        pinStrip.innerHTML = '';
        for (const def of PMOD_PINS) {
            const card = document.createElement('div');
            card.className = 'qspi-pin state-low';
            card.dataset.tooltip = `${def.pmod}: ${def.name} / ${def.sub} (uio[${def.bit}])`;

            const numEl = document.createElement('span');
            numEl.className = 'qspi-pin-num';
            numEl.textContent = def.pmod;

            const nameEl = document.createElement('span');
            nameEl.className = 'qspi-pin-name';
            nameEl.textContent = def.name;

            const subEl = document.createElement('span');
            subEl.className = 'qspi-pin-sub';
            subEl.textContent = def.sub;

            const valEl = document.createElement('span');
            valEl.className = 'qspi-pin-val';
            valEl.textContent = def.csKey ? '1' : '0';

            const dirEl = document.createElement('span');
            dirEl.className = 'qspi-pin-dir';
            dirEl.textContent = def.bit === 2 ? 'IN' : 'OUT';

            card.appendChild(numEl);
            card.appendChild(nameEl);
            card.appendChild(subEl);
            card.appendChild(valEl);
            card.appendChild(dirEl);

            let cutBtn = null;
            if (def.csKey) {
                cutBtn = document.createElement('button');
                cutBtn.className = 'qspi-cut-btn';
                cutBtn.textContent = 'ON';
                cutBtn.dataset.tooltip = `Cut-trace PCB jumper for ${def.name} (${def.sub})`;
                cutBtn.addEventListener('click', () => {
                    const prev = lastQspi?.csCut || { flash: false, ramA: false, ramB: false };
                    const nextCut = { ...prev, [def.csKey]: !prev[def.csKey] };
                    viewer.setQspiConfig?.({ csCut: nextCut });
                });
                card.appendChild(cutBtn);
            } else {
                const foot = document.createElement('span');
                foot.className = 'qspi-pin-foot';
                foot.textContent = def.pmod;
                card.appendChild(foot);
            }

            pinStrip.appendChild(card);
            pinNodes.push({
                def,
                card,
                valEl,
                dirEl,
                cutBtn,
                _lastSig: '',
            });
        }
    }

    // 3. RAM Page Selectors & Interactive 16x16 Hex Grids
    const ramPageOptions = [];
    for (let page = 0; page < 0x10000; page += 0x100) {
        ramPageOptions.push({ value: String(page), label: `0x${hex4(page)}` });
    }

    createCustomSelect($('qspiRamAPageSelect'), {
        options: ramPageOptions,
        value: '0',
        menuClass: 'ui-select-menu-mono',
        minMenuWidth: 102,
        maxMenuHeight: 224,
        ariaLabel: 'Select RAM A page',
        onChange: (val) => {
            ramAPage = parseInt(val, 10) || 0;
            viewer.setQspiConfig?.({ ramAPage });
        },
    });

    createCustomSelect($('qspiRamBPageSelect'), {
        options: ramPageOptions,
        value: '0',
        menuClass: 'ui-select-menu-mono',
        minMenuWidth: 102,
        maxMenuHeight: 224,
        ariaLabel: 'Select RAM B page',
        onChange: (val) => {
            ramBPage = parseInt(val, 10) || 0;
            viewer.setQspiConfig?.({ ramBPage });
        },
    });

    function createHexGrid(container, { editable = false, device = null, getPage = () => 0 } = {}) {
        const grid = {
            container,
            rows: [],
            cells: [],
            rowCount: 0,
            editingOffset: -1,
            ensureRows(numRows) {
                if (!container || this.rowCount === numRows) return;
                container.innerHTML = '';
                this.rows = [];
                this.cells = [];
                this.rowCount = numRows;
                this.editingOffset = -1;

                const frag = document.createDocumentFragment();
                for (let r = 0; r < numRows; r++) {
                    const rowEl = document.createElement('div');
                    rowEl.className = 'qspi-hex-row';

                    const addrEl = document.createElement('span');
                    addrEl.className = 'qspi-hex-addr';
                    addrEl.textContent = hex4(getPage() + r * 16);
                    rowEl.appendChild(addrEl);

                    const rowCells = [];
                    for (let c = 0; c < 16; c++) {
                        const offset = r * 16 + c;
                        const cell = document.createElement('span');
                        cell.className = editable ? 'qspi-hex-cell editable' : 'qspi-hex-cell';
                        cell.textContent = '00';
                        cell.dataset.offset = String(offset);

                        if (editable) {
                            cell.dataset.tooltip = `Click to edit ${device} byte`;
                            cell.addEventListener('click', () => startInlineRamEdit(this, device, getPage, offset));
                        }

                        rowEl.appendChild(cell);
                        const node = { el: cell, _val: -1, _cls: '' };
                        rowCells.push(node);
                        this.cells.push(node);
                    }
                    this.rows.push({ addrEl, cells: rowCells, _addrText: addrEl.textContent });
                    frag.appendChild(rowEl);
                }
                container.appendChild(frag);
            },
        };
        return grid;
    }

    function startInlineRamEdit(grid, device, getPage, offset) {
        if (grid.editingOffset === offset) return;
        const node = grid.cells[offset];
        if (!node) return;

        const currentVal = node._val >= 0 ? node._val : parseInt(node.el.textContent, 16) || 0;
        const addr = getPage() + offset;

        grid.editingOffset = offset;
        const input = document.createElement('input');
        input.type = 'text';
        input.maxLength = 2;
        input.className = 'qspi-cell-input';
        input.value = hex2(currentVal);

        let finished = false;
        const finish = (commit) => {
            if (finished) return;
            finished = true;
            grid.editingOffset = -1;

            let finalVal = currentVal;
            if (commit) {
                const trimmed = input.value.trim();
                if (/^[0-9a-fA-F]{1,2}$/.test(trimmed)) {
                    finalVal = parseInt(trimmed, 16) & 0xff;
                    viewer.writeQspiRam?.(device, addr, finalVal);
                }
            }
            node._val = finalVal;
            node.el.textContent = hex2(finalVal);
            // Force refresh on next update
            node._cls = '';
            if (lastQspi) renderRamGrid(device, lastQspi);
        };

        input.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
                e.preventDefault();
                finish(true);
            } else if (e.key === 'Escape') {
                e.preventDefault();
                finish(false);
            }
        });
        input.addEventListener('blur', () => finish(true));

        node.el.textContent = '';
        node.el.appendChild(input);
        input.focus();
        input.select();
    }

    const flashGrid = createHexGrid($('qspiFlashDump'), { editable: false, getPage: () => 0 });
    const ramAGrid = createHexGrid($('qspiRamADump'), { editable: true, device: 'ramA', getPage: () => ramAPage });
    const ramBGrid = createHexGrid($('qspiRamBDump'), { editable: true, device: 'ramB', getPage: () => ramBPage });
    ramAGrid.ensureRows(16);
    ramBGrid.ensureRows(16);

    // MARK: - QSPI Tab Switching & Controls

    const tabButtons = Array.from(document.querySelectorAll('[data-qspi-tab]'));
    const tabPanes = {
        log: $('qspiTabLog'),
        flash: $('qspiTabFlash'),
        ramA: $('qspiTabRamA'),
        ramB: $('qspiTabRamB'),
    };

    function setActiveTab(tab) {
        activeTab = tab;
        for (const btn of tabButtons) {
            btn.classList.toggle('active', btn.dataset.qspiTab === tab);
        }
        for (const [key, pane] of Object.entries(tabPanes)) {
            if (pane) pane.classList.toggle('hidden', key !== tab);
        }
        if (lastQspi) renderActiveTab(lastQspi, true);
    }

    for (const btn of tabButtons) {
        btn.addEventListener('click', () => setActiveTab(btn.dataset.qspiTab));
    }

    $('qspiEnableBtn')?.addEventListener('click', () => {
        const cur = lastQspi ? !!lastQspi.enabled : !!lastEnabledState;
        viewer.setQspiConfig?.({ enabled: !cur });
        setEnableButtonUI(!cur);
    });

    $('qspiHaltBtn')?.addEventListener('click', () => toggleUiInBit(6));
    $('qspiDebugBtn')?.addEventListener('click', () => toggleUiInBit(7));

    $('btnQspiClearLog')?.addEventListener('click', () => {
        lastLogSig = '';
        viewer.clearQspiLog?.();
    });

    $('btnQspiClearRamA')?.addEventListener('click', () => viewer.clearQspiRam?.('ramA'));
    $('btnQspiClearRamB')?.addEventListener('click', () => viewer.clearQspiRam?.('ramB'));

    // Load .bin into Flash
    const flashFileInput = $('qspiFlashFileInput');
    $('btnQspiLoadBin')?.addEventListener('click', () => flashFileInput?.click());
    flashFileInput?.addEventListener('change', async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;
        try {
            const buf = await file.arrayBuffer();
            const bytes = new Uint8Array(buf);
            lastActiveDevKey = null;
            lastActiveDevTime = 0;
            prevBusTotals = { flash: 0, ramA: 0, ramB: 0 };
            viewer.setQspiConfig?.({ enabled: true });
            viewer.loadQspiFlash?.(bytes, { clearRam: false, resetCpu: true });
            setEnableButtonUI(true);
            isFlashed = true;

            // Build disassembled listing for the loaded binary
            const lines = [];
            const wordCount = Math.floor(bytes.length / 2);
            for (let pc = 0; pc < Math.min(wordCount, 256); pc++) {
                const word = (bytes[pc * 2] << 8) | bytes[pc * 2 + 1];
                lines.push({
                    pc,
                    lineNumber: pc + 1,
                    word,
                    hex: hex4(word),
                    source: disassembleWord(word),
                    labelsHere: [],
                });
            }
            renderAsmListing(lines);
            setAsmStatus(`Loaded ${file.name} (${bytes.length} B, ${wordCount} words)`, 'ok');
        } catch (err) {
            setAsmStatus(`Failed to load .bin: ${err.message}`, 'err');
        } finally {
            flashFileInput.value = '';
        }
    });

    // MARK: - QSPI Live Rendering

    function renderBusLog(qspi, force = false) {
        const log = qspi.txLog || [];
        const tail = log.length ? log[log.length - 1] : null;
        const sig = `${log.length}:${tail?.id ?? -1}:${tail?.pulses ?? 0}:${tail?.bytes?.length ?? 0}`;
        if (!force && sig === lastLogSig) return;
        lastLogSig = sig;

        const summary = $('qspiLogSummary');
        if (summary) summary.textContent = `${log.length} transaction${log.length === 1 ? '' : 's'}`;

        const tbody = $('qspiLogBody');
        if (!tbody) return;

        if (!log.length) {
            tbody.innerHTML = '<tr><td colspan="6" style="color:var(--text-dim);text-align:center;padding:8px;">No SPI transactions yet</td></tr>';
            return;
        }

        // Render newest first so latest activity is always visible without fighting scrollbars
        const rowsHtml = [];
        for (let i = log.length - 1; i >= 0; i--) {
            const tx = log[i];
            const devClass = tx.device === 'flash' ? 'tx-flash'
                : tx.device === 'ramA' ? 'tx-ramA'
                : tx.device === 'ramB' ? 'tx-ramB' : '';
            const contClass = tx.isContinuation ? ' tx-cont' : '';
            const devLabel = tx.device === 'flash' ? 'FLASH'
                : tx.device === 'ramA' ? 'RAM A'
                : tx.device === 'ramB' ? 'RAM B'
                : (tx.device || '?').toUpperCase();
            const cmdStr = tx.op != null
                ? `0x${hex2(tx.op)}${tx.opName ? ' ' + tx.opName : ''}`
                : (tx.opName || '—');
            const addrStr = tx.addr != null ? `0x${hex6(tx.addr)}` : '—';
            const dataBytes = Array.isArray(tx.bytes) || tx.bytes instanceof Uint8Array
                ? Array.from(tx.bytes).slice(0, 6).map(hex2).join(' ') + (tx.bytes.length > 6 ? '…' : '')
                : '—';
            const decodedStr = tx.decoded
                ? `${escapeHtml(tx.decoded)}${tx.isContinuation ? ' <span class="tx-pair-tag">[pair]</span>' : ''}`
                : (tx.isContinuation ? '<span class="tx-pair-tag">[pair]</span>' : '');

            rowsHtml.push(
                `<tr class="${devClass}${contClass}">` +
                `<td>${tx.cycle ?? 0}</td>` +
                `<td>${devLabel}</td>` +
                `<td>${escapeHtml(cmdStr)}</td>` +
                `<td>${addrStr}</td>` +
                `<td>${dataBytes}</td>` +
                `<td>${decodedStr}</td>` +
                `</tr>`
            );
        }
        tbody.innerHTML = rowsHtml.join('');
    }

    function renderFlashGrid(qspi) {
        const preview = qspi.flashPreview;
        const flashLen = qspi.flashLength ?? (preview ? preview.length : 0);
        const info = $('qspiFlashInfo');
        if (info) {
            const pcText = qspi.lastFetchedPc != null ? ` | PC 0x${hex3(qspi.lastFetchedPc)}` : '';
            info.textContent = `${flashLen} B loaded${pcText}`;
        }

        if (!preview || !preview.length) {
            flashGrid.ensureRows(4);
            return;
        }

        const pcByte = qspi.lastFetchedPc != null ? qspi.lastFetchedPc * 2 : -1;
        const neededBytes = Math.min(
            preview.length,
            Math.max(64, Math.ceil(Math.max(flashLen, pcByte + 2, 64) / 16) * 16)
        );
        const rows = Math.max(4, Math.ceil(neededBytes / 16));
        flashGrid.ensureRows(rows);

        for (let r = 0; r < rows; r++) {
            const row = flashGrid.rows[r];
            const addrText = hex4(r * 16);
            if (row._addrText !== addrText) {
                row._addrText = addrText;
                row.addrEl.textContent = addrText;
            }
            for (let c = 0; c < 16; c++) {
                const idx = r * 16 + c;
                const node = row.cells[c];
                const val = idx < preview.length ? preview[idx] : 0xff;
                if (node._val !== val) {
                    node._val = val;
                    node.el.textContent = hex2(val);
                }
                const isPc = pcByte >= 0 && (idx === pcByte || idx === pcByte + 1);
                let cls = 'qspi-hex-cell';
                if (val !== 0xff && val !== 0x00) cls += ' nonzero';
                if (isPc) cls += ' is-pc';
                if (node._cls !== cls) {
                    node._cls = cls;
                    node.el.className = cls;
                }
            }
        }
    }

    function renderRamGrid(device, qspi) {
        const isA = device === 'ramA';
        const grid = isA ? ramAGrid : ramBGrid;
        const page = isA ? ramAPage : ramBPage;
        const preview = isA ? qspi.ramAPreview : qspi.ramBPreview;
        const lastWrite = isA ? qspi.ramALastWrite : qspi.ramBLastWrite;
        const lastRead = isA ? qspi.ramALastRead : qspi.ramBLastRead;

        grid.ensureRows(16);

        for (let r = 0; r < 16; r++) {
            const row = grid.rows[r];
            const addrText = hex4(page + r * 16);
            if (row._addrText !== addrText) {
                row._addrText = addrText;
                row.addrEl.textContent = addrText;
            }
            for (let c = 0; c < 16; c++) {
                const offset = r * 16 + c;
                if (grid.editingOffset === offset) continue;

                const node = row.cells[c];
                const val = preview && offset < preview.length ? preview[offset] : 0;
                if (node._val !== val) {
                    node._val = val;
                    node.el.textContent = hex2(val);
                }

                const absAddr = page + offset;
                let cls = 'qspi-hex-cell editable';
                if (val !== 0) cls += ' nonzero';
                if (lastWrite != null && absAddr === lastWrite) cls += ' is-write';
                else if (lastRead != null && absAddr === lastRead) cls += ' is-read';

                if (node._cls !== cls) {
                    node._cls = cls;
                    node.el.className = cls;
                }
            }
        }
    }

    function renderActiveTab(qspi, force = false) {
        if (activeTab === 'log') renderBusLog(qspi, force);
        else if (activeTab === 'flash') renderFlashGrid(qspi);
        else if (activeTab === 'ramA') renderRamGrid('ramA', qspi);
        else if (activeTab === 'ramB') renderRamGrid('ramB', qspi);
    }

    function updateActivePcHighlight(pc) {
        if (pc === highlightedPc) return;
        if (highlightedPc !== null) {
            const prevRow = listingRowByPc.get(highlightedPc);
            if (prevRow) prevRow.classList.remove('asm-row-active');
        }
        highlightedPc = pc ?? null;
        if (highlightedPc !== null) {
            const nextRow = listingRowByPc.get(highlightedPc);
            if (nextRow) {
                nextRow.classList.add('asm-row-active');
                const wrap = $('asmListing');
                if (wrap && !wrap.closest('.panel')?.classList.contains('hidden') && !wrap.matches(':hover')) {
                    const thead = wrap.querySelector('thead');
                    const stickyH = thead ? thead.offsetHeight : 0;
                    const wrapRect = wrap.getBoundingClientRect();
                    const rowRect = nextRow.getBoundingClientRect();
                    const relTop = rowRect.top - wrapRect.top;
                    const relBottom = rowRect.bottom - wrapRect.top;
                    if (relTop < stickyH + 2 || relBottom > wrap.clientHeight - 2) {
                        const targetScroll =
                            wrap.scrollTop +
                            relTop -
                            stickyH -
                            Math.max(0, (wrap.clientHeight - stickyH - rowRect.height) / 2);
                        wrap.scrollTop = Math.max(0, Math.round(targetScroll));
                    }
                }
            }
        }
    }

    function handleQspiUpdate(qspi) {
        if (!qspi) return;
        lastQspi = qspi;

        // Enable button
        setEnableButtonUI(!!qspi.enabled);

        // Active chip badge (peak-hold during continuous run to prevent 4-cycle gap flicker at MAX clock)
        const nowMs = performance.now();
        const st = qspi.stats || {};
        const curFlash = st.flashReads ?? 0;
        const curRamA = (st.ramAReads ?? 0) + (st.ramAWrites ?? 0);
        const curRamB = (st.ramBReads ?? 0) + (st.ramBWrites ?? 0);

        const isRunning = !!(simStore && !simStore.get().isPaused);
        let rawChip = qspi.lastViolation ? 'violation' : (qspi.activeDevice || 'idle');

        if (rawChip === 'violation') {
            lastActiveDevKey = null;
        } else if (isRunning) {
            let activeNow = qspi.activeDevice || null;
            if (!activeNow) {
                if (curRamA > prevBusTotals.ramA) activeNow = 'ramA';
                else if (curRamB > prevBusTotals.ramB) activeNow = 'ramB';
                else if (curFlash > prevBusTotals.flash) activeNow = 'flash';
            }
            if (activeNow) {
                lastActiveDevKey = activeNow;
                lastActiveDevTime = nowMs;
                rawChip = activeNow;
            } else if (lastActiveDevKey && (nowMs - lastActiveDevTime) < 220) {
                rawChip = lastActiveDevKey;
            } else {
                lastActiveDevKey = null;
                rawChip = 'idle';
            }
        } else {
            lastActiveDevKey = null;
        }
        prevBusTotals = { flash: curFlash, ramA: curRamA, ramB: curRamB };

        const chipKey = rawChip;
        if (chipKey !== lastActiveChip) {
            lastActiveChip = chipKey;
            const badge = $('qspiActiveChip');
            if (badge) {
                const labelMap = {
                    flash: 'FLASH · W25Q128',
                    ramA: 'RAM A · APS6404L',
                    ramB: 'RAM B · APS6404L',
                    violation: 'CS VIOLATION',
                    idle: 'IDLE',
                };
                badge.textContent = labelMap[chipKey] || String(chipKey).toUpperCase();
                badge.className = `qspi-badge${chipKey !== 'idle' ? ' chip-' + chipKey : ''}`;
            }
        }

        // Cycles
        const cycles = qspi.simCycleCount ?? 0;
        if (cycles !== lastCycleCount) {
            lastCycleCount = cycles;
            const cycEl = $('qspiCycles');
            if (cycEl) cycEl.textContent = cycles.toLocaleString();
        }

        // Quick HALT / DEBUG toggle button states
        const uiIn = qspi.uiIn ?? 0;
        const haltBit = (uiIn >> 6) & 1;
        const debugBit = (uiIn >> 7) & 1;

        if (haltBit !== lastHaltBit) {
            lastHaltBit = haltBit;
            const btn = $('qspiHaltBtn');
            if (btn) {
                btn.classList.toggle('btn-warning', haltBit === 1);
                btn.classList.toggle('btn-inactive', haltBit === 0);
            }
        }
        if (debugBit !== lastDebugMode) {
            const btn = $('qspiDebugBtn');
            if (btn) {
                btn.classList.toggle('btn-active', debugBit === 1);
                btn.classList.toggle('btn-inactive', debugBit === 0);
            }
        }

        // uo_out display
        const uoOut = qspi.uoOut ?? 0;
        if (uoOut !== lastUoOutVal || debugBit !== lastDebugMode) {
            lastUoOutVal = uoOut;
            lastDebugMode = debugBit;
            if (uoModeBadge) {
                uoModeBadge.textContent = debugBit ? 'PC' : 'OUT';
                uoModeBadge.classList.toggle('mode-pc', debugBit === 1);
            }
            if (uoValText) {
                const prefix = debugBit ? 'PC[7:0]' : 'uo_out';
                uoValText.textContent = `${prefix}: 0x${hex2(uoOut)} (${String(uoOut).padStart(3, ' ')})`;
            }
            for (let b = 0; b < 8; b++) {
                const dot = uoLedEls[b];
                if (!dot) continue;
                const on = ((uoOut >> b) & 1) === 1;
                dot.classList.toggle('on', on);
                dot.classList.toggle('mode-pc', debugBit === 1);
            }
        }

        // 8-pin Pmod strip
        const pins = qspi.pins || {};
        const csCut = qspi.csCut || {};
        const uioOut = pins.uioOut ?? 0;
        const uioOe = pins.uioOe ?? 0;
        const uioIn = pins.uioIn ?? 0;

        for (const node of pinNodes) {
            const { def } = node;
            const isOut = ((uioOe >> def.bit) & 1) === 1;
            const isCut = def.csKey ? !!csCut[def.csKey] : false;
            const rawVal = typeof pins[def.key] === 'number'
                ? (pins[def.key] ? 1 : 0)
                : (((isOut ? uioOut : uioIn) >> def.bit) & 1);
            const effVal = isCut ? 1 : rawVal;

            const sig = `${isOut ? 1 : 0}:${effVal}:${isCut ? 1 : 0}`;
            if (node._lastSig === sig) continue;
            node._lastSig = sig;

            node.dirEl.textContent = isOut ? 'OUT' : 'IN';
            if (isCut) {
                node.card.className = 'qspi-pin state-cut';
                node.valEl.textContent = 'CUT';
            } else if (def.csKey && effVal === 0) {
                node.card.className = 'qspi-pin state-cs-active';
                node.valEl.textContent = 'LOW';
            } else if (effVal === 1) {
                node.card.className = 'qspi-pin state-high';
                node.valEl.textContent = '1';
            } else {
                node.card.className = 'qspi-pin state-low';
                node.valEl.textContent = '0';
            }

            if (node.cutBtn) {
                node.cutBtn.textContent = isCut ? 'CUT' : 'ON';
                node.cutBtn.classList.toggle('is-cut', isCut);
            }
        }

        // Violation banner
        const viol = qspi.lastViolation || null;
        if (viol !== lastViolationText) {
            lastViolationText = viol;
            const banner = $('qspiViolationBanner');
            if (banner) {
                banner.textContent = viol ? `⚠ Bus Violation: ${viol}` : '';
                banner.classList.toggle('hidden', !viol);
            }
        }

        // Stats strip
        const stats = qspi.stats || {};
        const fReads = stats.flashReads ?? 0;
        const fPaired = stats.flashPairedReads ?? 0;
        const rAR = stats.ramAReads ?? 0;
        const rAW = stats.ramAWrites ?? 0;
        const rBR = stats.ramBReads ?? 0;
        const rBW = stats.ramBWrites ?? 0;
        const statsSig = `${fReads}:${fPaired}:${rAR}:${rAW}:${rBR}:${rBW}`;
        if (statsSig !== lastStatsSig) {
            lastStatsSig = statsSig;
            const sf = $('qspiStatFlash');
            const sp = $('qspiStatPaired');
            const sra = $('qspiStatRamA');
            const srb = $('qspiStatRamB');
            if (sf) sf.textContent = String(fReads);
            if (sp) sp.textContent = String(fPaired);
            if (sra) sra.textContent = `${rAR}R / ${rAW}W`;
            if (srb) srb.textContent = `${rBR}R / ${rBW}W`;
        }

        // Update active QSPI tab only if QSPI panel is visible
        const qspiPanel = $('qspiPanel');
        if (qspiPanel && !qspiPanel.classList.contains('hidden')) {
            renderActiveTab(qspi, false);
        }

        // Live active PC highlight in Assembly listing (only when editor matches flashed program)
        updateActivePcHighlight(isFlashed ? (qspi.lastFetchedPc ?? null) : null);
    }

    // MARK: - smolcpu Assembly Panel

    const presetSelect = $('asmPresetSelect');
    const editor = $('asmEditor');
    const editorWrap = $('asmEditorWrap');
    const highlightEl = $('asmHighlight');
    const resizeHandle = $('asmResizeHandle');
    const lineNumbers = $('asmLineNumbers');
    const statusEl = $('asmStatus');
    const listingBody = $('asmListingBody');

    const ASM_OPS = new Set(['ADD', 'SUB', 'AND', 'OR', 'XOR', 'MOV', 'CMP', 'SHR', 'LDI', 'ADDI', 'CMPI', 'LD', 'ST', 'IN', 'OUT']);
    const ASM_BRANCHES = new Set(['JMP', 'JZ', 'JNZ', 'JC', 'JNC']);

    function highlightAsmLine(line) {
        const semiIdx = line.indexOf(';');
        const codePart = semiIdx === -1 ? line : line.slice(0, semiIdx);
        const commentPart = semiIdx === -1 ? '' : line.slice(semiIdx);

        let out = '';
        let pos = 0;
        let seenMnemonic = false;

        // Parse zero or more leading label definitions ("label:") preserving whitespace
        while (pos < codePart.length) {
            const rest = codePart.slice(pos);
            const m = rest.match(/^(\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*:)/);
            if (!m) break;
            out += escapeHtml(m[1]);
            out += `<span class="tok-label">${escapeHtml(m[2])}</span>`;
            out += `<span class="tok-punct">${escapeHtml(m[3])}</span>`;
            pos += m[0].length;
        }

        const tail = codePart.slice(pos);
        const tokenRe = /(\s+)|(\b0[xX][0-9a-fA-F]+\b|\b[0-9]+\b)|([A-Za-z_][A-Za-z0-9_]*)|([\[\],:])|(.)/g;
        let match;
        while ((match = tokenRe.exec(tail)) !== null) {
            const [full, ws, num, ident, punct, other] = match;
            if (ws) {
                out += ws;
            } else if (num) {
                out += `<span class="tok-num">${escapeHtml(num)}</span>`;
            } else if (ident) {
                const upper = ident.toUpperCase();
                if (!seenMnemonic) {
                    seenMnemonic = true;
                    if (upper === 'HLT') {
                        out += `<span class="tok-halt">${escapeHtml(ident)}</span>`;
                    } else if (ASM_BRANCHES.has(upper)) {
                        out += `<span class="tok-branch">${escapeHtml(ident)}</span>`;
                    } else if (ASM_OPS.has(upper)) {
                        out += `<span class="tok-op">${escapeHtml(ident)}</span>`;
                    } else {
                        out += escapeHtml(ident);
                    }
                } else if (/^R[0-3]$/.test(upper)) {
                    out += `<span class="tok-reg">${escapeHtml(ident)}</span>`;
                } else {
                    out += `<span class="tok-ref">${escapeHtml(ident)}</span>`;
                }
            } else if (punct) {
                out += `<span class="tok-punct">${escapeHtml(punct)}</span>`;
            } else if (other) {
                out += escapeHtml(other);
            }
        }

        if (commentPart) {
            out += `<span class="tok-comment">${escapeHtml(commentPart)}</span>`;
        }
        return out;
    }

    function updateHighlight() {
        if (!editor || !highlightEl) return;
        const src = editor.value;
        const lines = src.split('\n');
        let html = lines.map(highlightAsmLine).join('\n');
        if (src.endsWith('\n') || src.length === 0) {
            html += ' ';
        }
        highlightEl.innerHTML = html;
        highlightEl.scrollTop = editor.scrollTop;
        highlightEl.scrollLeft = editor.scrollLeft;
    }

    function setAsmStatus(msg, state = 'neutral') {
        if (!statusEl) return;
        statusEl.textContent = msg;
        statusEl.className = state === 'ok' ? 'asm-status ok'
            : state === 'err' ? 'asm-status err'
            : 'asm-status';
    }

    function updateLineNumbers() {
        if (!editor || !lineNumbers) return;
        const count = editor.value.split('\n').length;
        if (count !== lastLineCount) {
            lastLineCount = count;
            const nums = [];
            for (let i = 1; i <= count; i++) nums.push(i);
            lineNumbers.textContent = nums.join('\n');
        }
        lineNumbers.scrollTop = editor.scrollTop;
        updateHighlight();
    }

    function renderAsmListing(lines) {
        if (!listingBody) return;
        listingBody.innerHTML = '';
        listingRowByPc = new Map();
        highlightedPc = null;

        if (!lines || !lines.length) {
            listingBody.innerHTML = '<tr><td colspan="3" style="color:var(--text-dim);text-align:center;padding:6px;">Empty program</td></tr>';
            return;
        }

        const frag = document.createDocumentFragment();
        for (const line of lines) {
            const tr = document.createElement('tr');
            const pcTd = document.createElement('td');
            pcTd.textContent = hex3(line.pc);

            const hexTd = document.createElement('td');
            hexTd.textContent = line.hex || hex4(line.word);

            const asmTd = document.createElement('td');
            const labelPrefix = line.labelsHere && line.labelsHere.length
                ? `<span class="asm-label-tag">${escapeHtml(line.labelsHere.join(': '))}:</span>`
                : '';
            const srcText = (line.source || disassembleWord(line.word) || '').trim();
            asmTd.innerHTML = `${labelPrefix}${escapeHtml(srcText)}`;

            tr.appendChild(pcTd);
            tr.appendChild(hexTd);
            tr.appendChild(asmTd);
            frag.appendChild(tr);

            listingRowByPc.set(line.pc, tr);
        }
        listingBody.appendChild(frag);

        if (isFlashed && lastQspi && lastQspi.lastFetchedPc != null) {
            updateActivePcHighlight(lastQspi.lastFetchedPc);
        }
    }

    function assembleCurrent({ flash = false, run = false, reason = null } = {}) {
        if (!editor) return null;
        try {
            const result = assemble(editor.value);
            lastAssembled = result;
            renderAsmListing(result.lines);

            if (flash) {
                lastActiveDevKey = null;
                lastActiveDevTime = 0;
                prevBusTotals = { flash: 0, ramA: 0, ramB: 0 };
                viewer.setQspiConfig?.({ enabled: true });
                viewer.loadQspiFlash?.(result.bytes, { clearRam: true, resetCpu: true });
                setEnableButtonUI(true);
                isFlashed = true;
            }

            if (run) {
                ensureStateMixVisible();
                if (simStore) {
                    simStore.set({ isPaused: false, simSpeed: 100, autoClock: true });
                }
                const speedSlider = $('simSpeed');
                if (speedSlider) speedSlider.value = '100';
            }

            const suffix = run ? ' — Running'
                : flash ? (reason || ' — Flashed & Reset')
                : ' — Ready';
            setAsmStatus(`OK: ${result.words.length} word${result.words.length === 1 ? '' : 's'} (${result.bytes.length} B)${suffix}`, 'ok');
            return result;
        } catch (err) {
            const msg = err instanceof AssemblyError ? err.message : (err?.message || String(err));
            setAsmStatus(`Assembly Error: ${msg}`, 'err');
            return null;
        }
    }

    // Populate Presets (Custom Carbon Graphite Dropdown)
    if (presetSelect && Array.isArray(PRESET_PROGRAMS)) {
        const defaultProg = PRESET_PROGRAMS.find((p) => p.id === 'counter_fast') || PRESET_PROGRAMS[0];
        const presetOptions = PRESET_PROGRAMS.map((prog) => ({
            value: prog.id,
            label: prog.name,
        }));

        createCustomSelect(presetSelect, {
            options: presetOptions,
            value: defaultProg?.id ?? null,
            align: 'right',
            minMenuWidth: 236,
            maxMenuHeight: 280,
            ariaLabel: 'Load preset program',
            onChange: (progId) => {
                const prog = PRESET_PROGRAMS.find((p) => p.id === progId);
                if (!prog || !editor) return;
                editor.value = prog.code;
                editor.scrollTop = 0;
                editor.scrollLeft = 0;
                if (lineNumbers) lineNumbers.scrollTop = 0;
                if (highlightEl) {
                    highlightEl.scrollTop = 0;
                    highlightEl.scrollLeft = 0;
                }
                const wrap = $('asmListing');
                if (wrap) wrap.scrollTop = 0;
                isFlashed = false;
                updateActivePcHighlight(null);
                updateLineNumbers();
                assembleCurrent({ flash: false, run: false });
            },
        });

        if (defaultProg && editor) {
            editor.value = defaultProg.code;
            updateLineNumbers();
            assembleCurrent({ flash: false, run: false });
        }
    }

    // Editor events
    let editDebounceTimer = null;
    if (editor) {
        editor.addEventListener('scroll', () => {
            if (lineNumbers) lineNumbers.scrollTop = editor.scrollTop;
            if (highlightEl) {
                highlightEl.scrollTop = editor.scrollTop;
                highlightEl.scrollLeft = editor.scrollLeft;
            }
        });

        editor.addEventListener('input', () => {
            isFlashed = false;
            updateActivePcHighlight(null);
            updateLineNumbers();
            clearTimeout(editDebounceTimer);
            editDebounceTimer = setTimeout(() => {
                assembleCurrent({ flash: false, run: false });
            }, 140);
        });

        editor.addEventListener('keydown', (e) => {
            if (e.key === 'Tab') {
                e.preventDefault();
                const start = editor.selectionStart;
                const end = editor.selectionEnd;
                const val = editor.value;
                editor.value = val.slice(0, start) + '    ' + val.slice(end);
                editor.selectionStart = editor.selectionEnd = start + 4;
                isFlashed = false;
                updateLineNumbers();
                clearTimeout(editDebounceTimer);
                editDebounceTimer = setTimeout(() => {
                    assembleCurrent({ flash: false, run: false });
                }, 140);
                return;
            }
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                e.preventDefault();
                assembleCurrent({ flash: true, run: true });
            }
        });
    }

    // Vertical-only resize handle for code area
    if (resizeHandle && editorWrap) {
        let startY = 0;
        let startH = 0;
        let dragging = false;

        resizeHandle.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            dragging = true;
            startY = e.clientY;
            startH = editorWrap.getBoundingClientRect().height;
            resizeHandle.classList.add('dragging');
            resizeHandle.setPointerCapture?.(e.pointerId);
        });

        resizeHandle.addEventListener('pointermove', (e) => {
            if (!dragging) return;
            const flushBox = editorWrap.closest('.panel-flush');
            const dynMax = flushBox ? Math.max(120, flushBox.clientHeight - 110) : 460;
            const nextH = Math.max(68, Math.min(dynMax, Math.round(startH + (e.clientY - startY))));
            editorWrap.style.height = `${nextH}px`;
            if (lineNumbers && editor) lineNumbers.scrollTop = editor.scrollTop;
            if (highlightEl && editor) {
                highlightEl.scrollTop = editor.scrollTop;
                highlightEl.scrollLeft = editor.scrollLeft;
            }
        });

        const stopResize = (e) => {
            if (!dragging) return;
            dragging = false;
            resizeHandle.classList.remove('dragging');
            try { resizeHandle.releasePointerCapture?.(e.pointerId); } catch (_) {}
        };
        resizeHandle.addEventListener('pointerup', stopResize);
        resizeHandle.addEventListener('pointercancel', stopResize);

        const clampEditorHeight = () => {
            const flushBox = editorWrap.closest('.panel-flush');
            if (!flushBox) return;
            const isaDetails = flushBox.querySelector('details.ui-collapsible');
            const isaExtra = isaDetails && isaDetails.open ? 156 : 0;
            const maxH = Math.max(68, flushBox.clientHeight - 110 - isaExtra);
            if (editorWrap.offsetHeight > maxH) {
                editorWrap.style.height = `${maxH}px`;
            }
        };

        window.addEventListener('resize', clampEditorHeight);
        editorWrap.closest('.panel-flush')?.querySelector('details.ui-collapsible')?.addEventListener('toggle', clampEditorHeight);
    }

    // Action Bar buttons
    $('btnAsmRun')?.addEventListener('click', () => {
        assembleCurrent({ flash: true, run: true });
    });

    $('btnAsmFlash')?.addEventListener('click', () => {
        if (simStore) simStore.set({ isPaused: true });
        lastActiveDevKey = null;
        lastActiveDevTime = 0;
        assembleCurrent({ flash: true, run: false });
    });

    $('btnAsmStepInst')?.addEventListener('click', () => {
        if (simStore) simStore.set({ isPaused: true });
        lastActiveDevKey = null;
        lastActiveDevTime = 0;
        if (!isFlashed) {
            const ok = assembleCurrent({ flash: true, run: false });
            if (!ok) return;
        }
        ensureStateMixVisible();
        viewer.stepInstruction?.();
    });

    $('btnAsmStepClk')?.addEventListener('click', () => {
        if (simStore) simStore.set({ isPaused: true });
        lastActiveDevKey = null;
        lastActiveDevTime = 0;
        ensureStateMixVisible();
        viewer.stepCycles?.(10);
    });

    $('btnAsmReset')?.addEventListener('click', () => {
        lastActiveDevKey = null;
        lastActiveDevTime = 0;
        prevBusTotals = { flash: 0, ramA: 0, ramB: 0 };
        viewer.resetCpu?.({ clearRam: false });
        if (isFlashed && lastAssembled && !statusEl?.classList.contains('err')) {
            const running = !!(simStore && !simStore.get().isPaused);
            const suffix = running ? ' — Running' : ' — Reset';
            setAsmStatus(`OK: ${lastAssembled.words.length} word${lastAssembled.words.length === 1 ? '' : 's'} (${lastAssembled.bytes.length} B)${suffix}`, 'ok');
        }
    });

    // When QSPI panel is toggled open, immediately refresh its active tab
    $('toggleQspiBtn')?.addEventListener('click', () => {
        const panel = $('qspiPanel');
        if (panel && !panel.classList.contains('hidden') && lastQspi) {
            renderActiveTab(lastQspi, true);
        }
    });

    // MARK: - Auto-Detection & Viewer Hooks

    function applyAutoDetect({ isSmolCpu = false, hasQspiPmod = false } = {}) {
        const qspiDetected = !!(hasQspiPmod || viewer.hasQspiPmod || autoState.hasQspiPmod);
        const smolDetected = !!(isSmolCpu || viewer.isSmolCpu || autoState.isSmolCpu);
        autoState.hasQspiPmod = qspiDetected;
        autoState.isSmolCpu = smolDetected;

        if (qspiDetected && !autoState.qspiOpened) {
            autoState.qspiOpened = true;
            forceShowPanel?.('toggleQspiBtn', 'qspiPanel');
            if (lastQspi) renderActiveTab(lastQspi, true);
        }
        if (smolDetected && !autoState.asmOpened) {
            autoState.asmOpened = true;
            forceShowPanel?.('toggleAsmBtn', 'asmPanel');
        }

        if (viewer.isLoaded) {
            if (qspiDetected) {
                viewer.setQspiConfig?.({ enabled: true });
                setEnableButtonUI(true);
            }
            if (smolDetected && !autoState.autoFlashed) {
                autoState.autoFlashed = true;
                assembleCurrent({ flash: true, run: false, reason: ' — Ready (Click Assemble & Run or Step Inst)' });
            }
        }
    }

    viewer.onQspiUpdate = (qspi) => handleQspiUpdate(qspi);
    viewer.onAutoDetectPeripheral = (info) => applyAutoDetect(info);

    // Handle case where peripheral flags or state were already populated before init
    if (viewer.isSmolCpu || viewer.hasQspiPmod) {
        applyAutoDetect({ isSmolCpu: !!viewer.isSmolCpu, hasQspiPmod: !!viewer.hasQspiPmod });
    }
    if (viewer.lastQspiState) {
        handleQspiUpdate(viewer.lastQspiState);
    }

    return {
        onLoaded() {
            autoState.autoFlashed = false;
            const isSmol = !!viewer.isSmolCpu;
            const hasQspi = !!viewer.hasQspiPmod;
            autoState.isSmolCpu = isSmol;
            autoState.hasQspiPmod = hasQspi;
            if (isSmol || hasQspi) {
                applyAutoDetect({ isSmolCpu: isSmol, hasQspiPmod: hasQspi });
            }
            if (viewer.lastQspiState) {
                handleQspiUpdate(viewer.lastQspiState);
            }
        },
    };
}
