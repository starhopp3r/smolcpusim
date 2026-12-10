import { CircuitViewer } from './circuit_viewer.js';
import { initViewerUI } from './viewer_ui.js';

const SMOLCPU_OAS = 'gallery/tt_um_starhopp3r_smolcpu.oas';
const SMOLCPU_PDK = 'gf180mcuD';
const SMOLCPU_METADATA = 'gallery/tt_um_starhopp3r_smolcpu.json';

window.addEventListener('DOMContentLoaded', () => {
    const viewer = new CircuitViewer('glcanvas');
    window.viewer = viewer; // for debugging/global access

    initViewerUI(viewer);

    viewer.isSmolCpu = true;
    viewer.hasQspiPmod = true;
    viewer.onAutoDetectPeripheral?.({ isSmolCpu: true, hasQspiPmod: true });

    fetch(SMOLCPU_METADATA)
        .then((res) => res.json())
        .then((data) => {
            viewer.metadata = data;
            viewer.onMetadata?.(data);
        })
        .catch((err) => console.warn('Failed to fetch smolcpu metadata:', err));

    viewer.loadGDS(SMOLCPU_OAS, SMOLCPU_PDK);
});
