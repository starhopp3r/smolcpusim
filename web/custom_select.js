/**
 * Custom Theme-Consistent Dropdown (Carbon Graphite Design System)
 * Replaces native OS <select> menus with a portal-rendered, keyboard-accessible
 * listbox that obeys the application's theme and custom scrollbars.
 */

const CHEVRON_SVG =
    '<svg class="ui-select-chevron" width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 3.5L5 6.5L8 3.5"/></svg>';

const CHECK_SVG =
    '<svg class="ui-select-check" width="11" height="11" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.2 6.3L4.8 8.9L9.8 3.4"/></svg>';

let activeInstance = null;
let instanceCounter = 0;

function hideGlobalTooltip() {
    const tt = document.getElementById('tooltip');
    if (tt) tt.style.display = 'none';
}

export function createCustomSelect(triggerEl, config = {}) {
    if (!triggerEl) return null;

    const {
        options: initialOptions = [],
        value: initialValue = null,
        onChange = null,
        menuClass = '',
        align = 'left',
        minMenuWidth = 0,
        maxMenuHeight = 252,
        ariaLabel = '',
    } = config;

    const uid = ++instanceCounter;
    const menuId = `${triggerEl.id || 'uiSelect'}-menu-${uid}`;

    let items = [];
    let selectedValue = null;
    let highlightedIndex = -1;
    let isOpen = false;
    let typeBuffer = '';
    let typeTimer = null;

    // Build trigger interior
    triggerEl.type = 'button';
    triggerEl.setAttribute('role', 'combobox');
    triggerEl.setAttribute('aria-haspopup', 'listbox');
    triggerEl.setAttribute('aria-expanded', 'false');
    triggerEl.setAttribute('aria-controls', menuId);
    if (ariaLabel && !triggerEl.getAttribute('aria-label')) {
        triggerEl.setAttribute('aria-label', ariaLabel);
    }

    triggerEl.innerHTML = `<span class="ui-select-label"></span>${CHEVRON_SVG}`;
    const labelEl = triggerEl.querySelector('.ui-select-label');

    // Portal listbox menu (mounted on document.body so overflow:hidden panels never clip it)
    const menuEl = document.createElement('div');
    menuEl.id = menuId;
    menuEl.className = `ui-select-menu hidden${menuClass ? ' ' + menuClass : ''}`;
    menuEl.setAttribute('role', 'listbox');
    menuEl.tabIndex = -1;
    menuEl.style.maxHeight = `${maxMenuHeight}px`;
    document.body.appendChild(menuEl);

    let optionNodes = [];

    function renderOptions() {
        menuEl.innerHTML = '';
        optionNodes = [];
        const frag = document.createDocumentFragment();

        items.forEach((opt, idx) => {
            const row = document.createElement('div');
            row.className = 'ui-select-option';
            row.setAttribute('role', 'option');
            row.id = `${menuId}-opt-${idx}`;
            row.dataset.index = String(idx);
            row.dataset.value = String(opt.value);

            const textSpan = document.createElement('span');
            textSpan.className = 'ui-select-option-label';
            textSpan.textContent = opt.label;

            row.appendChild(textSpan);
            row.insertAdjacentHTML('beforeend', CHECK_SVG);

            row.addEventListener('pointerenter', () => {
                setHighlight(idx, false);
            });
            row.addEventListener('mousedown', (e) => {
                // Keep focus controlled so blur/outside handlers don't race click
                e.preventDefault();
                e.stopPropagation();
            });
            row.addEventListener('click', (e) => {
                e.stopPropagation();
                selectByIndex(idx, true);
            });

            frag.appendChild(row);
            optionNodes.push(row);
        });

        menuEl.appendChild(frag);
        syncSelectedUI();
    }

    function syncSelectedUI() {
        const idx = items.findIndex((o) => String(o.value) === String(selectedValue));
        const activeOpt = idx >= 0 ? items[idx] : null;
        if (labelEl) {
            labelEl.textContent = activeOpt ? activeOpt.label : '';
        }
        triggerEl.dataset.value = activeOpt ? String(activeOpt.value) : '';

        for (let i = 0; i < optionNodes.length; i++) {
            const isSel = i === idx;
            optionNodes[i].classList.toggle('is-selected', isSel);
            optionNodes[i].setAttribute('aria-selected', isSel ? 'true' : 'false');
        }
    }

    function setHighlight(index, scrollIntoView = true) {
        if (!optionNodes.length) {
            highlightedIndex = -1;
            return;
        }
        const clamped = Math.max(0, Math.min(optionNodes.length - 1, index));
        if (highlightedIndex >= 0 && optionNodes[highlightedIndex]) {
            optionNodes[highlightedIndex].classList.remove('is-highlighted');
        }
        highlightedIndex = clamped;
        const node = optionNodes[highlightedIndex];
        if (node) {
            node.classList.add('is-highlighted');
            triggerEl.setAttribute('aria-activedescendant', node.id);
            if (scrollIntoView) {
                const top = node.offsetTop;
                const bottom = top + node.offsetHeight;
                const viewTop = menuEl.scrollTop;
                const viewBottom = viewTop + menuEl.clientHeight;
                if (top < viewTop + 4) {
                    menuEl.scrollTop = Math.max(0, top - 4);
                } else if (bottom > viewBottom - 4) {
                    menuEl.scrollTop = bottom - menuEl.clientHeight + 4;
                }
            }
        }
    }

    function positionMenu() {
        const rect = triggerEl.getBoundingClientRect();
        const pad = 8;
        const gap = 4;

        // Measure desired width
        const targetW = Math.max(Math.round(rect.width), minMenuWidth);
        menuEl.style.minWidth = `${targetW}px`;
        menuEl.style.maxWidth = `${Math.min(340, window.innerWidth - pad * 2)}px`;

        // Measure rendered dimensions
        const menuW = Math.max(targetW, menuEl.offsetWidth);
        const menuH = menuEl.offsetHeight;

        const spaceBelow = window.innerHeight - rect.bottom - pad - gap;
        const spaceAbove = rect.top - pad - gap;

        let top;
        if (menuH <= spaceBelow || spaceBelow >= spaceAbove) {
            top = rect.bottom + gap;
            menuEl.dataset.placement = 'bottom';
        } else {
            top = Math.max(pad, rect.top - menuH - gap);
            menuEl.dataset.placement = 'top';
        }

        let left = align === 'right' ? rect.right - menuW : rect.left;
        left = Math.max(pad, Math.min(window.innerWidth - menuW - pad, left));

        menuEl.style.left = `${Math.round(left)}px`;
        menuEl.style.top = `${Math.round(top)}px`;
    }

    function open() {
        if (isOpen || !items.length) return;
        if (activeInstance && activeInstance !== api) {
            activeInstance.close(false);
        }
        hideGlobalTooltip();

        isOpen = true;
        activeInstance = api;
        triggerEl.classList.add('is-open');
        triggerEl.setAttribute('aria-expanded', 'true');

        menuEl.classList.remove('hidden');
        menuEl.style.visibility = 'hidden';
        positionMenu();
        menuEl.style.visibility = '';

        const selIdx = Math.max(0, items.findIndex((o) => String(o.value) === String(selectedValue)));
        setHighlight(selIdx, true);

        document.addEventListener('pointerdown', onOutsidePointerDown, true);
        document.addEventListener('keydown', onDocumentKeyDown, true);
        window.addEventListener('resize', onViewportChange);
        window.addEventListener('scroll', onScrollChange, true);
    }

    function close(restoreFocus = false) {
        if (!isOpen) return;
        isOpen = false;
        if (activeInstance === api) activeInstance = null;

        triggerEl.classList.remove('is-open');
        triggerEl.setAttribute('aria-expanded', 'false');
        triggerEl.removeAttribute('aria-activedescendant');
        menuEl.classList.add('hidden');

        if (highlightedIndex >= 0 && optionNodes[highlightedIndex]) {
            optionNodes[highlightedIndex].classList.remove('is-highlighted');
        }
        highlightedIndex = -1;

        document.removeEventListener('pointerdown', onOutsidePointerDown, true);
        document.removeEventListener('keydown', onDocumentKeyDown, true);
        window.removeEventListener('resize', onViewportChange);
        window.removeEventListener('scroll', onScrollChange, true);

        if (restoreFocus) triggerEl.focus();
    }

    function selectByIndex(idx, emitChange = true) {
        if (idx < 0 || idx >= items.length) return;
        const opt = items[idx];
        const changed = String(opt.value) !== String(selectedValue);
        selectedValue = opt.value;
        syncSelectedUI();
        close(true);
        if (emitChange && changed) {
            onChange?.(opt.value, opt);
            triggerEl.dispatchEvent(new Event('change', { bubbles: true }));
        }
    }

    function onOutsidePointerDown(e) {
        if (triggerEl.contains(e.target) || menuEl.contains(e.target)) return;
        close(false);
    }

    function onViewportChange() {
        if (isOpen) close(false);
    }

    function onScrollChange(e) {
        if (!isOpen) return;
        const target = e.target;
        // Ignore scrolls occurring inside the dropdown menu itself
        if (target === menuEl || (target instanceof Node && menuEl.contains(target))) return;
        // Only close when an ancestor of triggerEl (or the viewport) scrolls —
        // ignore unrelated auto-scrolling containers such as #asmListing or #logContainer.
        const affectsTrigger =
            target === window ||
            target === document ||
            target === document.documentElement ||
            (target instanceof Node && target.contains(triggerEl));
        if (!affectsTrigger) return;
        close(false);
    }

    function handleTypeAhead(key) {
        typeBuffer += key.toLowerCase();
        clearTimeout(typeTimer);
        typeTimer = setTimeout(() => { typeBuffer = ''; }, 500);

        const matchIdx = items.findIndex((opt) =>
            opt.label.toLowerCase().includes(typeBuffer)
        );
        if (matchIdx >= 0) {
            setHighlight(matchIdx, true);
        }
    }

    function onDocumentKeyDown(e) {
        if (!isOpen) return;
        if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            close(true);
        } else if (e.key === 'Tab') {
            close(false);
        } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            e.stopPropagation();
            setHighlight(highlightedIndex < optionNodes.length - 1 ? highlightedIndex + 1 : 0, true);
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            e.stopPropagation();
            setHighlight(highlightedIndex > 0 ? highlightedIndex - 1 : optionNodes.length - 1, true);
        } else if (e.key === 'Home') {
            e.preventDefault();
            e.stopPropagation();
            setHighlight(0, true);
        } else if (e.key === 'End') {
            e.preventDefault();
            e.stopPropagation();
            setHighlight(optionNodes.length - 1, true);
        } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            if (highlightedIndex >= 0) selectByIndex(highlightedIndex, true);
            else close(true);
        } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
            e.stopPropagation();
            handleTypeAhead(e.key);
        }
    }

    // Trigger interactions
    triggerEl.addEventListener('mousedown', (e) => e.stopPropagation());
    triggerEl.addEventListener('click', (e) => {
        e.stopPropagation();
        if (isOpen) close(false);
        else open();
    });
    triggerEl.addEventListener('keydown', (e) => {
        if (isOpen) return;
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            e.stopPropagation();
            open();
        }
    });

    const api = {
        setOptions(nextOptions = []) {
            items = nextOptions.map((o) => ({
                value: String(o.value),
                label: String(o.label ?? o.value),
            }));
            if (selectedValue === null && items.length) {
                selectedValue = items[0].value;
            }
            renderOptions();
        },
        setValue(val, { silent = true } = {}) {
            const nextStr = String(val);
            const idx = items.findIndex((o) => String(o.value) === nextStr);
            if (idx === -1) return;
            const changed = String(selectedValue) !== nextStr;
            selectedValue = items[idx].value;
            syncSelectedUI();
            if (!silent && changed) {
                onChange?.(selectedValue, items[idx]);
                triggerEl.dispatchEvent(new Event('change', { bubbles: true }));
            }
        },
        getValue() {
            return selectedValue;
        },
        open,
        close,
        destroy() {
            close(false);
            menuEl.remove();
        },
    };

    if (initialOptions.length) {
        api.setOptions(initialOptions);
    }
    if (initialValue !== null && initialValue !== undefined) {
        api.setValue(initialValue, { silent: true });
    }

    return api;
}
