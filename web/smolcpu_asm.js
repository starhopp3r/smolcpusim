/**
 * smolcpu Assembler, Disassembler, and Preset Programs
 * Faithful ES-module port of smolcpu/tools/assemble.py (for Browser & Node.js).
 */

export const WORD_CAPACITY = 0x1000;

export class AssemblyError extends Error {
    constructor(message, line = null) {
        super(message);
        this.name = 'AssemblyError';
        this.line = line;
    }
}

const REGISTER_OPS = Object.freeze({
    ADD: 0x0000,
    SUB: 0x0100,
    AND: 0x0200,
    OR:  0x0300,
    XOR: 0x0400,
    MOV: 0x0500,
    CMP: 0x0600,
});

const SINGLE_REGISTER_OPS = Object.freeze({
    SHR: 0x0700,
    IN:  0x6200,
    OUT: 0x6300,
});

const IMMEDIATE_OPS = Object.freeze({
    LDI:  0x1000,
    ADDI: 0x2000,
    CMPI: 0x3000,
});

const BRANCH_OPS = Object.freeze({
    JMP: 0x8000,
    JZ:  0x9000,
    JNZ: 0xA000,
    JC:  0xB000,
    JNC: 0xC000,
});

const LABEL_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const REG_RE = /^R[0-3]$/i;
const DEC_RE = /^[0-9]+$/;
const HEX_RE = /^0[xX][0-9a-fA-F]+$/;

function reprToken(token) {
    return `'${token}'`;
}

function parseRegister(token) {
    if (!REG_RE.test(token)) {
        throw new AssemblyError(`invalid register ${reprToken(token)}; expected R0–R3`);
    }
    return parseInt(token[1], 10);
}

function parseNumber(token, maximum, field) {
    let base;
    if (DEC_RE.test(token)) {
        base = 10;
    } else if (HEX_RE.test(token)) {
        base = 16;
    } else {
        throw new AssemblyError(`invalid ${field} ${reprToken(token)}; expected decimal or 0x hex`);
    }

    const value = Number.parseInt(token, base);
    if (!Number.isFinite(value) || value < 0 || value > maximum) {
        throw new AssemblyError(`${field} out of range (0–${maximum}): ${token}`);
    }
    return value;
}

function encodeInstruction(instruction, labels) {
    const match = instruction.match(/^(\S+)(?:\s+([\s\S]*))?$/);
    if (!match) {
        throw new AssemblyError(`unknown instruction ${reprToken(instruction)}`);
    }
    const mnemonic = match[1];
    const rest = match[2];
    const op = mnemonic.toUpperCase();
    const operands = rest !== undefined ? rest.split(',').map(part => part.trim()) : [];

    let count;
    if (op === 'HLT') {
        count = 0;
    } else if (Object.hasOwn(SINGLE_REGISTER_OPS, op) || Object.hasOwn(BRANCH_OPS, op)) {
        count = 1;
    } else if (Object.hasOwn(REGISTER_OPS, op) || Object.hasOwn(IMMEDIATE_OPS, op) || op === 'LD' || op === 'ST') {
        count = 2;
    } else {
        throw new AssemblyError(`unknown instruction ${reprToken(mnemonic)}`);
    }

    if (operands.length !== count || operands.some(o => o.length === 0)) {
        const noun = count === 1 ? 'operand' : 'operands';
        throw new AssemblyError(`${op} expects ${count} ${noun}`);
    }

    if (op === 'HLT') {
        return 0x6400;
    }

    if (Object.hasOwn(BRANCH_OPS, op)) {
        const target = operands[0];
        if (LABEL_RE.test(target)) {
            if (!Object.hasOwn(labels, target)) {
                throw new AssemblyError(`unknown label ${reprToken(target)}`);
            }
            return BRANCH_OPS[op] | labels[target];
        }
        return BRANCH_OPS[op] | parseNumber(target, WORD_CAPACITY - 1, 'word target');
    }

    const destination = parseRegister(operands[0]) << 4;
    if (Object.hasOwn(REGISTER_OPS, op)) {
        return REGISTER_OPS[op] | destination | parseRegister(operands[1]);
    }
    if (Object.hasOwn(SINGLE_REGISTER_OPS, op)) {
        return SINGLE_REGISTER_OPS[op] | destination;
    }
    if (Object.hasOwn(IMMEDIATE_OPS, op)) {
        return IMMEDIATE_OPS[op] | (destination << 4) | parseNumber(operands[1], 0xFF, 'immediate');
    }

    let address = operands[1];
    if (!(address.startsWith('[') && address.endsWith(']'))) {
        throw new AssemblyError(`${op} expects a data address in brackets`);
    }
    address = address.slice(1, -1).trim();
    if (address.toUpperCase().startsWith('R')) {
        const opcode = op === 'LD' ? 0x6000 : 0x6100;
        return opcode | destination | parseRegister(address);
    }
    const opcode = op === 'LD' ? 0x4000 : 0x5000;
    return opcode | (destination << 4) | parseNumber(address, 0xFF, 'data address');
}

/**
 * Assemble smolcpu assembly source into high-byte-first SPI flash bytes,
 * 16-bit instruction words, resolved labels, and source listing metadata.
 *
 * @param {string} source
 * @returns {{
 *   bytes: Uint8Array,
 *   words: Uint16Array,
 *   labels: Record<string, number>,
 *   lines: Array<{ pc: number, lineNumber: number, word: number, hex: string, source: string, labelsHere: string[] }>
 * }}
 */
export function assemble(source) {
    if (typeof source !== 'string') {
        throw new AssemblyError('source must be a string');
    }

    const rawLines = source.length === 0 ? [] : source.split(/\r\n|\r|\n/);
    // Match Python str.splitlines(): drop trailing empty element after final newline.
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '' && /(?:\r\n|\r|\n)$/.test(source)) {
        rawLines.pop();
    }

    // First pass: one word per instruction, zero words per label.
    const labels = Object.create(null);
    const labelsByPc = new Map();
    const instructions = [];

    for (let i = 0; i < rawLines.length; i++) {
        const lineNumber = i + 1;
        const raw = rawLines[i];
        const semiIdx = raw.indexOf(';');
        let instruction = (semiIdx >= 0 ? raw.slice(0, semiIdx) : raw).trim();
        const wordPc = instructions.length;

        while (instruction.includes(':')) {
            const colonIdx = instruction.indexOf(':');
            const label = instruction.slice(0, colonIdx).trim();
            instruction = instruction.slice(colonIdx + 1).trim();

            if (!LABEL_RE.test(label)) {
                throw new AssemblyError(`line ${lineNumber}: invalid label ${reprToken(label)}`, lineNumber);
            }
            if (Object.hasOwn(labels, label)) {
                throw new AssemblyError(`line ${lineNumber}: duplicate label ${reprToken(label)}`, lineNumber);
            }
            if (wordPc === WORD_CAPACITY) {
                throw new AssemblyError(`line ${lineNumber}: label ${reprToken(label)} out of range`, lineNumber);
            }
            labels[label] = wordPc;
            let list = labelsByPc.get(wordPc);
            if (!list) {
                list = [];
                labelsByPc.set(wordPc, list);
            }
            list.push(label);
        }

        if (instruction.length > 0) {
            if (wordPc === WORD_CAPACITY) {
                throw new AssemblyError(`line ${lineNumber}: image exceeds ${WORD_CAPACITY} words`, lineNumber);
            }
            instructions.push({ lineNumber, instruction });
        }
    }

    // Second pass: resolve all instructions and forward/backward branch labels.
    const words = new Uint16Array(instructions.length);
    const bytes = new Uint8Array(instructions.length * 2);
    const lines = new Array(instructions.length);

    for (let pc = 0; pc < instructions.length; pc++) {
        const { lineNumber, instruction } = instructions[pc];
        let word;
        try {
            word = encodeInstruction(instruction, labels);
        } catch (err) {
            if (err instanceof AssemblyError) {
                throw new AssemblyError(`line ${lineNumber}: ${err.message}`, lineNumber);
            }
            throw err;
        }
        words[pc] = word;
        bytes[pc * 2] = (word >> 8) & 0xFF;
        bytes[pc * 2 + 1] = word & 0xFF;
        lines[pc] = {
            pc,
            lineNumber,
            word,
            hex: word.toString(16).toUpperCase().padStart(4, '0'),
            source: instruction,
            labelsHere: labelsByPc.get(pc) ? labelsByPc.get(pc).slice() : [],
        };
    }

    return {
        bytes,
        words,
        labels: { ...labels },
        lines,
    };
}

function fmtHex2(val) {
    return '0x' + (val & 0xFF).toString(16).toUpperCase().padStart(2, '0');
}

function fmtHex3(val) {
    return '0x' + (val & 0xFFF).toString(16).toUpperCase().padStart(3, '0');
}

function resolveLabel(pc, labelsByPc) {
    if (!labelsByPc) return null;
    let entry;
    if (labelsByPc instanceof Map) {
        entry = labelsByPc.get(pc);
    } else if (typeof labelsByPc === 'object' && Object.hasOwn(labelsByPc, pc)) {
        entry = labelsByPc[pc];
    }
    if (Array.isArray(entry)) return entry.length > 0 ? entry[0] : null;
    if (typeof entry === 'string' && entry.length > 0) return entry;
    return null;
}

/**
 * Disassemble a single 16-bit smolcpu instruction word.
 *
 * @param {number} word
 * @param {Map<number, string|string[]> | Record<number, string|string[]> | null} [labelsByPc]
 * @returns {string}
 */
export function disassembleWord(word, labelsByPc = null) {
    const w = word & 0xFFFF;
    const hi4 = (w >> 12) & 0xF;
    const hi8 = (w >> 8) & 0xFF;
    const rdLow = (w >> 4) & 0x3;
    const rsLow = w & 0x3;
    const rdHi = (w >> 8) & 0x3;
    const imm8 = w & 0xFF;
    const addr12 = w & 0xFFF;

    switch (hi8) {
        case 0x00: return `ADD R${rdLow}, R${rsLow}`;
        case 0x01: return `SUB R${rdLow}, R${rsLow}`;
        case 0x02: return `AND R${rdLow}, R${rsLow}`;
        case 0x03: return `OR R${rdLow}, R${rsLow}`;
        case 0x04: return `XOR R${rdLow}, R${rsLow}`;
        case 0x05: return `MOV R${rdLow}, R${rsLow}`;
        case 0x06: return `CMP R${rdLow}, R${rsLow}`;
        case 0x07: return `SHR R${rdLow}`;
        case 0x60: return `LD R${rdLow}, [R${rsLow}]`;
        case 0x61: return `ST R${rdLow}, [R${rsLow}]`;
        case 0x62: return `IN R${rdLow}`;
        case 0x63: return `OUT R${rdLow}`;
        case 0x64: return 'HLT';
    }

    const fmtTarget = () => resolveLabel(addr12, labelsByPc) || fmtHex3(addr12);

    switch (hi4) {
        case 0x1: return `LDI R${rdHi}, ${fmtHex2(imm8)}`;
        case 0x2: return `ADDI R${rdHi}, ${fmtHex2(imm8)}`;
        case 0x3: return `CMPI R${rdHi}, ${fmtHex2(imm8)}`;
        case 0x4: return `LD R${rdHi}, [${fmtHex2(imm8)}]`;
        case 0x5: return `ST R${rdHi}, [${fmtHex2(imm8)}]`;
        case 0x8: return `JMP ${fmtTarget()}`;
        case 0x9: return `JZ ${fmtTarget()}`;
        case 0xA: return `JNZ ${fmtTarget()}`;
        case 0xB: return `JC ${fmtTarget()}`;
        case 0xC: return `JNC ${fmtTarget()}`;
    }

    return `INVALID (0x${w.toString(16).toUpperCase().padStart(4, '0')})`;
}

export const PRESET_PROGRAMS = Object.freeze([
    {
        id: 'counter_fast',
        name: 'Fast 8-bit Counter (Demo)',
        description: 'Increments R0 and streams 0x00–0xFF directly to uo_out with no delay loop.',
        code: 'show:\n    OUT R0\n    ADDI R0, 1\n    JMP show\n',
    },
    {
        id: 'fibonacci',
        name: 'Fibonacci Sequence',
        description: 'Computes consecutive Fibonacci numbers modulo 256 (00, 01, 01, 02, 03, 05, 08, 0D, ...).',
        code: '; R0 and R1 are consecutive Fibonacci terms, modulo 256.\n' +
              '    LDI R1, 1\n' +
              'show:\n' +
              '    OUT R0\n' +
              '    MOV R2, R0\n' +
              '    ADD R2, R1\n' +
              '    MOV R0, R1\n' +
              '    MOV R1, R2\n' +
              '    JMP show\n',
    },
    {
        id: 'ram_round_trip',
        name: 'RAM A Round-Trip (0x96)',
        description: 'Writes 0x96 to PSRAM A at [0xE1], reads it back via indirect LD [R2], outputs to uo_out, and halts.',
        code: '; Load the byte back through register-indirect addressing and display it.\n' +
              '    LDI R1, 0x96\n' +
              '    LDI R2, 0xE1\n' +
              '    ST R1, [0xE1]\n' +
              '    LD R3, [R2]\n' +
              '    OUT R3\n' +
              '    HLT\n',
    },
    {
        id: 'switch_echo',
        name: 'Switch Echo (IN → OUT)',
        description: 'Continuously reads ui_in switches with IN and mirrors them onto uo_out.',
        code: 'loop:\n    IN R0\n    OUT R0\n    JMP loop\n',
    },
    {
        id: 'ram_sequence',
        name: 'RAM Sequence (Indirect ST/LD)',
        description: 'Stores 1..8 into PSRAM A [0x00..0x07] via indirect ST, then reads and displays them in a loop.',
        code: '; Store 1..8 into RAM A [0x00..0x07] using indirect ST, then replay via indirect LD.\n' +
              '    LDI R0, 0\n' +
              '    LDI R1, 1\n' +
              'fill:\n' +
              '    ST R1, [R0]\n' +
              '    ADDI R0, 1\n' +
              '    ADDI R1, 1\n' +
              '    CMPI R0, 8\n' +
              '    JNZ fill\n' +
              'replay:\n' +
              '    LDI R0, 0\n' +
              'read_loop:\n' +
              '    LD R2, [R0]\n' +
              '    OUT R2\n' +
              '    ADDI R0, 1\n' +
              '    CMPI R0, 8\n' +
              '    JNZ read_loop\n' +
              '    JMP replay\n',
    },
    {
        id: 'counter_original',
        name: 'Board Counter (Original)',
        description: 'Software-paced 10 MHz board demo counter with nested 40 × 255 delay loops.',
        code: '; At 10 MHz, 40 x 255 delay iterations give about 0.106 s per count.\n' +
              '; The delay runs as CPU instructions; it does not stretch SPI clock pulses.\n' +
              'show:\n' +
              '    OUT R0\n' +
              '    LDI R2, 40\n' +
              'outer:\n' +
              '    LDI R1, 255\n' +
              'inner:\n' +
              '    ADDI R1, 0xFF\n' +
              '    JNZ inner\n' +
              '    ADDI R2, 0xFF\n' +
              '    JNZ outer\n' +
              '    ADDI R0, 1\n' +
              '    JMP show\n',
    },
]);
