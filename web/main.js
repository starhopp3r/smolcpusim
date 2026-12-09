import { CircuitViewer } from './circuit_viewer.js';
import { initViewerUI } from './viewer_ui.js';

// Entry point
window.addEventListener('DOMContentLoaded', () => {
    const viewer = new CircuitViewer('glcanvas');
    window.viewer = viewer; // for debugging/global access
    
    initViewerUI(viewer);

    const params = new URLSearchParams(window.location.search);
    const isLocal = params.get('local') === '1';
    const gds = params.get('file') || params.get('gds');
    const pdk = params.get('pdk') || '';
    const metadataUrl = params.get('metadata');
    const urlForceQspi = params.get('qspi') === '1';
    const urlForceAsm = params.get('asm') === '1';

    const collectStrings = (obj, out) => {
        if (!obj) return;
        if (typeof obj === 'string') {
            out.push(obj.toLowerCase());
        } else if (Array.isArray(obj)) {
            obj.forEach(item => collectStrings(item, out));
        } else if (typeof obj === 'object') {
            Object.values(obj).forEach(val => collectStrings(val, out));
        }
    };

    const detectPeripherals = ({ filename = '', metadata = null, reset = false } = {}) => {
        if (reset) {
            viewer.isSmolCpu = false;
            viewer.hasQspiPmod = false;
        }

        const lowerFile = (filename || '').toLowerCase();
        const macroTitle = [
            metadata?.macro,
            metadata?.title,
            metadata?.project?.title,
            metadata?.project?.top_module,
            metadata?.yaml?.project?.title,
            metadata?.yaml?.project?.top_module
        ].filter(Boolean).join(' ').toLowerCase();

        const pinStrings = [];
        if (metadata) {
            collectStrings(metadata.project?.pins || metadata.pins || metadata.pinout || metadata.yaml?.pinout, pinStrings);
        }

        const hasFlashCs = pinStrings.some(p => p.includes('flash_cs') || p.includes('qspi'));
        const hasSpiPins = pinStrings.some(p => p.includes('mosi'))
            && pinStrings.some(p => p.includes('miso'))
            && pinStrings.some(p => p.includes('sck') || p.includes('sclk'));

        const isSmolCpu = Boolean(
            viewer.isSmolCpu
            || urlForceAsm
            || lowerFile.includes('smolcpu')
            || macroTitle.includes('smolcpu')
        );
        const hasQspiPmod = Boolean(
            viewer.hasQspiPmod
            || urlForceQspi
            || isSmolCpu
            || hasFlashCs
            || hasSpiPins
        );

        viewer.isSmolCpu = isSmolCpu;
        viewer.hasQspiPmod = hasQspiPmod;

        if (isSmolCpu || hasQspiPmod) {
            viewer.onAutoDetectPeripheral?.({ isSmolCpu, hasQspiPmod });
        }
    };

    detectPeripherals({ filename: gds || '' });

    if (metadataUrl) {
        fetch(metadataUrl)
            .then(res => res.json())
            .then(data => {
                viewer.metadata = data; // Store for UI to use (tooltips, etc)
                viewer.onMetadata?.(data);

                detectPeripherals({ filename: gds || '', metadata: data });
            })
            .catch(err => console.warn("Failed to fetch project metadata:", err));
    }

    // Create a hidden file input for local uploads
    const localInput = document.createElement('input');
    localInput.type = 'file';
    localInput.accept = '.gds,.gds.br,.gds.gz,.oas';
    localInput.style.display = 'none';
    document.body.appendChild(localInput);

    localInput.onchange = (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const url = URL.createObjectURL(file);
        
        document.title = `Tiny Explorer - ${file.name}`;
        
        const loading = document.getElementById('loading');
        if (loading) {
            loading.style.pointerEvents = 'none'; // reset
        }
        
        const btnDownload = document.getElementById('btnDownload');
        if (btnDownload) btnDownload.style.display = 'none';
        
        detectPeripherals({ filename: file.name, reset: true });
        viewer.loadGDS(url, pdk, file.name);
    };
    
    if (isLocal || !gds) {
        const loading = document.getElementById('loading');
        if (loading) {
            loading.innerHTML = `<button id="btnLocalSelect" style="font-size: 16px; padding: 12px 24px; border-radius: 8px; background: #0f0; color: #000; font-weight: bold; cursor: pointer; border: none; box-shadow: 0 4px 15px rgba(0,255,0,0.4); text-transform: uppercase;">Select Local GDS/OAS File</button>`;
            loading.style.pointerEvents = 'auto'; // allow mouse click
            document.getElementById('btnLocalSelect').onclick = () => localInput.click();
        }
        // Attempt programmatic invocation, but don't rely on it due to browser pop-up policies
        localInput.click();
    } else {
        viewer.loadGDS(gds, pdk);
    }
});
