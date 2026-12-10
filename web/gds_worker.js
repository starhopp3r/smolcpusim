/**
 * Unified GDS/OASIS & QSPI Pmod Simulation Worker
 * Extracts and simulates the transistor-level netlist in WebAssembly.
 * Originally from Tiny Tapeout Explorer (https://github.com/znah/tiny_explorer, Apache-2.0);
 * modified for smolcpu simulator with full QSPI Pmod bus co-simulation.
 * Integrates brotli-dec-wasm for .gds.br support.
 */

// MARK: - Imports & Globals
import brotliInit, { DecompressStream, BrotliStreamResultCode } from '../vendor/brotli_dec_wasm.js';
import { WASI, File, PreopenDirectory, Fd, ConsoleStdout } from '../vendor/browser_wasi_shim.js';
import { QspiPmod } from './qspi_pmod.js';

let instance;
let logBuffer = "";

function log(msg) {
    postMessage({ type: 'log', message: msg });
}

function progress(msg) {
    postMessage({ type: 'progress', message: msg });
}

async function fetchWithProgress(url, label = "GDS") {
    progress(`Fetching ${label}...`);
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`HTTP ${response.status} fetching ${url}`);
    }

    const contentLength = response.headers.get('content-length');
    const total = contentLength ? parseInt(contentLength, 10) : 0;

    if (!response.body || !response.body.getReader) {
        return new Uint8Array(await response.arrayBuffer());
    }

    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;
    let lastReport = performance.now();

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.length;

        const now = performance.now();
        if (now - lastReport > 100) {
            lastReport = now;
            if (total > 0) {
                const percent = Math.round((received / total) * 100);
                progress(`Fetching ${label}: ${percent}% (${(received / 1024 / 1024).toFixed(1)} / ${(total / 1024 / 1024).toFixed(1)} MB)`);
            } else {
                progress(`Fetching ${label}: ${(received / 1024 / 1024).toFixed(1)} MB downloaded...`);
            }
        }
    }

    if (total > 0) {
        progress(`Fetching ${label}: 100% (${(received / 1024 / 1024).toFixed(1)} MB)`);
    } else {
        progress(`Fetched ${label}: ${(received / 1024 / 1024).toFixed(1)} MB`);
    }

    const result = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
        result.set(chunk, offset);
        offset += chunk.length;
    }
    return result;
}

let clkNetId = -1;
let rstNNetId = -1;
let enaNetId = -1;
let uiInIds = new Array(8).fill(-1);
let uoOutIds = new Array(8).fill(-1);
let uioInIds = new Array(8).fill(-1);
let uioOutIds = new Array(8).fill(-1);
let uioOeIds = new Array(8).fill(-1);
let hasUioPins = false;

let qspiPmod = null;
let pendingQspiConfig = null;
let simCycleCount = 0;
let qspiRamAPage = 0;
let qspiRamBPage = 0;
let lastDrivenUioIn = -1;

let simRunning = false;
let simSpeed = 0;
let autoClock = false;
let lastSimUpdate = 0;
let lastClkVal = 0;
let pendingVgaTick = false;

const files = new Map();

// MARK: - WASM Memory Utilities
function allocString(str, instance) {
    const bytes = new TextEncoder().encode(str);
    const ptr = instance.exports.wasm_malloc(bytes.length + 1);
    const buf = new Uint8Array(instance.exports.memory.buffer, ptr, bytes.length + 1);
    buf.set(bytes);
    buf[bytes.length] = 0;
    return ptr;
}

function getString(ptr) {
    if (!ptr) return null;
    const buf = new Uint8Array(instance.exports.memory.buffer);
    let end = ptr;
    while (buf[end]) end++;
    return new TextDecoder().decode(buf.slice(ptr, end));
}

function getWireNames() {
    const count = instance.exports.wasm_labeledCount();
    const labeled = [];
    for (let i = 0; i < count; i++) {
        labeled.push({
            id: instance.exports.wasm_circuit_get_labeled_id(i),
            name: getString(instance.exports.wasm_circuit_get_labeled_name(i))
        });
    }
    return labeled;
}

function resolveCircuitWires(wireNames) {
    clkNetId = -1;
    rstNNetId = -1;
    enaNetId = -1;
    uiInIds = new Array(8).fill(-1);
    uoOutIds = new Array(8).fill(-1);
    uioInIds = new Array(8).fill(-1);
    uioOutIds = new Array(8).fill(-1);
    uioOeIds = new Array(8).fill(-1);

    const uiFallback = new Array(8).fill(-1);
    const uoFallback = new Array(8).fill(-1);
    const uioFallback = new Array(8).fill(-1);

    for (const w of wireNames) {
        const name = w.name;
        if (/^clk$/i.test(name)) {
            clkNetId = w.id;
        } else if (/^rst_?n$/i.test(name)) {
            rstNNetId = w.id;
        } else if (/^ena$/i.test(name)) {
            enaNetId = w.id;
        } else {
            let m;
            if ((m = name.match(/^ui_in\[(\d+)\]$/i))) {
                const idx = parseInt(m[1], 10);
                if (idx >= 0 && idx < 8) uiInIds[idx] = w.id;
            } else if ((m = name.match(/^uo_out\[(\d+)\]$/i))) {
                const idx = parseInt(m[1], 10);
                if (idx >= 0 && idx < 8) uoOutIds[idx] = w.id;
            } else if ((m = name.match(/^uio_in\[(\d+)\]$/i))) {
                const idx = parseInt(m[1], 10);
                if (idx >= 0 && idx < 8) uioInIds[idx] = w.id;
            } else if ((m = name.match(/^uio_out\[(\d+)\]$/i))) {
                const idx = parseInt(m[1], 10);
                if (idx >= 0 && idx < 8) uioOutIds[idx] = w.id;
            } else if ((m = name.match(/^uio_oe\[(\d+)\]$/i))) {
                const idx = parseInt(m[1], 10);
                if (idx >= 0 && idx < 8) uioOeIds[idx] = w.id;
            } else if ((m = name.match(/^ui\[(\d+)\]$/i))) {
                const idx = parseInt(m[1], 10);
                if (idx >= 0 && idx < 8) uiFallback[idx] = w.id;
            } else if ((m = name.match(/^uo\[(\d+)\]$/i))) {
                const idx = parseInt(m[1], 10);
                if (idx >= 0 && idx < 8) uoFallback[idx] = w.id;
            } else if ((m = name.match(/^uio\[(\d+)\]$/i))) {
                const idx = parseInt(m[1], 10);
                if (idx >= 0 && idx < 8) uioFallback[idx] = w.id;
            }
        }
    }

    for (let i = 0; i < 8; i++) {
        if (uiInIds[i] === -1) uiInIds[i] = uiFallback[i];
        if (uoOutIds[i] === -1) uoOutIds[i] = uoFallback[i];
        if (uioInIds[i] === -1) uioInIds[i] = uioFallback[i];
        if (uioOutIds[i] === -1) uioOutIds[i] = uioFallback[i];
    }

    hasUioPins = uioOutIds.some(id => id !== -1) || uioInIds.some(id => id !== -1);
}

// MARK: - GDS Processing
async function runGdsTask(gdsUrl, pdk, options = {}) {
    logBuffer = "";
    qspiPmod = null;
    pendingQspiConfig = null;
    const { returnGeometry = true } = options;
    
    const targetUrl = options.filename || gdsUrl;
    const urlPath = targetUrl.toLowerCase().split(/[?#]/)[0];
    const isBrotli = urlPath.endsWith('.br');
    const isGzip = urlPath.endsWith('.gz');
    
    try {
        if (isBrotli) await brotliInit();

        // 1. Fetch and decompress data
        const startTime = performance.now();
        const rawBytes = await fetchWithProgress(gdsUrl, isBrotli ? "Brotli GDS" : (isGzip ? "Gzipped GDS" : "GDS"));
        let data;

        if (isGzip) {
            progress("Decompressing GZip layout...");
            const stream = new Response(rawBytes).body.pipeThrough(new DecompressionStream('gzip'));
            data = new Uint8Array(await new Response(stream).arrayBuffer());
        } else if (isBrotli) {
            progress("Decompressing Brotli layout...");
            const brotli = new DecompressStream();
            const result = brotli.decompress(rawBytes, 200 * 1024 * 1024); // max 200MB
            data = result.buf;
        } else {
            data = rawBytes;
        }

        const totalBytes = data.length;
        const virtPath = urlPath.substring(urlPath.lastIndexOf('/') + 1).replace('.gz', '').replace('.br', '');

        // 2. Setup WASI
        const stdoutHandler = bytes => {
            const text = new TextDecoder().decode(bytes);
            logBuffer += text;
            log(text);
        };

        const fds = [
            new Fd(),
            new ConsoleStdout(stdoutHandler),
            new ConsoleStdout(stdoutHandler),
            new PreopenDirectory(".", new Map([[virtPath, new File(data)]]))
        ];

        const wasi = new WASI(["explorer"], [], fds);

        // 3. Initialize WASM
        progress("Initializing WASM engine...");
        const wasmResponse = await fetch('explorer.wasm');
        const wasmBuffer = await wasmResponse.arrayBuffer();
        const { instance: wasmInstance } = await WebAssembly.instantiate(wasmBuffer, {
            wasi_snapshot_preview1: wasi.wasiImport
        });
        instance = wasmInstance;
        
        wasi.initialize(instance);
        if (instance.exports.wasm_arena_init) instance.exports.wasm_arena_init(1); // Enable Arena Mode (1 = Arena, 0 = Heap)

        // 4. GDSTK Load phase
        progress("Parsing layout with GDSTK...");
        const loadStart = performance.now();
        const pathPtr = allocString(virtPath, instance);
        const pdkPtr = allocString(pdk || "", instance);

        instance.exports.wasm_load_file(pathPtr, pdkPtr);
        instance.exports.wasm_free(pathPtr);
        instance.exports.wasm_free(pdkPtr);
        const loadTime = performance.now() - loadStart;

        // 5. Processing phase
        progress("Extracting circuit topology & hierarchy...");
        const procStart = performance.now();

        instance.exports.wasm_process();
        const procTime = performance.now() - procStart;
        
        const totalTime = performance.now() - startTime;
        const memMB = instance.exports.memory.buffer.byteLength / 1024 / 1024;

        log(`\n--- Stats ---\n`);
        log(`Load time: ${loadTime.toFixed(2)}ms\n`);
        log(`Process time: ${procTime.toFixed(2)}ms\n`);
        log(`Total wall time: ${totalTime.toFixed(2)}ms\n`);
        log(`Memory usage: ${memMB.toFixed(2)}MB\n`);

        const stats = {
            totalBytes,
            totalTime,
            loadTime,
            procTime,
            wallTime: totalTime,
            memMB: memMB.toFixed(2),
            peakMemMB: memMB.toFixed(2),
            flatRects: parseInt(logBuffer.match(/Total flat rects: (\d+)/)?.[1] || 0),
            flatFETs: 0, // Not currently explicitly logged
            netlistWires: parseInt(logBuffer.match(/Wires: (\d+)/)?.[1] || 0),
            netlistFETs: parseInt(logBuffer.match(/FETs: (\d+)/)?.[1] || 0),
            warnings: (logBuffer.match(/Warning:/g) || []).length,
            errors: (logBuffer.match(/Error:/g) || []).length,
        };

        const transferables = [];
        if (returnGeometry) {
            console.log(instance.exports);
            const rectDataPtr = instance.exports.wasm_flatRects_ptr();
            const rectDataSize = instance.exports.wasm_flatRects_size();
            const layerOffsetsPtr = instance.exports.wasm_flatLayerOffsets_ptr();
            const layerOffsetsSize = instance.exports.wasm_flatLayerOffsets_size();

            if (rectDataPtr && rectDataSize) {
                // rectDataSize is in bytes, Int32Array expects element count
                const rectData = new Int32Array(instance.exports.memory.buffer, rectDataPtr, rectDataSize / 4).slice();
                stats.rectData = rectData;
                transferables.push(rectData.buffer);
            }
            if (layerOffsetsPtr && layerOffsetsSize) {
                // layerOffsetsSize is in bytes, Uint32Array expects element count
                const layerOffsets = new Uint32Array(instance.exports.memory.buffer, layerOffsetsPtr, layerOffsetsSize / 4).slice();
                stats.layerOffsets = layerOffsets;
                transferables.push(layerOffsets.buffer);
            }
        }

        const wireNames = getWireNames();
        resolveCircuitWires(wireNames);
        qspiPmod = new QspiPmod();
        qspiPmod.enabled = false;
        simCycleCount = 0;
        qspiRamAPage = 0;
        qspiRamBPage = 0;
        lastDrivenUioIn = -1;
        lastClkVal = 0;
        pendingVgaTick = false;

        if (pendingQspiConfig) {
            if (typeof pendingQspiConfig.enabled === 'boolean') {
                qspiPmod.enabled = pendingQspiConfig.enabled;
            }
            if (pendingQspiConfig.csCut) {
                qspiPmod.setCsCut(pendingQspiConfig.csCut);
            }
            if (typeof pendingQspiConfig.ramAPage === 'number') {
                qspiRamAPage = pendingQspiConfig.ramAPage;
            }
            if (typeof pendingQspiConfig.ramBPage === 'number') {
                qspiRamBPage = pendingQspiConfig.ramBPage;
            }
            pendingQspiConfig = null;
            if (syncQspiPmod()) {
                settleCircuit();
            }
        }

        postMessage({ type: 'done', stats, file: gdsUrl, pdk, wireNames }, transferables);
        postQspiUpdate();

    } catch (err) {
        postMessage({ type: 'error', file: gdsUrl, message: err.message });
    }
}

// MARK: - Worker Message Loop
onmessage = function(e) {
    if (e.data.type === 'start') {
        runGdsTask(e.data.gdsUrl, e.data.pdk, e.data.options || {});
    } else if (e.data.type === 'call') {
        const { name, args, returnArrays } = e.data;
        const fn = instance?.exports?.[name];
        if (!fn) {
            postMessage({ type: 'error', message: `WASM function not found: ${name}` });
            return;
        }
        const result = fn(...(args || []));

        if (name === 'wasm_circuit_set_input' && args && args[0] === clkNetId) {
            if (checkClockEdge()) {
                simCycleCount++;
                pendingVgaTick = true;
            }
        }

        if (instance.exports.wasm_circuit_is_settled && instance.exports.wasm_circuit_is_settled()) {
            if (pendingVgaTick) {
                if (instance.exports.wasm_vga_tick) instance.exports.wasm_vga_tick(1);
                pendingVgaTick = false;
            }
            if (syncQspiPmod()) {
                settleCircuit();
            }
        }

        const payload = { type: 'callResult', name, result };
        if (instance.exports.wasm_circuit_is_settled) {
            payload.isSettled = !!instance.exports.wasm_circuit_is_settled();
        }
        if (qspiPmod) {
            payload.qspi = buildQspiPayload();
        }
        const transferables = [];        
        if (returnArrays) {
            returnArrays.forEach(arrName => {
                const getPtr = instance.exports[`wasm_${arrName}_ptr`];
                const getSize = instance.exports[`wasm_${arrName}_size`];
                if (getPtr && getSize) {
                    const ptr = getPtr();
                    if (ptr) {
                        const count = getSize();
                        const data = new Uint8Array(instance.exports.memory.buffer, ptr, count).slice();
                        payload[arrName] = data;
                        transferables.push(data.buffer);
                    }
                }
            });
        }
        postMessage(payload, transferables);
    } else if (e.data.type === 'sim_config') {
        const { speed, autoClock: autoClk } = e.data;
        simSpeed = speed;
        autoClock = autoClk;
        
        const shouldRun = simSpeed > 0 || autoClock;
        if (shouldRun && !simRunning) {
            simRunning = true;
            lastSimLoopTime = performance.now();
            waveAccumulator = 0;
            scheduleNext(simLoop);
        } else if (!shouldRun) {
            if (simRunning) {
                simRunning = false;
                sendSimUpdate(true); // Final sync when stopping
            }
        }
    } else if (e.data.type === 'qspi_config') {
        if (qspiPmod) {
            if (typeof e.data.enabled === 'boolean') {
                qspiPmod.enabled = e.data.enabled;
                lastDrivenUioIn = -1;
            }
            if (e.data.csCut) {
                qspiPmod.setCsCut(e.data.csCut);
            }
            if (typeof e.data.ramAPage === 'number') {
                qspiRamAPage = e.data.ramAPage;
            }
            if (typeof e.data.ramBPage === 'number') {
                qspiRamBPage = e.data.ramBPage;
            }
            if (syncQspiPmod()) {
                settleCircuit();
            }
            postQspiUpdate();
            sendSimUpdate(true);
        } else {
            pendingQspiConfig = { ...(pendingQspiConfig || {}), ...e.data };
        }
    } else if (e.data.type === 'qspi_load_flash') {
        if (qspiPmod) {
            const bytes = e.data.bytes instanceof Uint8Array ? e.data.bytes : new Uint8Array(e.data.bytes || []);
            qspiPmod.loadFlash(bytes);
            if (e.data.resetCpu !== false) {
                performCleanReset({ clearRam: !!e.data.clearRam });
            } else if (e.data.clearRam) {
                qspiPmod.clearRam('both');
            }
            sendSimUpdate(true);
        }
    } else if (e.data.type === 'qspi_reset_cpu') {
        performCleanReset({ clearRam: !!e.data.clearRam });
        sendSimUpdate(true);
    } else if (e.data.type === 'qspi_write_ram') {
        if (qspiPmod) {
            qspiPmod.writeRam(e.data.device, e.data.addr, e.data.value);
            postQspiUpdate();
        }
    } else if (e.data.type === 'qspi_clear_ram') {
        if (qspiPmod) {
            qspiPmod.clearRam(e.data.device || 'both');
            postQspiUpdate();
        }
    } else if (e.data.type === 'qspi_clear_log') {
        if (qspiPmod) {
            qspiPmod.txLog = [];
            postQspiUpdate();
        }
    } else if (e.data.type === 'qspi_step_cycles') {
        const cycles = Math.max(1, Math.min(10000, Number(e.data.cycles) || 1));
        for (let i = 0; i < cycles; i++) {
            stepOneClockCycle();
        }
        sendSimUpdate(true);
    } else if (e.data.type === 'qspi_step_instruction') {
        const maxCycles = Math.max(1, Number(e.data.maxCycles) || 250);
        stepOneInstruction(maxCycles);
        sendSimUpdate(true);
    } else if (e.data.type === 'ack_request') {
        postMessage({ type: 'ack_response' });
    }
};

// MARK: - Simulation Subsystem
let waveAccumulator = 0;
let lastSimLoopTime = 0;
let wireDataNeedsClear = false;

function scheduleNext(cb) {
    if (typeof requestAnimationFrame !== 'undefined') {
        requestAnimationFrame(cb);
    } else {
        setTimeout(cb, 0);
    }
}

function getNetValue(netId) {
    if (netId === -1 || !instance?.exports?.wasm_wireData_ptr) return 0;
    const wireData = new Uint8Array(instance.exports.memory.buffer, instance.exports.wasm_wireData_ptr(), instance.exports.wasm_wireData_size());
    return wireData[netId] & 1;
}

function readBus(ids) {
    if (!instance?.exports?.wasm_wireData_ptr) return 0;
    const ptr = instance.exports.wasm_wireData_ptr();
    const size = instance.exports.wasm_wireData_size();
    const wireData = new Uint8Array(instance.exports.memory.buffer, ptr, size);
    let val = 0;
    for (let i = 0; i < 8; i++) {
        const id = ids[i];
        if (id !== -1 && id < size && (wireData[id] & 1)) {
            val |= (1 << i);
        }
    }
    return val;
}

function setWire(id, val) {
    if (id === -1 || !instance?.exports?.wasm_circuit_set_input) return;
    instance.exports.wasm_circuit_set_input(id, val ? 1 : 0);
}

function settleCircuit(maxWaves = 200) {
    if (!instance?.exports?.wasm_circuit_is_settled || !instance?.exports?.wasm_circuit_run_wave) return;
    let waves = 0;
    while (!instance.exports.wasm_circuit_is_settled() && waves < maxWaves) {
        instance.exports.wasm_circuit_run_wave();
        waves++;
    }
}

function syncQspiPmod() {
    if (!qspiPmod || !qspiPmod.enabled || !hasUioPins || !instance?.exports?.wasm_wireData_ptr) {
        return false;
    }
    const uioOut = readBus(uioOutIds);
    const uioOe = readBus(uioOeIds);
    const res = qspiPmod.observe(uioOut, uioOe, simCycleCount);
    const nextUioIn = res.uioIn & 0xFF;
    const driveMask = (res.driveMask ?? 0) & 0xFF;

    let changed = false;
    const ptr = instance.exports.wasm_wireData_ptr();
    const size = instance.exports.wasm_wireData_size();
    const wireData = new Uint8Array(instance.exports.memory.buffer, ptr, size);

    for (let i = 0; i < 8; i++) {
        const id = uioInIds[i];
        if (id === -1 || id >= size) continue;
        const isChipInput = ((uioOe >> i) & 1) === 0;
        const isDriven = ((driveMask >> i) & 1) !== 0;
        const bitVal = (nextUioIn >> i) & 1;
        const prevDrivenBit = lastDrivenUioIn === -1 ? -1 : ((lastDrivenUioIn >> i) & 1);

        if (isChipInput || isDriven || bitVal !== prevDrivenBit) {
            const curVal = wireData[id] & 1;
            if (curVal !== bitVal) {
                instance.exports.wasm_circuit_set_input(id, bitVal);
                changed = true;
            }
        }
    }
    lastDrivenUioIn = nextUioIn;
    return changed;
}

function performCleanReset({ clearRam = false } = {}) {
    if (!instance?.exports?.wasm_circuit_set_input) return;

    setWire(enaNetId, 1);
    for (let i = 0; i < 8; i++) {
        setWire(uioInIds[i], 0);
    }
    lastDrivenUioIn = 0;
    setWire(rstNNetId, 0);
    settleCircuit();

    for (let c = 0; c < 4; c++) {
        setWire(clkNetId, 0);
        settleCircuit();
        setWire(clkNetId, 1);
        settleCircuit();
    }

    setWire(clkNetId, 0);
    settleCircuit();
    setWire(rstNNetId, 1);
    settleCircuit();

    simCycleCount = 0;
    lastClkVal = 0;
    pendingVgaTick = false;

    if (qspiPmod) {
        qspiPmod.resetBusState();
        if (clearRam) {
            qspiPmod.clearRam('both');
        }
        lastDrivenUioIn = -1;
        if (syncQspiPmod()) {
            settleCircuit();
        }
    }
}

function stepOneClockCycle() {
    if (clkNetId === -1 || !instance?.exports?.wasm_circuit_set_input) return;
    settleCircuit();
    if (syncQspiPmod()) settleCircuit();

    if (getNetValue(clkNetId) !== 0) {
        setWire(clkNetId, 0);
        settleCircuit();
        if (syncQspiPmod()) settleCircuit();
    }
    lastClkVal = 0;

    // Rising edge (0 -> 1)
    setWire(clkNetId, 1);
    if (checkClockEdge()) {
        simCycleCount++;
        pendingVgaTick = true;
    }
    settleCircuit();
    if (pendingVgaTick) {
        if (instance.exports.wasm_vga_tick) instance.exports.wasm_vga_tick(1);
        pendingVgaTick = false;
    }
    if (syncQspiPmod()) settleCircuit();

    // Falling edge (1 -> 0)
    setWire(clkNetId, 0);
    checkClockEdge();
    settleCircuit();
    if (syncQspiPmod()) settleCircuit();
}

function stepOneInstruction(maxCycles = 250) {
    if (!qspiPmod || !qspiPmod.enabled || clkNetId === -1) {
        stepOneClockCycle();
        return;
    }

    const startFlashReads = qspiPmod.stats.flashReads;
    let fetched = false;
    let sawFlashHigh = false;
    let sawRamActive = false;
    let cyclesSinceFetch = 0;
    let idleAfterFetch = 0;

    for (let c = 0; c < maxCycles; c++) {
        stepOneClockCycle();

        const uioOut = readBus(uioOutIds);
        const flashCsHigh = (uioOut & 0x01) !== 0;
        const ramCsLow = ((uioOut & 0x40) === 0) || ((uioOut & 0x80) === 0);

        if (!fetched) {
            if (qspiPmod.stats.flashReads > startFlashReads) {
                fetched = true;
                cyclesSinceFetch = 0;
                idleAfterFetch = 0;
                if (flashCsHigh) {
                    sawFlashHigh = true;
                }
            }
        } else {
            cyclesSinceFetch++;
            if (!sawFlashHigh) {
                if (flashCsHigh) {
                    sawFlashHigh = true;
                    idleAfterFetch = 0;
                } else if (cyclesSinceFetch >= 2) {
                    // FLASH_CS_N stayed low past the 1-cycle release window:
                    // paired continuation (MOV/LDI/OUT already retired on falling edge 48).
                    break;
                }
            } else if (ramCsLow) {
                sawRamActive = true;
                idleAfterFetch = 0;
            } else if (sawRamActive) {
                idleAfterFetch++;
                if (!flashCsHigh || idleAfterFetch >= 2) break;
            } else {
                if (!flashCsHigh) break;
                idleAfterFetch++;
                if (idleAfterFetch >= 4) break;
            }
        }
    }
}

function buildQspiPayload() {
    if (!qspiPmod) return null;
    const snap = qspiPmod.getSnapshot({ ramAPage: qspiRamAPage, ramBPage: qspiRamBPage });
    return {
        ...snap,
        simCycleCount,
        uoOut: readBus(uoOutIds),
        uiIn: readBus(uiInIds),
        ramAPage: qspiRamAPage,
        ramBPage: qspiRamBPage
    };
}

function postQspiUpdate() {
    if (!qspiPmod) return;
    postMessage({ type: 'qspiUpdate', qspi: buildQspiPayload() });
}

function checkClockEdge() {
    const clkVal = getNetValue(clkNetId);
    let edgeDetected = false;
    if (clkVal === 1 && lastClkVal === 0) {
        edgeDetected = true;
    }
    lastClkVal = clkVal;
    return edgeDetected;
}

function sendSimUpdate(forceWireData = false) {
    const payload = { type: 'simUpdate' };
    const transferables = [];
    
    if (forceWireData && instance.exports.wasm_wireData_ptr) {
        const data = new Uint8Array(instance.exports.memory.buffer, instance.exports.wasm_wireData_ptr(), instance.exports.wasm_wireData_size()).slice();
        payload.wireData = data;
        if (instance.exports.wasm_circuit_is_settled) {
            payload.isSettled = !!instance.exports.wasm_circuit_is_settled();
        }
        transferables.push(data.buffer);
    }
    
    if (instance.exports.wasm_vga_buffer_ptr) {
        const vga = {
            stride: instance.exports.wasm_vga_stride(),
            width: instance.exports.wasm_vga_width(),
            height: instance.exports.wasm_vga_height(),
            rayX: instance.exports.wasm_vga_ray_x(),
            rayY: instance.exports.wasm_vga_ray_y(),
        };
        const vgaPtr = instance.exports.wasm_vga_buffer_ptr();
        if (vgaPtr) {
            const data = new Uint8Array(instance.exports.memory.buffer, vgaPtr, instance.exports.wasm_vga_buffer_size()).slice();
            vga.buffer = data;
            transferables.push(data.buffer);
        }
        payload.vga = vga;
    }

    if (qspiPmod) {
        payload.qspi = buildQspiPayload();
    }
    
    postMessage(payload, transferables);
    lastSimUpdate = performance.now();
}

function simLoop() {
    if (!simRunning) return;
    
    if (!instance || !instance.exports.wasm_circuit_is_settled) {
        scheduleNext(simLoop);
        return;
    }

    const now = performance.now();
    const isMax = simSpeed === 100;
    const timeLimit = isMax ? (now + 14) : (now + 2); // Spend up to 14ms (max) or 2ms (throttled)
    
    let iterCount = 0;
    
    if (isMax) {
        iterCount = 100000;
    } else if (simSpeed > 0) {
        // Clamp delta to prevent massive jumps if tab was sleeping
        const delta = Math.min(now - lastSimLoopTime, 100);
        
        // Logarithmic scale so speed=1 => 1 wps, speed=99 => 10000 wps
        const targetWavesPerSec = Math.pow(10, ((simSpeed - 1) / 98) * 4);
        waveAccumulator += (delta / 1000.0) * targetWavesPerSec;
        
        iterCount = Math.floor(waveAccumulator);
        if (iterCount > 0) {
            waveAccumulator -= iterCount;
        }
    } else if (autoClock) {
        // Speed slider is 0 (Paused) but autoClock is manually on
        // Leave logic iterCount at 0 so only clock edges run
        iterCount = 0;
    }
    
    lastSimLoopTime = now;

    let didWork = false;
    let loopChecks = 0;
    while (iterCount > 0) {
        if ((loopChecks & 63) === 0 && performance.now() >= timeLimit) break;
        loopChecks++;

        let isSettled = instance.exports.wasm_circuit_is_settled();
        
        if (!isSettled) {
            instance.exports.wasm_circuit_run_wave();
            if (instance.exports.wasm_circuit_is_settled()) {
                if (pendingVgaTick) {
                    if (instance.exports.wasm_vga_tick) instance.exports.wasm_vga_tick(1);
                    pendingVgaTick = false;
                }
                syncQspiPmod();
            }
            didWork = true;
            iterCount--;
        } else {
            if (syncQspiPmod()) {
                didWork = true;
                iterCount--;
                continue;
            }
            if (autoClock && clkNetId !== -1) {
                const val = getNetValue(clkNetId);
                instance.exports.wasm_circuit_set_input(clkNetId, val ? 0 : 1);
                if (checkClockEdge()) {
                    simCycleCount++;
                    pendingVgaTick = true;
                }
                
                // If it settled instantly (no logic depth or no feedback)
                if (instance.exports.wasm_circuit_is_settled()) {
                    if (pendingVgaTick) {
                        if (instance.exports.wasm_vga_tick) instance.exports.wasm_vga_tick(1);
                        pendingVgaTick = false;
                    }
                    syncQspiPmod();
                }
                didWork = true;
                iterCount--;
            } else {
                break; // Settled and no edge to trigger
            }
        }
    }
    
    const forceResync = (now - lastSimUpdate) > 100;
    const isSettled = instance.exports.wasm_circuit_is_settled();
    
    if (didWork) {
        wireDataNeedsClear = true;
    }
    
    let sendWireData = didWork;
    if (!didWork && forceResync && isSettled && wireDataNeedsClear) {
        sendWireData = true;
        wireDataNeedsClear = false;
    }
    
    if (didWork || forceResync) {
        // limit UI updates to ~60fps (16ms)
        // BUT: If the circuit is settled and we just did work, this is a 'final' state, send it immediately
        if ((now - lastSimUpdate) >= 16 || (isSettled && didWork)) {
            sendSimUpdate(sendWireData);
        }
    }
    
    scheduleNext(simLoop);
}
