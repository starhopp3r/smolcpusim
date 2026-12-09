/**
 * Comprehensive Node.js ESM test suite for:
 *  1. web/smolcpu_asm.js  (assembler, disassembler, presets)
 *  2. web/qspi_pmod.js    (W25Q128 Flash, 2x APS6404L PSRAM, QSPI Pmod bus)
 *  3. Real transistor-level WASM simulation of gallery/tt_um_starhopp3r_smolcpu.oas
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
    WORD_CAPACITY,
    AssemblyError,
    assemble,
    disassembleWord,
    PRESET_PROGRAMS,
} from '../web/smolcpu_asm.js';

import {
    QSPI_PINS,
    W25Q128Flash,
    APS6404LPsram,
    QspiPmod,
} from '../web/qspi_pmod.js';

import {
    WASI,
    File,
    PreopenDirectory,
    Fd,
    ConsoleStdout,
} from '../vendor/browser_wasi_shim.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;

async function test(name, fn) {
    try {
        await fn();
        passed++;
        console.log(`  PASS  ${name}`);
    } catch (err) {
        failed++;
        console.error(`  FAIL  ${name}`);
        console.error(`        ${err.stack || err.message}`);
    }
}

function hexBytes(hexStr) {
    const clean = hexStr.replace(/\s+/g, '');
    const out = new Uint8Array(clean.length / 2);
    for (let i = 0; i < out.length; i++) {
        out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
}

// ============================================================================
// 1. ASSEMBLER & DISASSEMBLER TESTS
// ============================================================================

console.log('\n=== 1. smolcpu Assembler & Disassembler ===');

await test('Spec examples match golden bytes', () => {
    const r1 = assemble('LDI R1,0x2A\nOUT R1\nHLT\n');
    assert.deepEqual(r1.bytes, hexBytes('11 2A 63 10 64 00'));
    assert.deepEqual(Array.from(r1.words), [0x112A, 0x6310, 0x6400]);
    assert.equal(r1.lines.length, 3);
    assert.equal(r1.lines[0].hex, '112A');

    const r2 = assemble('JMP 0x123');
    assert.deepEqual(r2.bytes, hexBytes('81 23'));
});

await test('All 23 canonical encodings match smolcpu/tools/test_assemble.py', () => {
    const vectors = [
        ['ADD R2,R3', '00 23'], ['SUB R1,R2', '01 12'],
        ['AND R3,R0', '02 30'], ['OR R0,R2', '03 02'],
        ['XOR R2,R1', '04 21'], ['MOV R3,R2', '05 32'],
        ['CMP R0,R3', '06 03'], ['SHR R3', '07 30'],
        ['LDI R2,0', '12 00'], ['ADDI R3,255', '23 FF'],
        ['CMPI R1,0x80', '31 80'],
        ['LD R3,[0xFF]', '43 FF'], ['ST R2,[0]', '52 00'],
        ['LD R2,[R2]', '60 22'], ['ST R1,[R3]', '61 13'],
        ['IN R2', '62 20'], ['OUT R3', '63 30'], ['HLT', '64 00'],
        ['JMP 0', '80 00'], ['JZ 0xFFF', '9F FF'],
        ['JNZ 0x234', 'A2 34'], ['JC 0x345', 'B3 45'],
        ['JNC 0x456', 'C4 56'],
    ];

    for (const [source, expectedHex] of vectors) {
        const res = assemble(source);
        assert.deepEqual(res.bytes, hexBytes(expectedHex), `Encoding mismatch for: ${source}`);
    }
});

await test('Forward and backward labels resolve to word addresses', () => {
    const source = `
        ; Comments and labels consume no words.
    start:
        jmp done
        ldi r0, 42
    loop: jnz loop
    done: jmp start ; backward
    `;
    const res = assemble(source);
    assert.deepEqual(res.bytes, hexBytes('80 03 10 2A A0 02 80 00'));
    assert.deepEqual(res.labels, { start: 0, loop: 2, done: 3 });
    assert.deepEqual(res.lines[0].labelsHere, ['start']);
    assert.deepEqual(res.lines[2].labelsHere, ['loop']);
    assert.deepEqual(res.lines[3].labelsHere, ['done']);
});

await test('Labels are case-sensitive while mnemonics and registers are case-insensitive', () => {
    const res = assemble('Loop:\n  ldi r1, 0x05\nloop:\n  jmp Loop\n  jnz loop\n');
    assert.deepEqual(res.labels, { Loop: 0, loop: 1 });
    assert.deepEqual(res.bytes, hexBytes('11 05 80 00 A0 01'));
});

await test('All invalid source error cases report line number and reason', () => {
    const cases = [
        ['LDI R4,0', /invalid register/],
        ['LDI R0,256', /immediate out of range/],
        ['JMP missing', /unknown label/],
        ['JMP 0x1000', /word target out of range/],
        ['LD R0,[256]', /data address out of range/],
        ['ST R0,[R4]', /invalid register/],
        ['LDI R0,-1', /invalid immediate/],
        ['ADD R0 R1', /expects 2 operands/],
        ['HLT R0', /expects 0 operand/],
        ['NOP', /unknown instruction/],
        ['LD R0,2', /in brackets/],
        ['again: again: HLT', /duplicate label/],
        ['4bad: HLT', /invalid label/],
    ];

    for (const [badLine, reasonRe] of cases) {
        let threw = false;
        try {
            assemble('; blank first line\n' + badLine);
        } catch (err) {
            threw = true;
            assert.ok(err instanceof AssemblyError, `Expected AssemblyError for ${badLine}`);
            assert.equal(err.line, 2, `Expected line=2 for ${badLine}`);
            assert.match(err.message, /^line 2: /, `Missing line prefix for ${badLine}: ${err.message}`);
            assert.match(err.message, reasonRe, `Unexpected error message for ${badLine}: ${err.message}`);
        }
        assert.ok(threw, `Expected error for: ${badLine}`);
    }
});

await test('Image capacity limit (4096 words) and last-word label', () => {
    assert.equal(WORD_CAPACITY, 0x1000);
    const source = 'JMP last\n' + 'HLT\n'.repeat(4094) + 'last: HLT\n';
    const res = assemble(source);
    assert.equal(res.words.length, 4096);
    assert.equal(res.words[0], 0x8FFF);
    assert.equal(res.words[4095], 0x6400);
    assert.equal(res.bytes.length, 8192);

    assert.throws(
        () => assemble(source + 'HLT\n'),
        err => err instanceof AssemblyError && /^line 4097: .*4096 words/.test(err.message) && err.line === 4097
    );
    assert.throws(
        () => assemble(source + 'past_end:\n'),
        err => err instanceof AssemblyError && /^line 4097: .*label.*out of range/.test(err.message) && err.line === 4097
    );
});

await test('disassembleWord covers all instructions, label lookup, and invalid opcodes', () => {
    assert.equal(disassembleWord(0x0023), 'ADD R2, R3');
    assert.equal(disassembleWord(0x0112), 'SUB R1, R2');
    assert.equal(disassembleWord(0x0230), 'AND R3, R0');
    assert.equal(disassembleWord(0x0302), 'OR R0, R2');
    assert.equal(disassembleWord(0x0421), 'XOR R2, R1');
    assert.equal(disassembleWord(0x0532), 'MOV R3, R2');
    assert.equal(disassembleWord(0x0603), 'CMP R0, R3');
    assert.equal(disassembleWord(0x0730), 'SHR R3');
    assert.equal(disassembleWord(0x1196), 'LDI R1, 0x96');
    assert.equal(disassembleWord(0x23FF), 'ADDI R3, 0xFF');
    assert.equal(disassembleWord(0x3180), 'CMPI R1, 0x80');
    assert.equal(disassembleWord(0x43FF), 'LD R3, [0xFF]');
    assert.equal(disassembleWord(0x51E1), 'ST R1, [0xE1]');
    assert.equal(disassembleWord(0x6032), 'LD R3, [R2]');
    assert.equal(disassembleWord(0x6113), 'ST R1, [R3]');
    assert.equal(disassembleWord(0x6220), 'IN R2');
    assert.equal(disassembleWord(0x6330), 'OUT R3');
    assert.equal(disassembleWord(0x6400), 'HLT');
    assert.equal(disassembleWord(0x8123), 'JMP 0x123');
    assert.equal(disassembleWord(0x8001, { 1: 'show' }), 'JMP show');
    assert.equal(disassembleWord(0x9005, new Map([[5, ['done']]])), 'JZ done');
    assert.equal(disassembleWord(0xA234), 'JNZ 0x234');
    assert.equal(disassembleWord(0xB345), 'JC 0x345');
    assert.equal(disassembleWord(0xC456), 'JNC 0x456');
    assert.equal(disassembleWord(0xFFFF), 'INVALID (0xFFFF)');
    assert.equal(disassembleWord(0x7000), 'INVALID (0x7000)');
    assert.equal(disassembleWord(0x6500), 'INVALID (0x6500)');
});

await test('All 6 PRESET_PROGRAMS assemble cleanly', () => {
    const ids = PRESET_PROGRAMS.map(p => p.id);
    assert.deepEqual(ids, [
        'counter_fast',
        'fibonacci',
        'ram_round_trip',
        'switch_echo',
        'ram_sequence',
        'counter_original',
    ]);
    for (const preset of PRESET_PROGRAMS) {
        const res = assemble(preset.code);
        assert.ok(res.words.length > 0, `Preset ${preset.id} produced 0 words`);
    }
});

// ============================================================================
// 2. QSPI PMOD PROTOCOL TESTS (W25Q128 + 2x APS6404L)
// ============================================================================

console.log('\n=== 2. QSPI Pmod Protocol Tests ===');

/** Helper SPI/QSPI Mode-0 bus master driver for protocol tests. */
class TestSpiMaster {
    constructor(qspi) {
        this.qspi = qspi;
        this.cycle = 0;
        this.csMaskAll = QSPI_PINS.FLASH_CS_N | QSPI_PINS.RAM_A_CS_N | QSPI_PINS.RAM_B_CS_N; // 0xC1
        this.uioOut = this.csMaskAll | QSPI_PINS.SD2 | QSPI_PINS.SD3; // idle 0xF1
        this.uioOe = 0xFB; // CS0, MOSI, SCK, SD2, SD3, CS1, CS2 outputs; MISO input
        this.lastIn = 0;
        this._step();
    }

    _step() {
        this.cycle++;
        const res = this.qspi.observe(this.uioOut, this.uioOe, this.cycle);
        this.lastIn = res.uioIn;
        return res;
    }

    select(csPin) {
        this.uioOut = (this.csMaskAll & ~csPin) | QSPI_PINS.SD2 | QSPI_PINS.SD3;
        this.uioOe = this.csMaskAll | QSPI_PINS.SCK | QSPI_PINS.SD0_MOSI | QSPI_PINS.SD2 | QSPI_PINS.SD3;
        this._step();
    }

    deselect() {
        this.uioOut = this.csMaskAll | QSPI_PINS.SD2 | QSPI_PINS.SD3;
        this.uioOe = 0xFB;
        return this._step();
    }

    _packQuad(nib) {
        return ((nib & 1) ? QSPI_PINS.SD0_MOSI : 0) |
               ((nib & 2) ? QSPI_PINS.SD1_MISO : 0) |
               ((nib & 4) ? QSPI_PINS.SD2      : 0) |
               ((nib & 8) ? QSPI_PINS.SD3      : 0);
    }

    _unpackQuad(v) {
        return (((v >> 1) & 1) << 0) |
               (((v >> 2) & 1) << 1) |
               (((v >> 4) & 1) << 2) |
               (((v >> 5) & 1) << 3);
    }

    _unpackDual(v) {
        return (((v >> 1) & 1) << 0) |
               (((v >> 2) & 1) << 1);
    }

    transferByte1(txByte) {
        // 1-bit MOSI out, 1-bit MISO in
        const csBits = this.uioOut & this.csMaskAll;
        this.uioOe = this.csMaskAll | QSPI_PINS.SCK | QSPI_PINS.SD0_MOSI | QSPI_PINS.SD2 | QSPI_PINS.SD3;
        let rx = 0;
        for (let bit = 7; bit >= 0; bit--) {
            const mosi = (txByte >> bit) & 1;
            // Drive MOSI while SCK=0 (already 0 from previous fall)
            this.uioOut = csBits | QSPI_PINS.SD2 | QSPI_PINS.SD3 | (mosi ? QSPI_PINS.SD0_MOSI : 0);
            this._step();
            // Sample MISO on rising edge (present from previous falling edge!)
            const misoBeforeRise = (this.lastIn & QSPI_PINS.SD1_MISO) ? 1 : 0;
            // SCK rising edge
            this.uioOut |= QSPI_PINS.SCK;
            this._step();
            rx = (rx << 1) | misoBeforeRise;
            // SCK falling edge (slave shifts out next bit)
            this.uioOut &= ~QSPI_PINS.SCK;
            this._step();
        }
        return rx;
    }

    dummyClocks(count) {
        const csBits = this.uioOut & this.csMaskAll;
        // Release data pins (Hi-Z from master)
        this.uioOe = this.csMaskAll | QSPI_PINS.SCK;
        for (let i = 0; i < count; i++) {
            this.uioOut = csBits | QSPI_PINS.SCK;
            this._step();
            this.uioOut = csBits;
            this._step();
        }
    }

    sendQuadByte(txByte) {
        const csBits = this.uioOut & this.csMaskAll;
        this.uioOe = this.csMaskAll | QSPI_PINS.SCK | QSPI_PINS.SD0_MOSI | QSPI_PINS.SD1_MISO | QSPI_PINS.SD2 | QSPI_PINS.SD3;
        for (const nib of [(txByte >> 4) & 0xF, txByte & 0xF]) {
            this.uioOut = csBits | this._packQuad(nib);
            this._step();
            this.uioOut |= QSPI_PINS.SCK;
            this._step();
            this.uioOut &= ~QSPI_PINS.SCK;
            this._step();
        }
    }

    readDualByte() {
        const csBits = this.uioOut & this.csMaskAll;
        this.uioOe = this.csMaskAll | QSPI_PINS.SCK | QSPI_PINS.SD2 | QSPI_PINS.SD3;
        let rx = 0;
        for (let i = 0; i < 4; i++) {
            const pair = this._unpackDual(this.lastIn);
            this.uioOut = csBits | QSPI_PINS.SD2 | QSPI_PINS.SD3 | QSPI_PINS.SCK;
            this._step();
            rx = (rx << 2) | pair;
            this.uioOut = csBits | QSPI_PINS.SD2 | QSPI_PINS.SD3;
            this._step();
        }
        return rx;
    }

    readQuadByte() {
        const csBits = this.uioOut & this.csMaskAll;
        this.uioOe = this.csMaskAll | QSPI_PINS.SCK;
        let rx = 0;
        for (let i = 0; i < 2; i++) {
            const nib = this._unpackQuad(this.lastIn);
            this.uioOut = csBits | QSPI_PINS.SCK;
            this._step();
            rx = (rx << 4) | nib;
            this.uioOut = csBits;
            this._step();
        }
        return rx;
    }

    sendAddr24_1(addr) {
        this.transferByte1((addr >> 16) & 0xFF);
        this.transferByte1((addr >> 8) & 0xFF);
        this.transferByte1(addr & 0xFF);
    }

    sendAddr24_4(addr) {
        this.sendQuadByte((addr >> 16) & 0xFF);
        this.sendQuadByte((addr >> 8) & 0xFF);
        this.sendQuadByte(addr & 0xFF);
    }
}

await test('Flash 0x03 single read, 64-pulse paired read, 0x0B/0x3B/0x6B/0xEB quad reads', () => {
    const qspi = new QspiPmod();
    // Program: LDI R1, 0x96 (11 96); LDI R2, 0xE1 (12 E1); OUT R1 (63 10); HLT (64 00)
    const prog = assemble('LDI R1, 0x96\nLDI R2, 0xE1\nOUT R1\nHLT\n');
    qspi.loadFlash(prog.bytes);
    const m = new TestSpiMaster(qspi);

    // 0x03 single 48-pulse fetch of word 0
    m.select(QSPI_PINS.FLASH_CS_N);
    m.transferByte1(0x03);
    m.sendAddr24_1(0x000000);
    const b0 = m.transferByte1(0);
    const b1 = m.transferByte1(0);
    m.deselect();
    assert.deepEqual([b0, b1], [0x11, 0x96]);
    assert.equal(qspi.lastFetchedPc, 0);
    assert.equal(qspi.lastFetchedWord, 0x1196);
    assert.equal(qspi.lastFetchedAsm, 'LDI R1, 0x96');
    assert.equal(qspi.stats.flashReads, 1);
    assert.equal(qspi.stats.flashPairedReads, 0);

    // 0x03 paired 64-pulse fetch of word 0 + word 1
    m.select(QSPI_PINS.FLASH_CS_N);
    m.transferByte1(0x03);
    m.sendAddr24_1(0x000000);
    const p0 = m.transferByte1(0);
    const p1 = m.transferByte1(0);
    assert.equal(qspi.lastFetchedPc, 0);
    const p2 = m.transferByte1(0);
    const p3 = m.transferByte1(0);
    assert.equal(qspi.lastFetchedPc, 1);
    assert.equal(qspi.lastFetchedWord, 0x12E1);
    m.deselect();
    assert.deepEqual([p0, p1, p2, p3], [0x11, 0x96, 0x12, 0xE1]);
    assert.equal(qspi.stats.flashReads, 3);
    assert.equal(qspi.stats.flashPairedReads, 1);
    assert.equal(qspi.txLog[qspi.txLog.length - 1].isContinuation, true);
    assert.equal(qspi.txLog[qspi.txLog.length - 1].decoded, 'LDI R2, 0xE1');

    // 0x0B Fast Read (1-1-1 + 8 dummy)
    m.select(QSPI_PINS.FLASH_CS_N);
    m.transferByte1(0x0B);
    m.sendAddr24_1(0x000002);
    m.dummyClocks(8);
    assert.equal(m.transferByte1(0), 0x12);
    assert.equal(m.transferByte1(0), 0xE1);
    m.deselect();

    // 0x3B Dual Output Fast Read (1-1-2 + 8 dummy)
    m.select(QSPI_PINS.FLASH_CS_N);
    m.transferByte1(0x3B);
    m.sendAddr24_1(0x000000);
    m.dummyClocks(8);
    assert.equal(m.readDualByte(), 0x11);
    assert.equal(m.readDualByte(), 0x96);
    assert.equal(m.readDualByte(), 0x12);
    m.deselect();

    // 0x6B Quad Output Fast Read (1-1-4 + 8 dummy)
    m.select(QSPI_PINS.FLASH_CS_N);
    m.transferByte1(0x6B);
    m.sendAddr24_1(0x000004);
    m.dummyClocks(8);
    assert.equal(m.readQuadByte(), 0x63);
    assert.equal(m.readQuadByte(), 0x10);
    m.deselect();

    // 0xEB Quad I/O Fast Read (1-4-4: 6 addr nibbles + 2 mode nibbles + 4 dummy + quad data)
    m.select(QSPI_PINS.FLASH_CS_N);
    m.transferByte1(0xEB);
    m.sendAddr24_4(0x000000);
    m.sendQuadByte(0x00); // 2 mode nibbles
    m.dummyClocks(4);
    assert.equal(m.readQuadByte(), 0x11);
    assert.equal(m.readQuadByte(), 0x96);
    assert.equal(m.readQuadByte(), 0x12);
    assert.equal(m.readQuadByte(), 0xE1);
    m.deselect();
});

await test('Flash 0x9F JEDEC ID, SR1/SR2, WREN/WRDI, Page Program, Sector Erase, 0xAB', () => {
    const qspi = new QspiPmod();
    const m = new TestSpiMaster(qspi);

    // 0x9F JEDEC ID -> EF 40 18
    m.select(QSPI_PINS.FLASH_CS_N);
    m.transferByte1(0x9F);
    const id = [m.transferByte1(0), m.transferByte1(0), m.transferByte1(0)];
    m.deselect();
    assert.deepEqual(id, [0xEF, 0x40, 0x18]);

    // 0x35 SR2 -> 0x02 (QE bit set)
    m.select(QSPI_PINS.FLASH_CS_N);
    m.transferByte1(0x35);
    assert.equal(m.transferByte1(0), 0x02);
    m.deselect();

    // 0x05 SR1 -> 0x00 before WREN
    m.select(QSPI_PINS.FLASH_CS_N);
    m.transferByte1(0x05);
    assert.equal(m.transferByte1(0), 0x00);
    m.deselect();

    // 0x06 WREN -> SR1 = 0x02
    m.select(QSPI_PINS.FLASH_CS_N);
    m.transferByte1(0x06);
    m.deselect();
    m.select(QSPI_PINS.FLASH_CS_N);
    m.transferByte1(0x05);
    assert.equal(m.transferByte1(0), 0x02);
    m.deselect();

    // 0x02 Page Program at 0x001000
    m.select(QSPI_PINS.FLASH_CS_N);
    m.transferByte1(0x02);
    m.sendAddr24_1(0x001000);
    m.transferByte1(0xDE);
    m.transferByte1(0xAD);
    m.deselect();
    assert.equal(qspi.flash.mem[0x1000], 0xDE);
    assert.equal(qspi.flash.mem[0x1001], 0xAD);
    // WEL auto-cleared after PP
    assert.equal(qspi.flash.wel, false);

    // 0x06 WREN then 0x04 WRDI -> WEL false, PP ignored
    m.select(QSPI_PINS.FLASH_CS_N); m.transferByte1(0x06); m.deselect();
    m.select(QSPI_PINS.FLASH_CS_N); m.transferByte1(0x04); m.deselect();
    assert.equal(qspi.flash.wel, false);
    m.select(QSPI_PINS.FLASH_CS_N);
    m.transferByte1(0x02);
    m.sendAddr24_1(0x001002);
    m.transferByte1(0x55);
    m.deselect();
    assert.equal(qspi.flash.mem[0x1002], 0xFF);

    // 0x06 WREN + 0x20 Sector Erase at 0x001000 -> back to 0xFF
    m.select(QSPI_PINS.FLASH_CS_N); m.transferByte1(0x06); m.deselect();
    m.select(QSPI_PINS.FLASH_CS_N);
    m.transferByte1(0x20);
    m.sendAddr24_1(0x001000);
    m.deselect();
    assert.equal(qspi.flash.mem[0x1000], 0xFF);
    assert.equal(qspi.flash.mem[0x1001], 0xFF);

    // 0xAB Release Power-Down / Device ID -> 0x17
    m.select(QSPI_PINS.FLASH_CS_N);
    m.transferByte1(0xAB);
    m.dummyClocks(24);
    assert.equal(m.transferByte1(0), 0x17);
    m.deselect();
});

await test('PSRAM 0x02/0x03/0x0B/0x38/0xEB, QPI 0x35/0xF5, Reset 0x66/0x99, Read ID 0x9F, aborted write', () => {
    const qspi = new QspiPmod();
    const m = new TestSpiMaster(qspi);

    // 0x9F Read ID -> 0D 5D 50 00 00 00 00 00
    m.select(QSPI_PINS.RAM_A_CS_N);
    m.transferByte1(0x9F);
    m.sendAddr24_1(0x000000);
    const id = Array.from({ length: 8 }, () => m.transferByte1(0));
    m.deselect();
    assert.deepEqual(id, [0x0D, 0x5D, 0x50, 0x00, 0x00, 0x00, 0x00, 0x00]);

    // 0x02 Write + 0x03 Read
    m.select(QSPI_PINS.RAM_A_CS_N);
    m.transferByte1(0x02);
    m.sendAddr24_1(0x0000E1);
    m.transferByte1(0x96);
    m.transferByte1(0xA5);
    m.deselect();
    assert.equal(qspi.ramA.mem[0xE1], 0x96);
    assert.equal(qspi.ramA.mem[0xE2], 0xA5);

    // Aborted short write frame (< 40 clocks) must NOT modify RAM
    m.select(QSPI_PINS.RAM_A_CS_N);
    m.transferByte1(0x02);
    m.sendAddr24_1(0x0000E1);
    m.dummyClocks(4); // only 36 clocks total, not 40
    m.deselect();
    assert.equal(qspi.ramA.mem[0xE1], 0x96);

    // 0x03 Read back
    m.select(QSPI_PINS.RAM_A_CS_N);
    m.transferByte1(0x03);
    m.sendAddr24_1(0x0000E1);
    assert.equal(m.transferByte1(0), 0x96);
    assert.equal(m.transferByte1(0), 0xA5);
    m.deselect();

    // 0x0B Fast Read (1-1-1 + 8 dummy)
    m.select(QSPI_PINS.RAM_A_CS_N);
    m.transferByte1(0x0B);
    m.sendAddr24_1(0x0000E1);
    m.dummyClocks(8);
    assert.equal(m.transferByte1(0), 0x96);
    m.deselect();

    // 0x38 Quad Write (1-4-4) & 0xEB Fast Read Quad (1-4-4 + 6 wait)
    m.select(QSPI_PINS.RAM_A_CS_N);
    m.transferByte1(0x38);
    m.sendAddr24_4(0x000200);
    m.sendQuadByte(0xCA);
    m.sendQuadByte(0xFE);
    m.deselect();
    assert.equal(qspi.ramA.mem[0x200], 0xCA);
    assert.equal(qspi.ramA.mem[0x201], 0xFE);

    m.select(QSPI_PINS.RAM_A_CS_N);
    m.transferByte1(0xEB);
    m.sendAddr24_4(0x000200);
    m.dummyClocks(6);
    assert.equal(m.readQuadByte(), 0xCA);
    assert.equal(m.readQuadByte(), 0xFE);
    m.deselect();

    // 0x35 Enter QPI -> QPI 0x38 write + QPI 0xEB read -> 0xF5 Exit QPI
    m.select(QSPI_PINS.RAM_A_CS_N);
    m.transferByte1(0x35);
    m.deselect();
    assert.equal(qspi.ramA.qpiMode, true);

    m.select(QSPI_PINS.RAM_A_CS_N);
    m.sendQuadByte(0x38);
    m.sendAddr24_4(0x000300);
    m.sendQuadByte(0x42);
    m.sendQuadByte(0x99);
    m.deselect();

    m.select(QSPI_PINS.RAM_A_CS_N);
    m.sendQuadByte(0xEB);
    m.sendAddr24_4(0x000300);
    m.dummyClocks(6);
    assert.equal(m.readQuadByte(), 0x42);
    assert.equal(m.readQuadByte(), 0x99);
    m.deselect();

    // 0x99 without 0x66 must be ignored (stays in QPI mode)
    m.select(QSPI_PINS.RAM_A_CS_N);
    m.sendQuadByte(0x99);
    m.deselect();
    assert.equal(qspi.ramA.qpiMode, true);

    // 0x66 then 0x99 resets and exits QPI mode
    m.select(QSPI_PINS.RAM_A_CS_N);
    m.sendQuadByte(0x66);
    m.deselect();
    m.select(QSPI_PINS.RAM_A_CS_N);
    m.sendQuadByte(0x99);
    m.deselect();
    assert.equal(qspi.ramA.qpiMode, false);

    // Re-enter QPI and exit with 0xF5
    m.select(QSPI_PINS.RAM_A_CS_N); m.transferByte1(0x35); m.deselect();
    assert.equal(qspi.ramA.qpiMode, true);
    m.select(QSPI_PINS.RAM_A_CS_N); m.sendQuadByte(0xF5); m.deselect();
    assert.equal(qspi.ramA.qpiMode, false);

    // Verify RAM still readable in standard SPI
    m.select(QSPI_PINS.RAM_A_CS_N);
    m.transferByte1(0x03);
    m.sendAddr24_1(0x000300);
    assert.equal(m.transferByte1(0), 0x42);
    m.deselect();
});

await test('RAM A / RAM B isolation, csCut jumpers, simultaneous CS violation, and snapshot', () => {
    const qspi = new QspiPmod();
    const m = new TestSpiMaster(qspi);

    // Write 0x11 to RAM A [0x10] and 0x22 to RAM B [0x10]
    m.select(QSPI_PINS.RAM_A_CS_N);
    m.transferByte1(0x02); m.sendAddr24_1(0x000010); m.transferByte1(0x11);
    m.deselect();

    m.select(QSPI_PINS.RAM_B_CS_N);
    m.transferByte1(0x02); m.sendAddr24_1(0x000010); m.transferByte1(0x22);
    m.deselect();

    assert.equal(qspi.ramA.mem[0x10], 0x11);
    assert.equal(qspi.ramB.mem[0x10], 0x22);
    assert.equal(qspi.stats.ramAWrites, 1);
    assert.equal(qspi.stats.ramBWrites, 1);

    // Cut RAM B CS trace: writes to RAM B must be ignored
    qspi.setCsCut({ ramB: true });
    m.select(QSPI_PINS.RAM_B_CS_N);
    m.transferByte1(0x02); m.sendAddr24_1(0x000010); m.transferByte1(0xFF);
    m.deselect();
    assert.equal(qspi.ramB.mem[0x10], 0x22);
    qspi.setCsCut({ ramB: false });

    // Simultaneous CS violation (Flash + RAM A low at once)
    const conflictOut = (0xF1 & ~QSPI_PINS.FLASH_CS_N & ~QSPI_PINS.RAM_A_CS_N);
    const conflictRes = qspi.observe(conflictOut, 0xFB, 999);
    assert.equal(conflictRes.activeDevice, 'conflict');
    assert.equal(qspi.stats.violations, 1);
    assert.match(qspi.lastViolation, /Simultaneous chip select/);
    m.deselect();

    // Snapshot shape and page previews
    qspi.writeRam('ramA', 0x0105, 0x77);
    const snap = qspi.getSnapshot({ ramAPage: 0x0100, ramBPage: 0 });
    assert.equal(snap.enabled, true);
    assert.equal(snap.ramAPreview.length, 256);
    assert.equal(snap.ramAPreview[0x05], 0x77);
    assert.equal(snap.ramBPreview[0x10], 0x22);
    assert.equal(snap.flashPreview.length, 512);
    assert.equal(snap.ramALastWrite, 0x0105);
});

// ============================================================================
// 3. REAL TRANSISTOR-LEVEL WASM SILICON SIMULATION OF smolcpu.oas
// ============================================================================

console.log('\n=== 3. Real Transistor-Level WASM Silicon Tests (tt_um_starhopp3r_smolcpu.oas) ===');

async function createSmolCpuWasmHarness() {
    const wasmBytes = await fs.readFile(path.join(ROOT, 'web/explorer.wasm'));
    const oasBytes = await fs.readFile(path.join(ROOT, 'gallery/tt_um_starhopp3r_smolcpu.oas'));
    const virtPath = 'tt_um_starhopp3r_smolcpu.oas';

    const fds = [
        new Fd(),
        new ConsoleStdout(() => {}),
        new ConsoleStdout(() => {}),
        new PreopenDirectory('.', new Map([[virtPath, new File(oasBytes)]])),
    ];
    const wasi = new WASI(['explorer'], [], fds);
    const { instance } = await WebAssembly.instantiate(wasmBytes, {
        wasi_snapshot_preview1: wasi.wasiImport,
    });
    wasi.initialize(instance);
    if (instance.exports.wasm_arena_init) instance.exports.wasm_arena_init(1);

    const allocString = (str) => {
        const bytes = new TextEncoder().encode(str);
        const ptr = instance.exports.wasm_malloc(bytes.length + 1);
        const buf = new Uint8Array(instance.exports.memory.buffer, ptr, bytes.length + 1);
        buf.set(bytes);
        buf[bytes.length] = 0;
        return ptr;
    };

    const getString = (ptr) => {
        if (!ptr) return null;
        const buf = new Uint8Array(instance.exports.memory.buffer);
        let end = ptr;
        while (buf[end]) end++;
        return new TextDecoder().decode(buf.slice(ptr, end));
    };

    const pathPtr = allocString(virtPath);
    const pdkPtr = allocString('gf180mcuD');
    instance.exports.wasm_load_file(pathPtr, pdkPtr);
    instance.exports.wasm_free(pathPtr);
    instance.exports.wasm_free(pdkPtr);
    instance.exports.wasm_process();

    const labeledCount = instance.exports.wasm_labeledCount();
    const nameToId = new Map();
    for (let i = 0; i < labeledCount; i++) {
        const id = instance.exports.wasm_circuit_get_labeled_id(i);
        const name = getString(instance.exports.wasm_circuit_get_labeled_name(i));
        nameToId.set(name, id);
    }

    const findPin = (name) => {
        const id = nameToId.get(name);
        assert.notEqual(id, undefined, `Missing pin in OAS netlist: ${name}`);
        return id;
    };

    const pins = {
        clk: findPin('clk'),
        rst_n: findPin('rst_n'),
        ena: findPin('ena'),
        ui_in: Array.from({ length: 8 }, (_, i) => findPin(`ui_in[${i}]`)),
        uo_out: Array.from({ length: 8 }, (_, i) => findPin(`uo_out[${i}]`)),
        uio_in: Array.from({ length: 8 }, (_, i) => findPin(`uio_in[${i}]`)),
        uio_out: Array.from({ length: 8 }, (_, i) => findPin(`uio_out[${i}]`)),
        uio_oe: Array.from({ length: 8 }, (_, i) => findPin(`uio_oe[${i}]`)),
    };

    const qspi = new QspiPmod();
    let cycle = 0;

    const getWireData = () => new Uint8Array(
        instance.exports.memory.buffer,
        instance.exports.wasm_wireData_ptr(),
        instance.exports.wasm_wireData_size()
    );

    const readBus = (ids) => {
        const wd = getWireData();
        let val = 0;
        for (let i = 0; i < 8; i++) {
            if (wd[ids[i]] & 1) val |= (1 << i);
        }
        return val;
    };

    const setPin = (id, val) => {
        instance.exports.wasm_circuit_set_input(id, val ? 1 : 0);
    };

    const setBus = (ids, val) => {
        for (let i = 0; i < 8; i++) {
            setPin(ids[i], (val >> i) & 1);
        }
    };

    const settle = (maxWaves = 250) => {
        let w = 0;
        while (!instance.exports.wasm_circuit_is_settled() && w < maxWaves) {
            instance.exports.wasm_circuit_run_wave();
            w++;
        }
    };

    const syncQspi = () => {
        const uioOut = readBus(pins.uio_out);
        const uioOe = readBus(pins.uio_oe);
        const res = qspi.observe(uioOut, uioOe, cycle);
        const wd = getWireData();
        let anyChanged = false;
        for (let i = 0; i < 8; i++) {
            // Drive chip inputs (where uio_oe bit is 0)
            if (((uioOe >> i) & 1) === 0) {
                const desired = (res.uioIn >> i) & 1;
                if ((wd[pins.uio_in[i]] & 1) !== desired) {
                    setPin(pins.uio_in[i], desired);
                    anyChanged = true;
                }
            }
        }
        if (anyChanged) settle();
        return res;
    };

    const loadAndReset = (asmSource, { clearRam = true, uiIn = 0 } = {}) => {
        const assembled = assemble(asmSource);
        qspi.loadFlash(assembled.bytes);
        if (clearRam) qspi.clearRam('both');

        setPin(pins.ena, 1);
        setBus(pins.ui_in, uiIn);
        setBus(pins.uio_in, 0);
        setPin(pins.rst_n, 0);
        setPin(pins.clk, 0);
        settle();

        for (let i = 0; i < 4; i++) {
            setPin(pins.clk, 1);
            settle();
            setPin(pins.clk, 0);
            settle();
        }

        setPin(pins.rst_n, 1);
        settle();

        cycle = 0;
        qspi.resetBusState();
        syncQspi();
        return assembled;
    };

    const stepCycle = () => {
        // Rising edge of clk (sck falls -> QSPI shifts out next MISO bit)
        cycle++;
        setPin(pins.clk, 1);
        settle();
        syncQspi();

        // Falling edge of clk (sck rises -> CPU samples MISO, QSPI samples MOSI)
        setPin(pins.clk, 0);
        settle();
        syncQspi();
    };

    return {
        qspi,
        pins,
        loadAndReset,
        stepCycle,
        setUiIn: (val) => { setBus(pins.ui_in, val); settle(); },
        readUoOut: () => readBus(pins.uo_out),
        readUioOut: () => readBus(pins.uio_out),
        readUioOe: () => readBus(pins.uio_oe),
        getCycle: () => cycle,
    };
}

const sim = await createSmolCpuWasmHarness();

await test('WASM silicon: ram_round_trip -> uo_out === 0x96 and ramA[0xE1] === 0x96', () => {
    const preset = PRESET_PROGRAMS.find(p => p.id === 'ram_round_trip');
    sim.loadAndReset(preset.code);

    for (let i = 0; i < 600; i++) {
        sim.stepCycle();
    }

    assert.equal(sim.readUoOut(), 0x96, 'Expected uo_out to be 0x96');
    assert.equal(sim.qspi.ramA.mem[0xE1], 0x96, 'Expected PSRAM A[0xE1] to hold 0x96');
    assert.equal(sim.qspi.stats.ramAWrites, 1);
    assert.equal(sim.qspi.stats.ramAReads, 1);
    assert.equal(sim.qspi.stats.violations, 0);
    assert.equal(sim.readUioOe(), 0xFB);
    assert.equal(sim.qspi.lastFetchedAsm, 'HLT');
});

await test('WASM silicon: fibonacci -> uo_out sequence 00, 01, 01, 02, 03, 05, 08, 0D, 15, 22, 37', () => {
    const preset = PRESET_PROGRAMS.find(p => p.id === 'fibonacci');
    sim.loadAndReset(preset.code);

    // Collect OUT values by watching every OUT R0 retirement (or changes + initial 00, 01, 01).
    // Note: Fibonacci starts with OUT=0x00, then outputs 0x00 (same value), 0x01, 0x01 (same value),
    // 0x02, 0x03, 0x05, 0x08, 0x0D, 0x15, 0x22, 0x37.
    // Let's sample uo_out each time the CPU finishes executing the OUT R0 instruction at PC=1!
    const observed = [];
    let prevOutWordCount = 0;
    const target = [0x00, 0x01, 0x01, 0x02, 0x03, 0x05, 0x08, 0x0D, 0x15, 0x22, 0x37];

    for (let i = 0; i < 5000 && observed.length < target.length; i++) {
        sim.stepCycle();
        // Count how many times PC=1 (OUT R0) has been fetched & retired.
        // Because OUT R0 at PC=1 pairs with MOV R2, R0 at PC=2, right after OUT retires
        // (when lastFetchedPc advances from 1 to 2 or on next cycle), uo_out holds the new term!
        const outEntries = sim.qspi.txLog.filter(e => e.device === 'flash' && e.addr === 2 && e.decoded === 'OUT R0').length;
        if (outEntries > prevOutWordCount) {
            prevOutWordCount = outEntries;
            observed.push(sim.readUoOut());
        }
    }

    assert.deepEqual(observed, target, `Observed Fibonacci sequence: ${observed.map(x => x.toString(16))}`);
    assert.equal(sim.qspi.stats.violations, 0);
    assert.ok(sim.qspi.stats.flashPairedReads > 0, 'Expected paired Flash continuation fetches during Fibonacci');
});

await test('WASM silicon: switch_echo -> uo_out mirrors ui_in', () => {
    const preset = PRESET_PROGRAMS.find(p => p.id === 'switch_echo');
    sim.loadAndReset(preset.code);

    const patterns = [0x00, 0x2A, 0x15, 0x3F, 0x07]; // bits 6 & 7 = 0 (not HALT/DEBUG)
    for (const pat of patterns) {
        sim.setUiIn(pat);
        for (let i = 0; i < 220; i++) {
            sim.stepCycle();
        }
        assert.equal(sim.readUoOut(), pat, `Expected uo_out to echo 0x${pat.toString(16)}`);
    }
    assert.equal(sim.qspi.stats.violations, 0);
});

await test('WASM silicon: IN6_HALT boundary halt & IN7_DEBUG PC display', () => {
    const preset = PRESET_PROGRAMS.find(p => p.id === 'counter_fast');
    sim.loadAndReset(preset.code);

    // Run until counter has advanced > 2
    for (let i = 0; i < 600; i++) {
        sim.stepCycle();
    }
    const outBeforeHalt = sim.readUoOut();
    assert.ok(outBeforeHalt >= 2, `Expected counter >= 2, got ${outBeforeHalt}`);

    // Request boundary halt via IN6_HALT (bit 6 = 0x40)
    sim.setUiIn(0x40);
    for (let i = 0; i < 120; i++) {
        sim.stepCycle();
    }
    const readsAtHalt = sim.qspi.stats.flashReads;
    const outWhileHalted = sim.readUoOut();

    // Run 120 more cycles: CPU must remain halted with zero additional fetches
    for (let i = 0; i < 120; i++) {
        sim.stepCycle();
    }
    assert.equal(sim.qspi.stats.flashReads, readsAtHalt, 'CPU fetched while IN6_HALT was asserted');
    assert.equal(sim.readUoOut(), outWhileHalted, 'OUT changed while IN6_HALT was asserted');

    // Enable IN7_DEBUG (bit 7 | bit 6 = 0xC0): uo_out must display next word PC (0, 1, or 2)
    sim.setUiIn(0xC0);
    for (let i = 0; i < 5; i++) sim.stepCycle(); // 2-flop UI synchronizer
    const debugPc = sim.readUoOut();
    assert.ok(debugPc >= 0 && debugPc <= 2, `Expected debug PC in 0..2 for counter_fast, got ${debugPc}`);

    // Disable IN7_DEBUG (back to 0x40): uo_out must restore OUT register unchanged
    sim.setUiIn(0x40);
    for (let i = 0; i < 5; i++) sim.stepCycle();
    assert.equal(sim.readUoOut(), outWhileHalted, 'OUT register should be preserved across IN7_DEBUG toggle');

    // Release IN6_HALT (0x00): CPU must resume fetching and counting
    sim.setUiIn(0x00);
    for (let i = 0; i < 400; i++) {
        sim.stepCycle();
    }
    assert.ok(sim.qspi.stats.flashReads > readsAtHalt, 'CPU did not resume fetching after IN6_HALT released');
    assert.ok(sim.readUoOut() !== outWhileHalted, 'Counter did not resume advancing after IN6_HALT released');
    assert.equal(sim.qspi.stats.violations, 0);
});

await test('WASM silicon: paired 64-pulse Flash continuation fetch detection', () => {
    // LDI R0, 0x55 (word 0) + OUT R0 (word 1) is an eligible paired fetch (64 pulses)
    // followed by HLT (word 2) as a fresh 48-pulse fetch.
    sim.loadAndReset('LDI R0, 0x55\nOUT R0\nHLT\n');

    for (let i = 0; i < 200; i++) {
        sim.stepCycle();
    }

    assert.equal(sim.readUoOut(), 0x55);
    assert.equal(sim.qspi.stats.flashPairedReads, 1, 'Expected exactly 1 paired 64-pulse Flash fetch');
    assert.equal(sim.qspi.stats.flashReads, 3, 'Expected 3 total instruction words fetched');

    const log = sim.qspi.txLog;
    assert.equal(log.length, 3);
    assert.equal(log[0].pulses, 48);
    assert.equal(log[0].isContinuation, false);
    assert.equal(log[0].decoded, 'LDI R0, 0x55');
    assert.equal(log[1].pulses, 16);
    assert.equal(log[1].isContinuation, true);
    assert.equal(log[1].decoded, 'OUT R0');
    assert.equal(log[2].pulses, 48);
    assert.equal(log[2].isContinuation, false);
    assert.equal(log[2].decoded, 'HLT');
});

await test('WASM silicon: ram_sequence preset stores 1..8 into RAM A and replays to uo_out', () => {
    const preset = PRESET_PROGRAMS.find(p => p.id === 'ram_sequence');
    sim.loadAndReset(preset.code);

    const seen = [];
    let lastVal = 0;
    for (let i = 0; i < 6500 && seen.length < 8; i++) {
        sim.stepCycle();
        const v = sim.readUoOut();
        if (v !== 0 && v !== lastVal) {
            seen.push(v);
            lastVal = v;
        }
    }

    assert.deepEqual(Array.from(sim.qspi.ramA.mem.slice(0, 8)), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(seen, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(sim.qspi.stats.violations, 0);
});

// ============================================================================
// Summary
// ============================================================================

console.log(`\nResults: ${passed} passed, ${failed} failed.`);
if (failed > 0) {
    process.exit(1);
}
