// Traducción automática ES -> EN con DeepL (vía la Edge Function "translate" de Supabase).
// - Añade un botón de idioma junto al botón de tema (.header-actions).
// - Traduce los textos visibles y también el contenido que se carga después (artículos, etc.).
// - Guarda traducciones en localStorage; el servidor además las guarda en la tabla "traducciones".
// Para excluir algo de la traducción, añade el atributo data-no-translate al elemento.
(function () {
    'use strict';

    const LANG_KEY = 'pcb-lang';
    const SOURCE_LANG = 'es';
    const TARGET = { code: 'en', deepl: 'EN-US', label: 'EN' };
    const CACHE_KEY = 'pcb-tr-' + TARGET.deepl;
    const CACHE_MAX_ENTRIES = 3000;
    const BATCH_SIZE = 50;
    const BATCH_MAX_CHARS = 25000;

    const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'CODE', 'PRE', 'TEXTAREA', 'SVG', 'IFRAME']);
    const ATTRS = ['title', 'aria-label', 'placeholder', 'alt'];
    const HAS_LETTERS = /\p{L}{2,}/u;

    const originals = new WeakMap();   // nodo de texto -> texto original
    const translatedValue = new WeakMap(); // nodo de texto -> texto que pusimos nosotros
    let memoryCache = loadCache();
    let pending = new Set();
    let flushTimer = null;
    let observer = null;
    let originalTitle = document.title;

    // ---------- Preferencia de idioma ----------
    function getLang() {
        try { return localStorage.getItem(LANG_KEY) || SOURCE_LANG; } catch { return SOURCE_LANG; }
    }
    function setLang(lang) {
        try { localStorage.setItem(LANG_KEY, lang); } catch { /* ignorar */ }
    }

    // ---------- Caché local ----------
    function loadCache() {
        try { return JSON.parse(localStorage.getItem(CACHE_KEY)) || {}; } catch { return {}; }
    }
    function saveCache() {
        try {
            const keys = Object.keys(memoryCache);
            if (keys.length > CACHE_MAX_ENTRIES) {
                keys.slice(0, keys.length - CACHE_MAX_ENTRIES).forEach(k => delete memoryCache[k]);
            }
            localStorage.setItem(CACHE_KEY, JSON.stringify(memoryCache));
        } catch {
            // localStorage lleno: empezar de nuevo
            memoryCache = {};
            try { localStorage.removeItem(CACHE_KEY); } catch { /* ignorar */ }
        }
    }

    // ---------- Llamada a la Edge Function ----------
    async function requestTranslations(texts) {
        if (!window.supabaseClient) throw new Error('Supabase no está inicializado');
        const { data, error } = await window.supabaseClient.functions.invoke('super-responder', {
            body: { text: texts, target_lang: TARGET.deepl }
        });
        if (error) throw error;
        return data.translations;
    }

    function splitBatches(texts) {
        const batches = [];
        let current = [];
        let chars = 0;
        texts.forEach(t => {
            if (current.length >= BATCH_SIZE || chars + t.length > BATCH_MAX_CHARS) {
                batches.push(current);
                current = [];
                chars = 0;
            }
            current.push(t);
            chars += t.length;
        });
        if (current.length) batches.push(current);
        return batches;
    }

    async function translateTexts(texts) {
        const unique = [...new Set(texts)].filter(t => !(t in memoryCache));
        for (const batch of splitBatches(unique)) {
            const result = await requestTranslations(batch);
            batch.forEach((t, i) => { memoryCache[t] = result[i]; });
        }
        if (unique.length) saveCache();
        return texts.map(t => memoryCache[t] ?? t);
    }

    // ---------- Recolección de textos ----------
    function isSkipped(el) {
        return !el || el.closest('[data-no-translate]') || SKIP_TAGS.has(el.tagName.toUpperCase()) ||
            el.isContentEditable;
    }

    function collect(root) {
        if (root.nodeType === Node.TEXT_NODE) {
            queueTextNode(root);
            return;
        }
        if (root.nodeType !== Node.ELEMENT_NODE || isSkipped(root)) return;

        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
            acceptNode(node) {
                if (node.nodeType === Node.ELEMENT_NODE) {
                    return isSkipped(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
                }
                return NodeFilter.FILTER_ACCEPT;
            }
        });
        let node;
        while ((node = walker.nextNode())) queueTextNode(node);

        const elements = [root, ...root.querySelectorAll('[' + ATTRS.join('],[') + ']')];
        elements.forEach(el => {
            if (!el.getAttribute || isSkipped(el)) return;
            ATTRS.forEach(attr => {
                const val = el.getAttribute(attr);
                if (val && HAS_LETTERS.test(val) && el.dataset['i18nDone' + attr.replace('-', '')] !== val) {
                    pending.add({ el, attr });
                }
            });
        });
    }

    function queueTextNode(node) {
        const parent = node.parentElement;
        if (!parent || isSkipped(parent)) return;
        const text = node.nodeValue;
        if (!text || !HAS_LETTERS.test(text)) return;
        if (translatedValue.get(node) === text) return; // ya traducido por nosotros
        originals.set(node, text);
        pending.add(node);
    }

    function scheduleFlush() {
        clearTimeout(flushTimer);
        flushTimer = setTimeout(flush, 60);
    }

    async function flush() {
        const items = [...pending];
        pending = new Set();
        if (!items.length) return;

        const texts = items.map(item => item.nodeType === Node.TEXT_NODE
            ? originals.get(item).trim()
            : item.el.getAttribute(item.attr).trim());

        let translated;
        try {
            translated = await translateTexts(texts);
        } catch (err) {
            console.error('[i18n] Error al traducir:', err);
            return;
        }
        if (getLang() !== TARGET.code) return; // el usuario volvió a ES mientras tanto

        items.forEach((item, i) => {
            if (item.nodeType === Node.TEXT_NODE) {
                const original = originals.get(item);
                // Conservar espacios iniciales/finales del nodo original
                const lead = original.match(/^\s*/)[0];
                const trail = original.match(/\s*$/)[0];
                const value = lead + translated[i] + trail;
                if (item.nodeValue === original) {
                    translatedValue.set(item, value);
                    item.nodeValue = value;
                }
            } else {
                item.el.setAttribute(item.attr, translated[i]);
                item.el.dataset['i18nDone' + item.attr.replace('-', '')] = translated[i];
            }
        });
    }

    async function translateTitle() {
        if (!HAS_LETTERS.test(document.title)) return;
        originalTitle = document.title;
        try {
            const [t] = await translateTexts([originalTitle]);
            if (getLang() === TARGET.code) document.title = t;
        } catch { /* ignorar */ }
    }

    // ---------- Contenido dinámico ----------
    function startObserver() {
        if (observer) return;
        observer = new MutationObserver(mutations => {
            let titleChanged = false;
            mutations.forEach(m => {
                if (m.target.nodeName === 'TITLE' || (m.target.parentNode && m.target.parentNode.nodeName === 'TITLE')) {
                    titleChanged = true;
                    return;
                }
                if (m.type === 'characterData') {
                    queueTextNode(m.target);
                } else {
                    m.addedNodes.forEach(n => collect(n));
                }
            });
            if (titleChanged && document.title !== memoryCache[originalTitle]) translateTitle();
            if (pending.size) scheduleFlush();
        });
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        const titleEl = document.querySelector('title');
        if (titleEl) observer.observe(titleEl, { childList: true, characterData: true, subtree: true });
    }

    // ---------- Activar / desactivar ----------
    function translatePage() {
        document.documentElement.lang = TARGET.code;
        collect(document.body);
        flush();
        translateTitle();
        startObserver();
    }

    function toggleLang() {
        if (getLang() === TARGET.code) {
            setLang(SOURCE_LANG);
            window.location.reload(); // vuelve al texto original en español
        } else {
            setLang(TARGET.code);
            updateButtons();
            translatePage();
        }
    }

    // ---------- Botón ----------
    function updateButtons() {
        const isTarget = getLang() === TARGET.code;
        document.querySelectorAll('[data-lang-toggle]').forEach(btn => {
            btn.textContent = isTarget ? 'ES' : TARGET.label;
            const label = isTarget ? 'Ver en español' : 'View in English';
            btn.setAttribute('aria-label', label);
            btn.title = label;
        });
    }

    function createButtons() {
        document.querySelectorAll('.header-actions').forEach(container => {
            if (container.querySelector('[data-lang-toggle]')) return;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'theme-toggle lang-toggle';
            btn.setAttribute('data-lang-toggle', '');
            btn.setAttribute('data-no-translate', '');
            btn.addEventListener('click', toggleLang);
            const themeBtn = container.querySelector('[data-theme-toggle]');
            container.insertBefore(btn, themeBtn || null);
        });
        updateButtons();
    }

    function init() {
        createButtons();
        if (getLang() === TARGET.code) translatePage();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    window.I18n = { toggle: toggleLang, getLang, translate: translateTexts };
})();
