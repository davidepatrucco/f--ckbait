// summary.js — pagina risultati (usata per i PDF, dove il viewer non ospita content
// script). Il service worker scrive il risultato in storage e apre questa scheda.
(function () {
  // i18n: stringhe in _locales/<lang>/messages.json, lingua = quella del browser.
  // Mai restituire la chiave: senza catalogo si degrada a un testo inglese leggibile.
  const t = (key, subs, fallback = 'Summary') => {
    try { const m = chrome.i18n.getMessage(key, subs); if (m) return m; } catch (e) { /* noop */ }
    return fallback;
  };
  const BRAND = (typeof window !== 'undefined' && window.__BRAND__) ? window.__BRAND__ : null;
  const primary = BRAND?.tokens?.colors?.primary || '#FFD400';
  document.documentElement.style.setProperty('--p', primary);
  // Testi statici del markup di summary.html (compreso <title>) e attributi.
  for (const el of document.querySelectorAll('[data-i18n]')) {
    const v = t(el.getAttribute('data-i18n'), undefined, '');
    if (v) el.textContent = v;
  }
  const brandName = BRAND?.storeName || BRAND?.displayName || t('summarypage_title');
  document.getElementById('brand').textContent = brandName;
  document.title = brandName;

  const root = document.getElementById('root');
  const el = (t, txt) => { const e = document.createElement(t); if (txt != null) e.textContent = String(txt); return e; };

  function renderError(message) {
    root.innerHTML = '';
    const d = el('div'); d.className = 'error'; d.textContent = message || t('summarypage_generic_error');
    root.appendChild(d);
  }

  function renderResult(payload) {
    const data = payload?.data || {};
    const url = payload?.url || data.originalUrl || data.url || '';
    root.innerHTML = '';
    root.appendChild(el('h1', data.title || t('summarypage_title')));
    if (url) {
      const src = el('div'); src.className = 'src';
      let host = url; try { host = new URL(url).hostname.replace(/^www\./, ''); } catch (e) { /* resta l'URL */ }
      const a = el('a', host); if (/^https?:\/\//i.test(url)) a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer'; src.appendChild(a); root.appendChild(src);
    }
    // Tempo risparmiato, quando il risultato porta le statistiche (stessa regola del riquadro).
    const st = data.stats || {};
    if (st.originalWords > 0 && st.summaryWords >= 0) {
      const secs = Math.max(1, Math.round((st.originalWords - st.summaryWords) / 220 * 60));
      const fig = secs >= 60 ? `${Math.floor(secs / 60)} min${secs % 60 ? ` ${secs % 60} s` : ''}` : `${secs} s`;
      const p = el('p'); p.className = 'saved';
      p.appendChild(el('b', fig)); p.appendChild(el('span', t('modal_saved_label', undefined, 'of reading saved')));
      root.appendChild(p);
    }
    if (data.truncated) {
      const n = el('div'); n.className = 'note';
      n.textContent = t('summarypage_truncated');
      n.style.cssText = 'background:#FFF7E6;border:1px solid #FFE1A8;color:#8a6d3b;border-radius:6px;padding:8px 10px;font-size:12px;';
      root.appendChild(n);
    }
    // Schema summary (testo) oppure output strutturato (brand): render generico.
    if (data.summary || data.text) {
      const lines = String(data.summary || data.text).split('\n').map((l) => l.replace(/^\s*[•\-*]\s*/, '').trim()).filter(Boolean);
      if (lines.length > 1) {
        const ul = el('ul'); ul.className = 'points'; lines.forEach((l) => ul.appendChild(el('li', l))); root.appendChild(ul);
      } else {
        const c = el('div'); c.className = 'content'; c.textContent = data.summary || data.text; root.appendChild(c);
      }
    } else if (data.output && typeof data.output === 'object') {
      for (const [k, v] of Object.entries(data.output)) {
        if (Array.isArray(v) && v.length) {
          root.appendChild(el('h4', k.replace(/_/g, ' ')));
          const ul = el('ul'); v.forEach((it) => ul.appendChild(el('li', it))); root.appendChild(ul);
        } else if (v != null && typeof v !== 'object') {
          const p = el('div'); p.className = 'note'; p.appendChild(el('b', k.replace(/_/g, ' ') + ': ')); p.appendChild(el('span', v)); root.appendChild(p);
        }
      }
    } else {
      renderError(t('summarypage_no_summary'));
    }
  }

  async function boot() {
    try {
      const { pendingSummary } = await chrome.storage.local.get(['pendingSummary']);
      if (!pendingSummary) { renderError(t('summarypage_none_queued')); return; }
      if (pendingSummary.error) { renderError(pendingSummary.error); }
      else { renderResult(pendingSummary); }
      // one-shot: pulisci per non mostrare un risultato vecchio alla prossima apertura.
      await chrome.storage.local.remove('pendingSummary');
    } catch (e) {
      renderError(t('summarypage_load_error'));
    }
  }
  boot();
})();
