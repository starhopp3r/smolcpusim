# smolcpu simulator

**Live Demo:** [https://nikhilr.io/smolcpusim/](https://nikhilr.io/smolcpusim/)

Interactive transistor-level silicon simulator for **[smolcpu](https://github.com/starhopp3r/smolcpu)** (`tt_um_starhopp3r_smolcpu`, GF180MCU) wired to a simulated **[QSPI Pmod](https://github.com/mole99/qspi-pmod)** (Winbond W25Q128JVS Flash + 2× AP Memory APS6404L-3SQR PSRAM), with a built-in syntax-highlighted assembly IDE.

## Features

- **Real Silicon Switch-Level Simulation:** Extracts and simulates the full 13,086-transistor `tt_um_starhopp3r_smolcpu` GF180 OASIS netlist directly in the browser via WebAssembly.
- **Full QSPI Pmod Hardware Model:** Simulates the `mole99/qspi-pmod` `uio[7:0]` bus, W25Q128JVS SPI/QSPI Flash (including 48-pulse single and 64-pulse paired continuation fetches), two APS6404L-3SQR PSRAMs (RAM A & RAM B), cuttable CS trace jumpers, live SPI bus transaction log, and interactive hex memory inspection/editing.
- **In-Browser Assembly IDE:** Write, assemble, flash, step, and run `smolcpu` assembly with live syntax highlighting, built-in preset programs, live active-PC highlighting, and an ISA quick reference.

## Running Locally

Serve the repository root with any static HTTP server:

```bash
python3 -m http.server 8000
```

Then open `http://localhost:8000/` in your browser.

## Testing

Run the Node.js unit and transistor-level WASM verification suite:

```bash
node tests/test_qspi_smolcpu.mjs
```

## Credits & Attribution

- **[Tiny Tapeout Explorer](https://github.com/znah/tiny_explorer)** by Alexander Mordvintsev (`znah`): This simulator is built directly on top of Tiny Tapeout Explorer's C++/WASM GDSII/OASIS layout extractor, WebGL 2.0 renderer, and switch-level simulation engine (Apache 2.0). See [NOTICE](NOTICE) for modification details.
- **[smolcpu](https://github.com/starhopp3r/smolcpu)**: 8-bit CPU ISA, assembler specification, and `tt_um_starhopp3r_smolcpu` GF180MCU layout.
- **[QSPI Pmod](https://github.com/mole99/qspi-pmod)** by Leo Moser (`mole99`): Hardware design and pinout specification for the Tiny Tapeout QSPI Flash + Dual PSRAM Pmod.

## License

Licensed under the [Apache License, Version 2.0](LICENSE) (retained from [znah/tiny_explorer](https://github.com/znah/tiny_explorer)).
