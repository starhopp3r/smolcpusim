/**
 * Hardware-Accurate Tiny Tapeout QSPI Pmod Model (mole99/qspi-pmod)
 *
 * Devices on the shared 8-pin Tiny Tapeout uio[7:0] bus:
 *   - uio[0]: CS0  (W25Q128JVS SPI/QSPI NOR Flash, active-low, cuttable trace)
 *   - uio[1]: SD0  (MOSI / IO0)
 *   - uio[2]: SD1  (MISO / IO1)
 *   - uio[3]: SCK  (SPI Mode 0 clock)
 *   - uio[4]: SD2  (WP# / IO2)
 *   - uio[5]: SD3  (HOLD# / IO3)
 *   - uio[6]: CS1  (APS6404L-3SQR PSRAM A, active-low, cuttable trace)
 *   - uio[7]: CS2  (APS6404L-3SQR PSRAM B, active-low, cuttable trace)
 */

import { disassembleWord } from './smolcpu_asm.js';

export const QSPI_PINS = Object.freeze({
    FLASH_CS_N: 0x01,
    SD0_MOSI:   0x02,
    SD1_MISO:   0x04,
    SCK:        0x08,
    SD2:        0x10,
    SD3:        0x20,
    RAM_A_CS_N: 0x40,
    RAM_B_CS_N: 0x80,
});

const MASK_SD1  = QSPI_PINS.SD1_MISO;                                             // 0x04
const MASK_DUAL = QSPI_PINS.SD0_MOSI | QSPI_PINS.SD1_MISO;                        // 0x06
const MASK_QUAD = QSPI_PINS.SD0_MOSI | QSPI_PINS.SD1_MISO | QSPI_PINS.SD2 | QSPI_PINS.SD3; // 0x36

const MAX_TX_LOG = 100;
const FLASH_SIZE = 65536;
const PSRAM_SIZE = 65536;

function unpackQuad(uioVal) {
    return (((uioVal >> 1) & 1) << 0) |
           (((uioVal >> 2) & 1) << 1) |
           (((uioVal >> 4) & 1) << 2) |
           (((uioVal >> 5) & 1) << 3);
}

function packQuad(nibble) {
    return ((nibble & 1) ? QSPI_PINS.SD0_MOSI : 0) |
           ((nibble & 2) ? QSPI_PINS.SD1_MISO : 0) |
           ((nibble & 4) ? QSPI_PINS.SD2      : 0) |
           ((nibble & 8) ? QSPI_PINS.SD3      : 0);
}

function packDual(pair) {
    return ((pair & 1) ? QSPI_PINS.SD0_MOSI : 0) |
           ((pair & 2) ? QSPI_PINS.SD1_MISO : 0);
}

function hex2(v) {
    return (v & 0xFF).toString(16).toUpperCase().padStart(2, '0');
}

function hexAddr(addr) {
    if (addr === null || addr === undefined) return '—';
    return '0x' + (addr & 0xFFFFFF).toString(16).toUpperCase().padStart(addr <= 0xFF ? 2 : 6, '0');
}

function formatBytePreview(bytes, maxLen = 8) {
    if (!bytes || bytes.length === 0) return '—';
    const shown = bytes.slice(0, maxLen).map(hex2).join(' ');
    return bytes.length > maxLen ? `${shown} …(+${bytes.length - maxLen})` : shown;
}

function resolvePageOffset(page, memLength) {
    const raw = Number(page) || 0;
    if (raw <= 0) return 0;
    const offset = raw < 256 ? (raw << 8) : (raw & 0xFF00);
    return Math.min(offset, Math.max(0, memLength - 256));
}

// ============================================================================
// W25Q128JVS SPI/QSPI NOR Flash Model
// ============================================================================

const FLASH_OP_NAMES = Object.freeze({
    0x03: 'READ',
    0x0B: 'FAST_RD',
    0x3B: 'DUAL_RD',
    0x6B: 'QUAD_RD',
    0xEB: 'QIO_RD',
    0x9F: 'JEDEC_ID',
    0x05: 'RDSR1',
    0x35: 'RDSR2',
    0x06: 'WREN',
    0x04: 'WRDI',
    0x02: 'PP',
    0x20: 'SE',
    0xAB: 'RES',
});

export class W25Q128Flash {
    constructor(size = FLASH_SIZE) {
        this.mem = new Uint8Array(size);
        this.mem.fill(0xFF);
        this.loadedLength = 0;
        this.csCut = false;
        this.wel = false;
        this.sr2 = 0x02; // QE bit set
        this.lastReadAddr = null;
        this.lastWriteAddr = null;
        this.resetFsm();
    }

    resetFsm() {
        this.selected = false;
        this.prevSck = 0;
        this.driveMask = 0;
        this.outBits = 0;
        this._clearFrame();
    }

    resetRuntime() {
        this.wel = false;
        this.sr2 = 0x02;
        this.lastReadAddr = null;
        this.lastWriteAddr = null;
        this.resetFsm();
    }

    load(bytes) {
        this.mem.fill(0xFF);
        if (bytes && bytes.length > 0) {
            const len = Math.min(bytes.length, this.mem.length);
            this.mem.set(bytes.subarray ? bytes.subarray(0, len) : bytes.slice(0, len), 0);
            this.loadedLength = len;
        } else {
            this.loadedLength = 0;
        }
    }

    _clearFrame() {
        this.phase = 'CMD';
        this.pulses = 0;
        this.op = 0;
        this.cmdBits = 0;
        this.addr = 0;
        this.addrBits = 0;
        this.startAddr = null;
        this.curAddr = 0;
        this.pageOffset = 0;
        this.modeBits = 0;
        this.modeByte = 0;
        this.dummyRemaining = 0;
        this.outWidth = 1;
        this.outBitIdx = 0;
        this.curOutByte = 0xFF;
        this.fixedBuf = null;
        this.fixedIdx = 0;
        this.fixedRepeat = false;
        this.inByte = 0;
        this.inBitIdx = 0;
        this.txBytes = [];
        this.word0Cycle = null;
        this.isMemRead = false;
    }

    _readMemByte(addr) {
        const a = addr & 0xFFFFFF;
        return a < this.mem.length ? this.mem[a] : 0xFF;
    }

    _loadNextOutByte() {
        if (this.fixedBuf) {
            if (this.fixedIdx < this.fixedBuf.length) {
                this.curOutByte = this.fixedBuf[this.fixedIdx];
            } else if (this.fixedRepeat && this.fixedBuf.length > 0) {
                this.curOutByte = this.fixedBuf[this.fixedBuf.length - 1];
            } else {
                this.curOutByte = 0x00;
            }
        } else {
            this.curOutByte = this._readMemByte(this.curAddr);
        }
    }

    _enterDataOut(outWidth, { fixedBuf = null, fixedRepeat = false, isMemRead = false } = {}) {
        this.phase = 'DATA_OUT';
        this.outWidth = outWidth;
        this.outBitIdx = 0;
        this.fixedBuf = fixedBuf;
        this.fixedIdx = 0;
        this.fixedRepeat = fixedRepeat;
        this.isMemRead = isMemRead;
        this._loadNextOutByte();
    }

    _dispatchCommand() {
        switch (this.op) {
            case 0x03: // Standard Read (1-1-1)
            case 0x0B: // Fast Read (1-1-1 + 8 dummy)
            case 0x3B: // Dual Output Fast Read (1-1-2 + 8 dummy)
            case 0x6B: // Quad Output Fast Read (1-1-4 + 8 dummy)
            case 0x02: // Page Program (1-1-1)
            case 0x20: // Sector Erase (4KB)
                this.phase = 'ADDR_1';
                this.addr = 0;
                this.addrBits = 0;
                break;
            case 0xEB: // Quad I/O Fast Read (1-4-4: 6 addr nibbles + 2 mode + 4 dummy)
                this.phase = 'ADDR_4';
                this.addr = 0;
                this.addrBits = 0;
                break;
            case 0x9F: // JEDEC ID
                this._enterDataOut(1, { fixedBuf: [0xEF, 0x40, 0x18], fixedRepeat: false });
                break;
            case 0x05: // Read SR1
                this._enterDataOut(1, { fixedBuf: [this.wel ? 0x02 : 0x00], fixedRepeat: true });
                break;
            case 0x35: // Read SR2
                this._enterDataOut(1, { fixedBuf: [this.sr2], fixedRepeat: true });
                break;
            case 0xAB: // Release Power-Down / Device ID (24 dummy clocks -> 0x17)
                this.phase = 'DUMMY';
                this.dummyRemaining = 24;
                break;
            case 0x06: // WREN
            case 0x04: // WRDI
                this.phase = 'DONE';
                break;
            default:
                this.phase = 'DONE';
                break;
        }
    }

    _finishAddress() {
        this.startAddr = this.addr & 0xFFFFFF;
        this.curAddr = this.startAddr;
        this.pageOffset = this.startAddr & 0xFF;

        switch (this.op) {
            case 0x03:
                this._enterDataOut(1, { isMemRead: true });
                break;
            case 0x0B:
            case 0x3B:
            case 0x6B:
                this.phase = 'DUMMY';
                this.dummyRemaining = 8;
                break;
            case 0xEB:
                this.phase = 'MODE_4';
                this.modeBits = 0;
                this.modeByte = 0;
                break;
            case 0x02:
                this.phase = 'DATA_IN';
                this.inByte = 0;
                this.inBitIdx = 0;
                break;
            case 0x20:
                this.phase = 'DONE';
                break;
            default:
                this.phase = 'DONE';
                break;
        }
    }

    _finishDummy() {
        switch (this.op) {
            case 0x0B:
                this._enterDataOut(1, { isMemRead: true });
                break;
            case 0x3B:
                this._enterDataOut(2, { isMemRead: true });
                break;
            case 0x6B:
            case 0xEB:
                this._enterDataOut(4, { isMemRead: true });
                break;
            case 0xAB:
                this._enterDataOut(1, { fixedBuf: [0x17], fixedRepeat: true });
                break;
            default:
                this.phase = 'DONE';
                break;
        }
    }

    _shiftOutFalling() {
        if (this.phase !== 'DATA_OUT') {
            this.driveMask = 0;
            this.outBits = 0;
            return;
        }
        const shift = 8 - this.outWidth - this.outBitIdx;
        const mask = (1 << this.outWidth) - 1;
        const chunk = (this.curOutByte >> shift) & mask;

        if (this.outWidth === 1) {
            this.driveMask = MASK_SD1;
            this.outBits = chunk ? QSPI_PINS.SD1_MISO : 0;
        } else if (this.outWidth === 2) {
            this.driveMask = MASK_DUAL;
            this.outBits = packDual(chunk);
        } else {
            this.driveMask = MASK_QUAD;
            this.outBits = packQuad(chunk);
        }
    }

    observe(csLow, sck, masterDataBits, cycle = 0) {
        let completedTx = null;
        let wordFetched = null;

        if (csLow && !this.selected) {
            // CS falling edge: begin new SPI transaction
            this._clearFrame();
            this.driveMask = 0;
            this.outBits = 0;
            this.selected = true;
            this.prevSck = sck;
            return { driveMask: 0, outBits: 0, completedTx: null, wordFetched: null };
        }

        if (!csLow) {
            if (this.selected) {
                // CS rising edge: finalize transaction
                completedTx = this._finishFrame(cycle);
                this.selected = false;
                this.driveMask = 0;
                this.outBits = 0;
            }
            this.prevSck = sck;
            return { driveMask: 0, outBits: 0, completedTx, wordFetched: null };
        }

        // Device is selected
        if (sck && !this.prevSck) {
            // SCK rising edge (Mode 0 sample)
            this.pulses++;
            const mosi = (masterDataBits & QSPI_PINS.SD0_MOSI) ? 1 : 0;

            if (this.phase === 'CMD') {
                this.op = ((this.op << 1) | mosi) & 0xFF;
                this.cmdBits++;
                if (this.cmdBits === 8) {
                    this._dispatchCommand();
                }
            } else if (this.phase === 'ADDR_1') {
                this.addr = ((this.addr << 1) | mosi) & 0xFFFFFF;
                this.addrBits++;
                if (this.addrBits === 24) {
                    this._finishAddress();
                }
            } else if (this.phase === 'ADDR_4') {
                this.addr = ((this.addr << 4) | unpackQuad(masterDataBits)) & 0xFFFFFF;
                this.addrBits += 4;
                if (this.addrBits === 24) {
                    this._finishAddress();
                }
            } else if (this.phase === 'MODE_4') {
                this.modeByte = ((this.modeByte << 4) | unpackQuad(masterDataBits)) & 0xFF;
                this.modeBits += 4;
                if (this.modeBits === 8) {
                    this.phase = 'DUMMY';
                    this.dummyRemaining = 4;
                }
            } else if (this.phase === 'DUMMY') {
                this.dummyRemaining--;
                if (this.dummyRemaining === 0) {
                    this._finishDummy();
                }
            } else if (this.phase === 'DATA_OUT') {
                this.outBitIdx += this.outWidth;
                if (this.outBitIdx >= 8) {
                    this.txBytes.push(this.curOutByte);
                    if (this.isMemRead) {
                        this.lastReadAddr = this.curAddr;
                        // Detect smolcpu 16-bit instruction fetch completion at bit 48 and paired continuation at bit 64
                        if (this.op === 0x03 && this.startAddr !== null && this.startAddr < 0x2000 && (this.startAddr & 1) === 0) {
                            if (this.txBytes.length === 2 && this.pulses === 48) {
                                const word = (this.txBytes[0] << 8) | this.txBytes[1];
                                this.word0Cycle = cycle;
                                wordFetched = { pc: this.startAddr >> 1, word, isContinuation: false };
                            } else if (this.txBytes.length === 4 && this.pulses === 64) {
                                const word = (this.txBytes[2] << 8) | this.txBytes[3];
                                wordFetched = { pc: (this.startAddr + 2) >> 1, word, isContinuation: true };
                            }
                        }
                        this.curAddr = (this.curAddr + 1) & 0xFFFFFF;
                    } else if (this.fixedBuf) {
                        this.fixedIdx++;
                    }
                    this.outBitIdx = 0;
                    this._loadNextOutByte();
                }
            } else if (this.phase === 'DATA_IN') {
                this.inByte = ((this.inByte << 1) | mosi) & 0xFF;
                this.inBitIdx++;
                if (this.inBitIdx === 8) {
                    if (this.op === 0x02 && this.wel) {
                        const targetAddr = (this.startAddr & 0xFFFF00) | (this.pageOffset & 0xFF);
                        if (targetAddr < this.mem.length) {
                            this.mem[targetAddr] &= this.inByte;
                        }
                        this.lastWriteAddr = targetAddr;
                        this.pageOffset = (this.pageOffset + 1) & 0xFF;
                    }
                    this.txBytes.push(this.inByte);
                    this.inByte = 0;
                    this.inBitIdx = 0;
                }
            }
        } else if (!sck && this.prevSck) {
            // SCK falling edge (Mode 0 shift-out for next rising edge)
            this._shiftOutFalling();
        }

        this.prevSck = sck;
        return { driveMask: this.driveMask, outBits: this.outBits, completedTx: null, wordFetched };
    }

    _finishFrame(cycle) {
        if (this.pulses < 8) return null;

        if (this.op === 0x06 && this.pulses === 8) {
            this.wel = true;
        } else if (this.op === 0x04 && this.pulses === 8) {
            this.wel = false;
        } else if (this.op === 0x02 && this.wel && this.txBytes.length > 0) {
            this.wel = false;
        } else if (this.op === 0x20 && this.wel && this.pulses === 32) {
            const sectorBase = this.startAddr & 0xFFF000;
            if (sectorBase < this.mem.length) {
                this.mem.fill(0xFF, sectorBase, Math.min(sectorBase + 4096, this.mem.length));
            }
            this.wel = false;
        }

        const isReadOp = (this.op === 0x03 || this.op === 0x0B || this.op === 0x3B || this.op === 0x6B || this.op === 0xEB);
        const opName = FLASH_OP_NAMES[this.op] || `OP_${hex2(this.op)}`;

        return {
            device: 'flash',
            cycle,
            word0Cycle: this.word0Cycle,
            op: this.op,
            opName,
            addr: this.startAddr,
            bytes: this.txBytes.slice(),
            pulses: this.pulses,
            isReadOp,
        };
    }
}

// ============================================================================
// APS6404L-3SQR SPI/QPI PSRAM Model
// ============================================================================

const PSRAM_OP_NAMES = Object.freeze({
    0x03: 'READ',
    0x0B: 'FAST_RD',
    0xEB: 'QIO_RD',
    0x02: 'WRITE',
    0x38: 'QWRITE',
    0x35: 'QPI_EN',
    0xF5: 'QPI_EX',
    0x66: 'RSTEN',
    0x99: 'RST',
    0x9F: 'READ_ID',
});

const APS6404L_ID = Object.freeze([0x0D, 0x5D, 0x50, 0x00, 0x00, 0x00, 0x00, 0x00]);

export class APS6404LPsram {
    constructor(name = 'ramA', size = PSRAM_SIZE) {
        this.name = name;
        this.mem = new Uint8Array(size);
        this.csCut = false;
        this.qpiMode = false;
        this.resetEnabled = false;
        this.lastReadAddr = null;
        this.lastWriteAddr = null;
        this.resetFsm();
    }

    resetFsm() {
        this.selected = false;
        this.prevSck = 0;
        this.driveMask = 0;
        this.outBits = 0;
        this._clearFrame();
    }

    resetRuntime() {
        this.qpiMode = false;
        this.resetEnabled = false;
        this.resetFsm();
    }

    clear() {
        this.mem.fill(0);
        this.lastReadAddr = null;
        this.lastWriteAddr = null;
    }

    _clearFrame() {
        this.phase = 'CMD';
        this.pulses = 0;
        this.op = 0;
        this.cmdBits = 0;
        this.frameQpi = this.qpiMode;
        this.addr = 0;
        this.addrBits = 0;
        this.startAddr = null;
        this.curAddr = 0;
        this.dummyRemaining = 0;
        this.outWidth = 1;
        this.outBitIdx = 0;
        this.curOutByte = 0x00;
        this.fixedBuf = null;
        this.fixedIdx = 0;
        this.inWidth = 1;
        this.inByte = 0;
        this.inBitIdx = 0;
        this.txBytes = [];
        this.isMemRead = false;
        this.isMemWrite = false;
    }

    _loadNextOutByte() {
        if (this.fixedBuf) {
            this.curOutByte = this.fixedIdx < this.fixedBuf.length ? this.fixedBuf[this.fixedIdx] : 0x00;
        } else {
            this.curOutByte = this.mem[this.curAddr % this.mem.length];
        }
    }

    _enterDataOut(outWidth, { fixedBuf = null, isMemRead = false } = {}) {
        this.phase = 'DATA_OUT';
        this.outWidth = outWidth;
        this.outBitIdx = 0;
        this.fixedBuf = fixedBuf;
        this.fixedIdx = 0;
        this.isMemRead = isMemRead;
        this._loadNextOutByte();
    }

    _dispatchCommand() {
        if (this.op !== 0x66 && this.op !== 0x99) {
            this.resetEnabled = false;
        }

        if (this.frameQpi) {
            switch (this.op) {
                case 0x0B: // Fast Read QPI (4-4-4 + 4 wait clocks)
                case 0xEB: // Fast Read Quad QPI (4-4-4 + 6 wait clocks)
                case 0x02: // Write QPI (4-4-4)
                case 0x38: // Quad Write QPI (4-4-4)
                    this.phase = 'ADDR_4';
                    this.addr = 0;
                    this.addrBits = 0;
                    break;
                case 0xF5: // Exit QPI
                case 0x66: // Reset Enable
                case 0x99: // Reset
                    this.phase = 'DONE';
                    break;
                default:
                    this.phase = 'DONE';
                    break;
            }
            return;
        }

        // Standard SPI command mode
        switch (this.op) {
            case 0x03: // Read (1-1-1, 0 dummy)
            case 0x0B: // Fast Read (1-1-1, 8 dummy)
            case 0x02: // Write (1-1-1)
            case 0x9F: // Read ID (1-1-1, 24 don't-care addr bits -> 8-byte ID)
                this.phase = 'ADDR_1';
                this.addr = 0;
                this.addrBits = 0;
                break;
            case 0xEB: // Fast Read Quad (1-4-4, 6 wait clocks)
            case 0x38: // Quad Write (1-4-4)
                this.phase = 'ADDR_4';
                this.addr = 0;
                this.addrBits = 0;
                break;
            case 0x35: // Enter QPI
            case 0xF5: // Exit QPI (no-op in SPI)
            case 0x66: // Reset Enable
            case 0x99: // Reset
                this.phase = 'DONE';
                break;
            default:
                this.phase = 'DONE';
                break;
        }
    }

    _finishAddress() {
        this.startAddr = this.addr & 0xFFFFFF;
        this.curAddr = this.startAddr;

        switch (this.op) {
            case 0x03:
                this._enterDataOut(1, { isMemRead: true });
                break;
            case 0x0B:
                this.phase = 'DUMMY';
                this.dummyRemaining = this.frameQpi ? 4 : 8;
                break;
            case 0xEB:
                this.phase = 'DUMMY';
                this.dummyRemaining = 6;
                break;
            case 0x02:
                this.phase = 'DATA_IN';
                this.inWidth = this.frameQpi ? 4 : 1;
                this.inByte = 0;
                this.inBitIdx = 0;
                this.isMemWrite = true;
                break;
            case 0x38:
                this.phase = 'DATA_IN';
                this.inWidth = 4;
                this.inByte = 0;
                this.inBitIdx = 0;
                this.isMemWrite = true;
                break;
            case 0x9F:
                this.startAddr = null;
                this._enterDataOut(1, { fixedBuf: APS6404L_ID });
                break;
            default:
                this.phase = 'DONE';
                break;
        }
    }

    _finishDummy() {
        if (this.op === 0x0B) {
            this._enterDataOut(this.frameQpi ? 4 : 1, { isMemRead: true });
        } else if (this.op === 0xEB) {
            this._enterDataOut(4, { isMemRead: true });
        } else {
            this.phase = 'DONE';
        }
    }

    _shiftOutFalling() {
        if (this.phase !== 'DATA_OUT') {
            this.driveMask = 0;
            this.outBits = 0;
            return;
        }
        const shift = 8 - this.outWidth - this.outBitIdx;
        const mask = (1 << this.outWidth) - 1;
        const chunk = (this.curOutByte >> shift) & mask;

        if (this.outWidth === 1) {
            this.driveMask = MASK_SD1;
            this.outBits = chunk ? QSPI_PINS.SD1_MISO : 0;
        } else {
            this.driveMask = MASK_QUAD;
            this.outBits = packQuad(chunk);
        }
    }

    observe(csLow, sck, masterDataBits, cycle = 0) {
        let completedTx = null;

        if (csLow && !this.selected) {
            this._clearFrame();
            this.driveMask = 0;
            this.outBits = 0;
            this.selected = true;
            this.prevSck = sck;
            return { driveMask: 0, outBits: 0, completedTx: null };
        }

        if (!csLow) {
            if (this.selected) {
                completedTx = this._finishFrame(cycle);
                this.selected = false;
                this.driveMask = 0;
                this.outBits = 0;
            }
            this.prevSck = sck;
            return { driveMask: 0, outBits: 0, completedTx };
        }

        if (sck && !this.prevSck) {
            // SCK rising edge (Mode 0 sample)
            this.pulses++;
            const mosi = (masterDataBits & QSPI_PINS.SD0_MOSI) ? 1 : 0;

            if (this.phase === 'CMD') {
                if (this.frameQpi) {
                    this.op = ((this.op << 4) | unpackQuad(masterDataBits)) & 0xFF;
                    this.cmdBits += 4;
                } else {
                    this.op = ((this.op << 1) | mosi) & 0xFF;
                    this.cmdBits++;
                }
                if (this.cmdBits === 8) {
                    this._dispatchCommand();
                }
            } else if (this.phase === 'ADDR_1') {
                this.addr = ((this.addr << 1) | mosi) & 0xFFFFFF;
                this.addrBits++;
                if (this.addrBits === 24) {
                    this._finishAddress();
                }
            } else if (this.phase === 'ADDR_4') {
                this.addr = ((this.addr << 4) | unpackQuad(masterDataBits)) & 0xFFFFFF;
                this.addrBits += 4;
                if (this.addrBits === 24) {
                    this._finishAddress();
                }
            } else if (this.phase === 'DUMMY') {
                this.dummyRemaining--;
                if (this.dummyRemaining === 0) {
                    this._finishDummy();
                }
            } else if (this.phase === 'DATA_OUT') {
                this.outBitIdx += this.outWidth;
                if (this.outBitIdx >= 8) {
                    this.txBytes.push(this.curOutByte);
                    if (this.isMemRead) {
                        this.lastReadAddr = this.curAddr % this.mem.length;
                        this.curAddr = (this.curAddr + 1) & 0xFFFFFF;
                    } else if (this.fixedBuf) {
                        this.fixedIdx++;
                    }
                    this.outBitIdx = 0;
                    this._loadNextOutByte();
                }
            } else if (this.phase === 'DATA_IN') {
                if (this.inWidth === 4) {
                    this.inByte = ((this.inByte << 4) | unpackQuad(masterDataBits)) & 0xFF;
                    this.inBitIdx += 4;
                } else {
                    this.inByte = ((this.inByte << 1) | mosi) & 0xFF;
                    this.inBitIdx++;
                }
                if (this.inBitIdx === 8) {
                    // Commit byte immediately on 8th data bit (2nd nibble) rising edge
                    const writeIdx = this.curAddr % this.mem.length;
                    this.mem[writeIdx] = this.inByte;
                    this.lastWriteAddr = writeIdx;
                    this.txBytes.push(this.inByte);
                    this.curAddr = (this.curAddr + 1) & 0xFFFFFF;
                    this.inByte = 0;
                    this.inBitIdx = 0;
                }
            }
        } else if (!sck && this.prevSck) {
            // SCK falling edge (Mode 0 shift-out)
            this._shiftOutFalling();
        }

        this.prevSck = sck;
        return { driveMask: this.driveMask, outBits: this.outBits, completedTx: null };
    }

    _finishFrame(cycle) {
        const minCmdPulses = this.frameQpi ? 2 : 8;
        if (this.pulses < minCmdPulses) return null;

        let resetApplied = false;
        if (this.op === 0x35 && !this.frameQpi && this.pulses === 8) {
            this.qpiMode = true;
            this.resetEnabled = false;
        } else if (this.op === 0xF5 && this.pulses === minCmdPulses) {
            this.qpiMode = false;
            this.resetEnabled = false;
        } else if (this.op === 0x66 && this.pulses === minCmdPulses) {
            this.resetEnabled = true;
        } else if (this.op === 0x99 && this.pulses === minCmdPulses) {
            if (this.resetEnabled) {
                this.qpiMode = false;
                resetApplied = true;
            }
            this.resetEnabled = false;
        } else {
            this.resetEnabled = false;
        }

        const isReadOp = (this.op === 0x03 || this.op === 0x0B || this.op === 0xEB);
        const isWriteOp = (this.op === 0x02 || this.op === 0x38);
        const opName = PSRAM_OP_NAMES[this.op] || `OP_${hex2(this.op)}`;

        return {
            device: this.name,
            cycle,
            op: this.op,
            opName,
            addr: this.startAddr,
            bytes: this.txBytes.slice(),
            pulses: this.pulses,
            isReadOp,
            isWriteOp,
            resetApplied,
        };
    }
}

// ============================================================================
// QSPI Pmod Bus Controller
// ============================================================================

export class QspiPmod {
    constructor() {
        this.enabled = true;
        this.flash = new W25Q128Flash(FLASH_SIZE);
        this.ramA = new APS6404LPsram('ramA', PSRAM_SIZE);
        this.ramB = new APS6404LPsram('ramB', PSRAM_SIZE);
        this.txLog = [];
        this.stats = {
            flashReads: 0,
            flashPairedReads: 0,
            ramAReads: 0,
            ramAWrites: 0,
            ramBReads: 0,
            ramBWrites: 0,
            violations: 0,
        };
        this.lastFetchedPc = null;
        this.lastFetchedWord = null;
        this.lastFetchedAsm = null;
        this.lastViolation = null;
        this.lastUioOut = 0xF1;
        this.lastUioOe = 0xFB;
        this.lastUioIn = 0;
        this._lastDriveMask = 0;
        this._inSimultaneousCs = false;
        this._nextTxId = 1;
        this._activeDevice = null;
    }

    _pushLog(entry) {
        this.txLog.push({ id: this._nextTxId++, ...entry });
        if (this.txLog.length > MAX_TX_LOG) {
            this.txLog.splice(0, this.txLog.length - MAX_TX_LOG);
        }
    }

    _recordCompletedTx(tx) {
        if (!tx) return;

        if (tx.device === 'flash') {
            // Special handling for smolcpu paired 64-pulse Flash 0x03 continuation fetches
            if (tx.op === 0x03 && tx.pulses === 64 && tx.bytes.length === 4 &&
                tx.addr !== null && tx.addr < 0x2000 && (tx.addr & 1) === 0) {
                const word0 = (tx.bytes[0] << 8) | tx.bytes[1];
                const word1 = (tx.bytes[2] << 8) | tx.bytes[3];
                const asm0 = disassembleWord(word0);
                const asm1 = disassembleWord(word1);

                this.stats.flashReads += 2;
                this.stats.flashPairedReads += 1;

                this._pushLog({
                    cycle: tx.word0Cycle ?? tx.cycle,
                    device: 'flash',
                    op: tx.op,
                    opName: 'READ',
                    addr: tx.addr,
                    bytes: tx.bytes.slice(0, 2),
                    pulses: 48,
                    isContinuation: false,
                    decoded: asm0,
                });
                this._pushLog({
                    cycle: tx.cycle,
                    device: 'flash',
                    op: tx.op,
                    opName: 'READ+CONT',
                    addr: tx.addr + 2,
                    bytes: tx.bytes.slice(2, 4),
                    pulses: 16,
                    isContinuation: true,
                    decoded: asm1,
                });
                return;
            }

            let decoded = '';
            if (tx.isReadOp) {
                this.stats.flashReads += 1;
                if (tx.op === 0x03 && tx.bytes.length === 2 &&
                    tx.addr !== null && tx.addr < 0x2000 && (tx.addr & 1) === 0) {
                    const word = (tx.bytes[0] << 8) | tx.bytes[1];
                    decoded = disassembleWord(word);
                } else {
                    decoded = `FLASH[${hexAddr(tx.addr)}] → ${formatBytePreview(tx.bytes)}`;
                }
            } else if (tx.op === 0x9F) {
                decoded = `W25Q128 (${formatBytePreview(tx.bytes)})`;
            } else if (tx.op === 0x05) {
                decoded = `SR1 = 0x${tx.bytes.length ? hex2(tx.bytes[0]) : '00'}`;
            } else if (tx.op === 0x35) {
                decoded = `SR2 = 0x${tx.bytes.length ? hex2(tx.bytes[0]) : '02'}`;
            } else if (tx.op === 0x02) {
                decoded = `PP[${hexAddr(tx.addr)}] ← ${formatBytePreview(tx.bytes)}`;
            } else if (tx.op === 0x20) {
                decoded = `ERASE 4KB @ ${hexAddr(tx.addr !== null ? (tx.addr & 0xFFF000) : null)}`;
            } else if (tx.op === 0xAB) {
                decoded = tx.bytes.length ? `DEV_ID = 0x${hex2(tx.bytes[0])}` : 'RELEASE PD';
            } else {
                decoded = tx.opName;
            }

            this._pushLog({
                cycle: tx.cycle,
                device: 'flash',
                op: tx.op,
                opName: tx.opName,
                addr: tx.addr,
                bytes: tx.bytes,
                pulses: tx.pulses,
                isContinuation: false,
                decoded,
            });
            return;
        }

        // PSRAM A or PSRAM B
        const isA = tx.device === 'ramA';
        const label = isA ? 'RAM_A' : 'RAM_B';
        let decoded = '';

        if (tx.isReadOp) {
            if (isA) this.stats.ramAReads += 1;
            else this.stats.ramBReads += 1;
            decoded = `${label}[${hexAddr(tx.addr)}] → ${formatBytePreview(tx.bytes)}`;
        } else if (tx.isWriteOp) {
            if (tx.bytes.length > 0) {
                if (isA) this.stats.ramAWrites += 1;
                else this.stats.ramBWrites += 1;
                decoded = `${label}[${hexAddr(tx.addr)}] ← ${formatBytePreview(tx.bytes)}`;
            } else {
                decoded = `${label}[${hexAddr(tx.addr)}] ABORTED`;
            }
        } else if (tx.op === 0x9F) {
            decoded = `APS6404L (${formatBytePreview(tx.bytes, 3)})`;
        } else if (tx.op === 0x35) {
            decoded = 'ENTER QPI';
        } else if (tx.op === 0xF5) {
            decoded = 'EXIT QPI';
        } else if (tx.op === 0x66) {
            decoded = 'RESET ENABLE';
        } else if (tx.op === 0x99) {
            decoded = tx.resetApplied ? 'RESET (applied)' : 'RESET (ignored)';
        } else {
            decoded = tx.opName;
        }

        this._pushLog({
            cycle: tx.cycle,
            device: tx.device,
            op: tx.op,
            opName: tx.opName,
            addr: tx.addr,
            bytes: tx.bytes,
            pulses: tx.pulses,
            isContinuation: false,
            decoded,
        });
    }

    observe(uioOut, uioOe, cycle = 0) {
        const out = uioOut & 0xFF;
        const oe = uioOe & 0xFF;

        this.lastUioOut = out;
        this.lastUioOe = oe;

        if (!this.enabled) {
            const changed = this.lastUioIn !== 0 || this._lastDriveMask !== 0;
            this.lastUioIn = 0;
            this._lastDriveMask = 0;
            this._activeDevice = null;
            return { uioIn: 0, driveMask: 0, changed, txCompleted: false, activeDevice: null };
        }

        // Pull-ups keep undriven CS pins (oe=0) and cut-trace CS pins high (deselected = 1)
        const flashCs = (!this.flash.csCut && (oe & QSPI_PINS.FLASH_CS_N))
            ? ((out & QSPI_PINS.FLASH_CS_N) ? 1 : 0) : 1;
        const ramACs = (!this.ramA.csCut && (oe & QSPI_PINS.RAM_A_CS_N))
            ? ((out & QSPI_PINS.RAM_A_CS_N) ? 1 : 0) : 1;
        const ramBCs = (!this.ramB.csCut && (oe & QSPI_PINS.RAM_B_CS_N))
            ? ((out & QSPI_PINS.RAM_B_CS_N) ? 1 : 0) : 1;

        const sck = (oe & QSPI_PINS.SCK) ? ((out & QSPI_PINS.SCK) ? 1 : 0) : 0;
        const masterDataBits = out & oe & MASK_QUAD;

        // Check simultaneous chip select violation
        const activeNames = [];
        if (flashCs === 0) activeNames.push('Flash');
        if (ramACs === 0) activeNames.push('RAM A');
        if (ramBCs === 0) activeNames.push('RAM B');

        if (activeNames.length > 1) {
            if (!this._inSimultaneousCs) {
                this.stats.violations += 1;
                this.lastViolation = `Cycle ${cycle}: Simultaneous chip select active (${activeNames.join(' + ')})`;
                this._inSimultaneousCs = true;
            }
        } else {
            this._inSimultaneousCs = false;
        }

        const fRes = this.flash.observe(flashCs === 0, sck, masterDataBits, cycle);
        const aRes = this.ramA.observe(ramACs === 0, sck, masterDataBits, cycle);
        const bRes = this.ramB.observe(ramBCs === 0, sck, masterDataBits, cycle);

        if (fRes.wordFetched) {
            this.lastFetchedPc = fRes.wordFetched.pc;
            this.lastFetchedWord = fRes.wordFetched.word;
            this.lastFetchedAsm = disassembleWord(fRes.wordFetched.word);
        }

        let txCompleted = false;
        if (fRes.completedTx) { this._recordCompletedTx(fRes.completedTx); txCompleted = true; }
        if (aRes.completedTx) { this._recordCompletedTx(aRes.completedTx); txCompleted = true; }
        if (bRes.completedTx) { this._recordCompletedTx(bRes.completedTx); txCompleted = true; }

        const driveMask = (fRes.driveMask | aRes.driveMask | bRes.driveMask) & MASK_QUAD;
        const uioIn = ((fRes.outBits & fRes.driveMask) |
                       (aRes.outBits & aRes.driveMask) |
                       (bRes.outBits & bRes.driveMask)) & MASK_QUAD;

        const changed = (uioIn !== this.lastUioIn) || (driveMask !== this._lastDriveMask);
        this.lastUioIn = uioIn;
        this._lastDriveMask = driveMask;

        let activeDevice = null;
        if (activeNames.length > 1) {
            activeDevice = 'conflict';
        } else if (flashCs === 0) {
            activeDevice = 'flash';
        } else if (ramACs === 0) {
            activeDevice = 'ramA';
        } else if (ramBCs === 0) {
            activeDevice = 'ramB';
        }
        this._activeDevice = activeDevice;

        return { uioIn, driveMask, changed, txCompleted, activeDevice };
    }

    loadFlash(bytes) {
        this.flash.load(bytes);
        this.resetBusState();
    }

    clearRam(which = 'both') {
        if (which === 'ramA' || which === 'both') {
            this.ramA.clear();
        }
        if (which === 'ramB' || which === 'both') {
            this.ramB.clear();
        }
    }

    writeRam(device, addr, val) {
        const target = device === 'ramB' ? this.ramB : this.ramA;
        const idx = ((addr >>> 0) % target.mem.length);
        target.mem[idx] = val & 0xFF;
        target.lastWriteAddr = idx;
    }

    setCsCut({ flash, ramA, ramB } = {}) {
        if (typeof flash === 'boolean') this.flash.csCut = flash;
        if (typeof ramA === 'boolean') this.ramA.csCut = ramA;
        if (typeof ramB === 'boolean') this.ramB.csCut = ramB;
    }

    resetBusState() {
        this.flash.resetRuntime();
        this.ramA.resetRuntime();
        this.ramB.resetRuntime();
        this.txLog = [];
        this.stats = {
            flashReads: 0,
            flashPairedReads: 0,
            ramAReads: 0,
            ramAWrites: 0,
            ramBReads: 0,
            ramBWrites: 0,
            violations: 0,
        };
        this.lastFetchedPc = null;
        this.lastFetchedWord = null;
        this.lastFetchedAsm = null;
        this.lastViolation = null;
        this.lastUioIn = 0;
        this._lastDriveMask = 0;
        this._inSimultaneousCs = false;
        this._nextTxId = 1;
        this._activeDevice = null;
    }

    getSnapshot(opts = {}) {
        const out = this.lastUioOut;
        const oe = this.lastUioOe;
        const inp = this.lastUioIn;

        const csFlash = (!this.flash.csCut && (oe & QSPI_PINS.FLASH_CS_N))
            ? ((out & QSPI_PINS.FLASH_CS_N) ? 1 : 0) : 1;
        const csRamA = (!this.ramA.csCut && (oe & QSPI_PINS.RAM_A_CS_N))
            ? ((out & QSPI_PINS.RAM_A_CS_N) ? 1 : 0) : 1;
        const csRamB = (!this.ramB.csCut && (oe & QSPI_PINS.RAM_B_CS_N))
            ? ((out & QSPI_PINS.RAM_B_CS_N) ? 1 : 0) : 1;
        const sck = (oe & QSPI_PINS.SCK) ? ((out & QSPI_PINS.SCK) ? 1 : 0) : 0;

        const pinLevel = (bit, mask) => (oe & mask) ? ((out >> bit) & 1) : ((inp >> bit) & 1);

        const ramAOffset = resolvePageOffset(opts.ramAPage, this.ramA.mem.length);
        const ramBOffset = resolvePageOffset(opts.ramBPage, this.ramB.mem.length);

        return {
            enabled: this.enabled,
            csCut: {
                flash: this.flash.csCut,
                ramA: this.ramA.csCut,
                ramB: this.ramB.csCut,
            },
            activeDevice: this._activeDevice,
            pins: {
                uioOut: out,
                uioOe: oe,
                uioIn: inp,
                csFlash,
                csRamA,
                csRamB,
                sck,
                mosi: pinLevel(1, QSPI_PINS.SD0_MOSI),
                miso: pinLevel(2, QSPI_PINS.SD1_MISO),
                sd2:  pinLevel(4, QSPI_PINS.SD2),
                sd3:  pinLevel(5, QSPI_PINS.SD3),
            },
            stats: { ...this.stats },
            lastFetchedPc: this.lastFetchedPc,
            lastFetchedWord: this.lastFetchedWord,
            lastFetchedAsm: this.lastFetchedAsm,
            lastViolation: this.lastViolation,
            txLog: this.txLog.slice(),
            flashLength: this.flash.loadedLength,
            flashPreview: this.flash.mem.slice(0, 512),
            ramAPreview: this.ramA.mem.slice(ramAOffset, ramAOffset + 256),
            ramBPreview: this.ramB.mem.slice(ramBOffset, ramBOffset + 256),
            ramALastWrite: this.ramA.lastWriteAddr,
            ramALastRead: this.ramA.lastReadAddr,
            ramBLastWrite: this.ramB.lastWriteAddr,
            ramBLastRead: this.ramB.lastReadAddr,
        };
    }
}
