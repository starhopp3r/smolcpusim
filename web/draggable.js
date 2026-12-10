/**
 * Floating Panel Drag Controller.
 * Originally from Tiny Tapeout Explorer (https://github.com/znah/tiny_explorer, Apache-2.0);
 * modified for parent-relative bounds clamping and resize tracking.
 */

let highestZIndex = 200;

export const bringToFront = (panel) => {
    highestZIndex++;
    panel.style.zIndex = highestZIndex;
};

export const makeDraggable = (panelId) => {
    const panel = typeof panelId === 'string' ? document.getElementById(panelId) : panelId;
    if (!panel) return;

    panel.addEventListener('mousedown', () => bringToFront(panel));

    const header = panel.querySelector('.panel-header');
    if (!header) return;

    let isDragging = false;
    let startX = 0;
    let startY = 0;
    let originLeft = 0;
    let originTop = 0;
    let boundsWidth = 0;
    let boundsHeight = 0;

    const onMouseMove = (e) => {
        if (!isDragging) return;
        const dx = e.clientX - startX;
        const dy = e.clientY - startY;
        const maxLeft = Math.max(0, boundsWidth - panel.offsetWidth);
        const maxTop = Math.max(0, boundsHeight - panel.offsetHeight);
        const nextLeft = Math.max(0, Math.min(maxLeft, originLeft + dx));
        const nextTop = Math.max(0, Math.min(maxTop, originTop + dy));
        panel.style.left = `${Math.round(nextLeft)}px`;
        panel.style.top = `${Math.round(nextTop)}px`;
    };

    const onMouseUp = () => {
        isDragging = false;
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
    };

    let hasCustomPos = false;

    const clampIntoParent = () => {
        if (!hasCustomPos || panel.classList.contains('hidden')) return;
        const parent = panel.offsetParent || document.body;
        const maxLeft = Math.max(0, (parent.clientWidth || window.innerWidth) - panel.offsetWidth);
        const maxTop = Math.max(0, (parent.clientHeight || window.innerHeight) - panel.offsetHeight);
        const curLeft = parseFloat(panel.style.left) || 0;
        const curTop = parseFloat(panel.style.top) || 0;
        panel.style.left = `${Math.round(Math.max(0, Math.min(maxLeft, curLeft)))}px`;
        panel.style.top = `${Math.round(Math.max(0, Math.min(maxTop, curTop)))}px`;
    };

    window.addEventListener('resize', clampIntoParent);
    if (typeof ResizeObserver !== 'undefined' && panel.parentElement) {
        const ro = new ResizeObserver(clampIntoParent);
        ro.observe(panel.parentElement);
    }

    header.addEventListener('mousedown', (e) => {
        if (e.button !== 0) return;
        // Never hijack clicks on buttons, selects, inputs, or links inside the header
        if (e.target.closest('button, select, input, a')) return;

        isDragging = true;
        hasCustomPos = true;
        bringToFront(panel);

        const parent = panel.offsetParent || document.body;
        const parentRect = parent.getBoundingClientRect();
        const rect = panel.getBoundingClientRect();

        originLeft = rect.left - parentRect.left;
        originTop = rect.top - parentRect.top;
        boundsWidth = parent.clientWidth || window.innerWidth;
        boundsHeight = parent.clientHeight || window.innerHeight;

        panel.style.left = `${Math.round(originLeft)}px`;
        panel.style.top = `${Math.round(originTop)}px`;
        panel.style.right = 'auto';
        panel.style.bottom = 'auto';

        startX = e.clientX;
        startY = e.clientY;

        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
        e.preventDefault();
    });
};
