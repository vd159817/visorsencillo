// Visor común: lógica compartida por visor-pdf.html y visor-epub.html
    /**
     * ============================================================================
     * VISOR PDF & EPUB INMERSIVO — ARQUITECTURA EN UN SOLO ARCHIVO
     * ============================================================================
     */

    if (window.pdfjsLib) {
      pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    }

    const BIBLIOTECA = 'index.html';

    const HIGHLIGHT_PALETTE = {
      '1': { name: 'Amarillo', hex: '#FFEA00', rgb: [1, 0.918, 0] },
      '2': { name: 'Azul',     hex: '#00B0FF', rgb: [0, 0.690, 1] },
      '3': { name: 'Rojo',     hex: '#FF3D00', rgb: [1, 0.239, 0] },
      '4': { name: 'Gris',     hex: '#9E9E9E', rgb: [0.620, 0.620, 0.620] },
      '5': { name: 'Verde',    hex: '#00E676', rgb: [0, 0.902, 0.463] }
    };

    const state = {
      docType: 'pdf',
      pdfDoc: null,
      pdfBytes: null,
      epubPages: [],
      fileName: 'documento.pdf',
      docFingerprint: null,
      numPages: 0,
      currentPage: 1,
      layoutMode: 'horizontal',
      cropMargins: false,
      theme: 'black',
      scale: 1.0,
      fitScale: 1.0,
      minScale: 0.5,
      maxScale: 4.5,
      pageBaseDimensions: [],
      renderedPages: new Set(),
      renderTasks: new Map(),
      annotations: {
        highlights: [],
        comments: [],
        freeTexts: []
      },
      pendingSelection: null,
      editingCommentId: null,
      selectedFreeTextId: null,
      hudTimer: null,
      tooltipHideTimer: null,
      // Seguimiento de tiempo y velocidad de lectura
      readingTimeSec: 0,       // Tiempo total acumulado en este libro (segundos)
      sessionTimeSec: 0,       // Tiempo acumulado en la sesión actual
      sessionPagesVisited: new Set(),
      sessionStartFrac: null,
      // Velocidad: solo cuenta tramos "confirmados" (te detuviste >= 5 s en cada extremo)
      sessionReadWords: 0,
      sessionReadSec: 0,
      bookReadWords: 0,
      bookReadSec: 0,
      dwell: null,
      lastSettle: null,
      epubTotalWords: 0,
      lastTickAt: null
    };

    const viewport = document.getElementById('viewport');
    const topHud = document.getElementById('top-hud');
    const pagePill = document.getElementById('page-pill');
    const zoomLabel = document.getElementById('zoom-label');
    const emptyState = document.getElementById('empty-state');
    const commentTooltip = document.getElementById('comment-tooltip');
    const commentModal = document.getElementById('comment-modal');
    const exportModal = document.getElementById('export-modal');

    /* ============================================================================
       UTILIDADES & NOTIFICACIONES
       ============================================================================ */
    let toastTimeout = null;
    function showToast(msg, ms = 2400) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.classList.remove('opacity-0');
      clearTimeout(toastTimeout);
      toastTimeout = setTimeout(() => el.classList.add('opacity-0'), ms);
    }

    function uid() {
      return 'ann_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    }

    function isUserTyping() {
      const active = document.activeElement;
      if (!active) return false;
      const tag = active.tagName.toLowerCase();
      return tag === 'input' || tag === 'textarea' || active.isContentEditable;
    }

    function formatDuration(sec, short = false) {
      sec = Math.max(0, Math.floor(sec || 0));
      const h = Math.floor(sec / 3600);
      const m = Math.floor((sec % 3600) / 60);
      const s = sec % 60;
      if (short) {
        if (h > 0) return `${h}h ${m}m`;
        if (m > 0) return `${m}m`;
        return `${s}s`;
      }
      if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
      if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
      return `${s}s`;
    }

    /* ============================================================================
       CRONÓMETRO DE LECTURA Y CÁLCULO DE VELOCIDAD EN TIEMPO REAL
       ============================================================================ */
    function timeStorageKey(fp) {
      const key = fp || state.docFingerprint || state.fileName;
      return key ? `visor_time_${key}` : null;
    }

    function loadBookTime(fp) {
      const k = timeStorageKey(fp);
      if (!k) return 0;
      try {
        return Math.max(0, Number(localStorage.getItem(k)) || 0);
      } catch (_) {
        return 0;
      }
    }

    function saveBookTimeNow() {
      if (!state.pdfDoc) return;
      const k = timeStorageKey();
      if (k) {
        try { localStorage.setItem(k, String(Math.floor(state.readingTimeSec))); } catch (_) {}
      }
      if (state.libraryId) {
        updateLibraryStatsMeta(state.libraryId);
      }
    }

    async function updateLibraryStatsMeta(id) {
      try {
        const meta = await libRead('meta', s => s.get(id));
        if (!meta) return;
        meta.readingTimeSec = Math.floor(state.readingTimeSec);
        meta.fp = state.docFingerprint;
        if (!state.epubReflow && state.pageCum) meta.pageCum = state.pageCum;
        if (state.epubReflow && state.epubTotalWords > 0) {
          meta.totalWords = state.epubTotalWords;
        }
        await libSave(meta, null);
      } catch (_) {}
    }

    /* ----- Velocidad de lectura basada en "paradas" -----
       Solo se cuenta un tramo cuando te detienes >= SETTLE_SEC en una posición y luego
       avanzas hasta otra posición donde también te detienes >= SETTLE_SEC. Los saltos
       rápidos buscando un capítulo nunca llegan a contar, y los tramos con una velocidad
       imposible (saltos) o casi nula (te fuiste del libro) se descartan. */
    const WORDS_PER_PAGE = 275;
    const SETTLE_SEC = 5;      // segundos quieto para considerar que "estás leyendo ahí"
    const MOVE_WORDS = 40;     // movimiento mínimo (en palabras) para considerar que te moviste
    const MAX_WPM = 900;       // por encima de esto es un salto, no lectura
    const MIN_WPM = 40;        // por debajo de esto probablemente te distrajiste
    const MAX_SEG_WORDS = 2500;

    function speedStorageKey(fp) {
      const key = fp || state.docFingerprint || state.fileName;
      // Los PDF usan clave nueva para no mezclar con las mediciones estimadas de antes
      return key ? `${state.epubReflow ? 'visor_speed_' : 'visor_speed2_'}${key}` : null;
    }

    function loadBookSpeed() {
      const k = speedStorageKey();
      state.bookReadWords = 0; state.bookReadSec = 0;
      if (!k) return;
      try {
        const o = JSON.parse(localStorage.getItem(k) || 'null');
        if (o) {
          state.bookReadWords = Math.max(0, Number(o.w) || 0);
          state.bookReadSec = Math.max(0, Number(o.s) || 0);
        }
      } catch (_) {}
    }

    function saveBookSpeed() {
      const k = speedStorageKey();
      if (!k) return;
      try {
        localStorage.setItem(k, JSON.stringify({ w: Math.round(state.bookReadWords), s: Math.round(state.bookReadSec) }));
      } catch (_) {}
    }

    function resetSpeedTracking() {
      state.dwell = null;
      state.lastSettle = null;
    }

    function startReadingSession() {
      state.readingTimeSec = loadBookTime();
      loadBookSpeed();
      state.sessionTimeSec = 0;
      state.sessionReadWords = 0;
      state.sessionReadSec = 0;
      resetSpeedTracking();
      state.sessionPagesVisited = new Set([state.currentPage || 1]);
      state.sessionStartFrac = state.epubReflow ? (state.epubFrac || 0) : null;
      state.lastTickAt = Date.now();
      autoStartReminder();
    }

    function resetReadingStats() {
      if (!state.pdfDoc) { showToast('Abre un libro primero'); return; }
      if (!confirm('¿Reiniciar las estadísticas de este libro?\n\nSe pondrán en cero el tiempo total, el tiempo de la sesión y la velocidad de lectura.')) return;
      resetReminder();
      state.readingTimeSec = 0;
      state.sessionTimeSec = 0;
      state.sessionReadWords = 0;
      state.sessionReadSec = 0;
      state.bookReadWords = 0;
      state.bookReadSec = 0;
      state.sessionPagesVisited = new Set([state.currentPage || 1]);
      state.sessionStartFrac = state.epubReflow ? (state.epubFrac || 0) : null;
      resetSpeedTracking();
      state.lastTickAt = Date.now();
      saveBookTimeNow();
      saveBookSpeed();
      updatePageIndicator();
      showToast('Estadísticas reiniciadas');
    }

    function currentReadPos() {
      // Posición actual expresada en palabras (así PDF y EPUB usan la misma lógica)
      if (state.epubReflow) return (state.epubFrac || 0) * (state.epubTotalWords || 0);
      return state.pageCum[(state.currentPage || 1) - 1] || 0; // palabras reales antes de esta página
    }

    function registerSettle(pos, since) {
      const prev = state.lastSettle;
      state.lastSettle = { pos, t: since };
      if (!prev) return;                       // primera parada: solo marca el punto de partida
      const words = pos - prev.pos;
      const dt = since - prev.t;
      if (words <= 0 || dt <= 0) return;       // retrocediste: solo se re-ancla
      const wpm = words / (dt / 60);
      if (words > MAX_SEG_WORDS || wpm > MAX_WPM || wpm < MIN_WPM) return; // salto o distracción
      state.sessionReadWords += words;
      state.sessionReadSec += dt;
      state.bookReadWords += words;
      state.bookReadSec += dt;
    }

    function trackReadingProgress() {
      if (state.epubReflow && !(state.epubTotalWords > 0)) return;
      if (!state.epubReflow && !state.pageCum) return; // aún contando palabras
      const now = state.sessionTimeSec;
      const pos = currentReadPos();
      const d = state.dwell;
      if (!d || Math.abs(pos - d.pos) > MOVE_WORDS) {
        state.dwell = { pos, since: now, settled: false };   // te moviste: reinicia la cuenta de 5 s
        return;
      }
      if (!d.settled && now - d.since >= SETTLE_SEC) {
        d.settled = true;
        registerSettle(d.pos, d.since);
      }
    }

    function getReadingSpeedMetrics() {
      // Devuelve { label: string, pagesPerHour: number, wpm: number | null }
      if (!state.pdfDoc) return { label: '', pagesPerHour: 0, wpm: null };

      let words = 0, sec = 0;
      if (state.sessionReadSec >= 20) {
        words = state.sessionReadWords; sec = state.sessionReadSec;
      } else if (state.bookReadSec >= 20) {
        words = state.bookReadWords; sec = state.bookReadSec;
      }

      if (sec > 0 && words > 5) {
        const wpm = Math.round(words / (sec / 60));
        const pph = Number(((wpm * 60) / WORDS_PER_PAGE).toFixed(1));
        return {
          label: `${wpm} pal/min`,
          pagesPerHour: pph,
          wpm
        };
      }
      const sinTexto = !state.epubReflow && state.pageCum && state.pageCum[state.numPages] < 20;
      return { label: sinTexto ? 'PDF sin texto' : 'calculando…', pagesPerHour: 0, wpm: null };
    }

    /* Cuenta las palabras reales de cada página del PDF (en segundo plano).
       state.pageCum[n] = palabras acumuladas hasta el final de la página n */
    function addDailyTime(sec) {
      try {
        const d = new Date();
        const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        const log = JSON.parse(localStorage.getItem('visor_daily') || '{}') || {};
        log[key] = (Number(log[key]) || 0) + sec;
        localStorage.setItem('visor_daily', JSON.stringify(log));
      } catch (_) {}
    }

    /* ----- Aviso cada cuarto de hora de lectura (15, 30, 45, 1 h…) -----
       Cuenta desde que abres el visor o activas la campana, aunque cambies de libro.
       Igual que el cronómetro, se pausa si la pestaña no está visible. */
    const REMINDER_STEP = 15 * 60;
    const reminder = { on: false, sec: 0, next: REMINDER_STEP };
    try { reminder.on = localStorage.getItem('visor_reminder') === '1'; } catch (_) {}

    // Se guarda por pestaña: ir a la biblioteca y abrir otro libro no reinicia la cuenta
    function saveReminderCount() {
      try { sessionStorage.setItem('visor_reminder_count', JSON.stringify({ sec: reminder.sec, next: reminder.next })); } catch (_) {}
    }
    try {
      const saved = JSON.parse(sessionStorage.getItem('visor_reminder_count') || 'null');
      if (saved && saved.next > 0) { reminder.sec = saved.sec; reminder.next = saved.next; }
    } catch (_) {}

    function resetReminder() {
      reminder.sec = 0;
      reminder.next = REMINDER_STEP;
      saveReminderCount();
    }

    function reminderLabel(sec) {
      const h = Math.floor(sec / 3600);
      const m = Math.round((sec % 3600) / 60);
      if (!h) return `${m} min`;
      return m ? `${h} h ${m} min` : `${h} h`;
    }

    function sendReminder(sec) {
      const body = `Llevas ${reminderLabel(sec)} de lectura`;
      showToast('🔔 ' + body, 8000);
      if (!('Notification' in window) || Notification.permission !== 'granted') return;
      const options = { body, tag: 'visor-lectura', renotify: true };
      const viaWorker = () => navigator.serviceWorker && navigator.serviceWorker.getRegistration()
        .then(r => r && r.showNotification('Visor', options)).catch(() => {});
      try { new Notification('Visor', options); } catch (_) { viaWorker(); } // Android exige service worker
    }

    function tickReminder(delta) {
      reminder.sec += delta;
      saveReminderCount();
      if (reminder.sec < reminder.next) return;
      const reached = reminder.next;
      reminder.next += REMINDER_STEP;
      saveReminderCount();
      if (reminder.on) sendReminder(reached);
    }

    function updateReminderButton() {
      const b = document.getElementById('btn-reminder');
      b.classList.toggle('active', reminder.on);
      b.setAttribute('aria-pressed', String(reminder.on));
      b.title = reminder.on ? 'Avisos cada 15 min: activados (clic para apagar)' : 'Avisarme cada 15 minutos de lectura';
    }

    async function toggleReminder() {
      reminder.on = !reminder.on;
      try { localStorage.setItem('visor_reminder', reminder.on ? '1' : '0'); } catch (_) {}
      updateReminderButton();
      if (!reminder.on) { showToast('Avisos apagados'); return; }
      resetReminder();
      let perm = 'Notification' in window ? Notification.permission : 'unsupported';
      if (perm === 'default') {
        try { perm = await Notification.requestPermission(); } catch (_) {}
      }
      showToast(perm === 'granted'
        ? 'Te avisaré cada 15 min de lectura'
        : 'Te avisaré cada 15 min solo dentro del visor (el navegador no permite notificaciones)', 4500);
    }

    // Al abrir cualquier libro (PDF o EPUB) el aviso se activa solo y manda el aviso de confirmación
    async function autoStartReminder() {
      if (!state.pdfDoc) return;
      reminder.on = true;
      try { localStorage.setItem('visor_reminder', '1'); } catch (_) {}
      updateReminderButton();
      resetReminder();
      let perm = 'Notification' in window ? Notification.permission : 'unsupported';
      if (perm === 'default') {
        try { perm = await Notification.requestPermission(); } catch (_) {}
      }
      const body = 'Te avisaré cada 15 min de lectura';
      if (perm === 'granted') {
        const options = { body, tag: 'visor-lectura', renotify: true };
        try { new Notification('Visor', options); }
        catch (_) { navigator.serviceWorker && navigator.serviceWorker.getRegistration().then(r => r && r.showNotification('Visor', options)).catch(() => {}); }
      }
      showToast(perm === 'granted'
        ? body
        : 'Te avisaré cada 15 min solo dentro del visor (el navegador no permite notificaciones)', 4500);
    }

    document.getElementById('btn-reminder').addEventListener('click', toggleReminder);
    updateReminderButton();

    // Reloj de 1 segundo: solo cuenta cuando hay un libro abierto y la pestaña está visible
    setInterval(() => {
      if (!state.pdfDoc || document.hidden) {
        state.lastTickAt = null;
        return;
      }
      const now = Date.now();
      if (state.lastTickAt) {
        const delta = Math.min(5, (now - state.lastTickAt) / 1000);
        state.readingTimeSec += delta;
        state.sessionTimeSec += delta;
        addDailyTime(delta);
        tickReminder(delta);
        trackReadingProgress();
        if (Math.floor(state.readingTimeSec) % 10 === 0) {
          saveBookTimeNow();
          saveBookSpeed();
        }
        updatePageIndicator();
      }
      state.lastTickAt = now;
    }, 1000);

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        state.lastTickAt = null;
        saveBookTimeNow();
        saveBookSpeed();
      } else if (state.pdfDoc) {
        state.lastTickAt = Date.now();
      }
    });

    /* ============================================================================
       PERSISTENCIA LOCAL (localStorage)
       ============================================================================ */
    function getStorageKey() {
      return `immersive_pdf_annotations_${state.docFingerprint || state.fileName}`;
    }

    function saveAnnotationsToStorage() {
      if (!state.pdfDoc) return;
      undoRecord();
      try {
        localStorage.setItem(getStorageKey(), JSON.stringify(state.annotations));
      } catch (e) {
        console.warn('No se pudo guardar en localStorage:', e);
      }
    }

    function loadAnnotationsFromStorage() {
      const found = loadAnnotationsFromStorageRaw();
      undoReset();
      return found;
    }

    function loadAnnotationsFromStorageRaw() {
      try {
        const raw = localStorage.getItem(getStorageKey());
        if (raw) {
          const parsed = JSON.parse(raw);
          state.annotations = {
            highlights: Array.isArray(parsed.highlights) ? parsed.highlights : [],
            comments: Array.isArray(parsed.comments) ? parsed.comments : [],
            freeTexts: Array.isArray(parsed.freeTexts) ? parsed.freeTexts : []
          };
          return true;
        }
      } catch (e) {
        console.warn('Error leyendo anotaciones guardadas:', e);
      }
      state.annotations = { highlights: [], comments: [], freeTexts: [] };
      return false;
    }

    /* ============================================================================
       HUD AUTO-OCULTABLE (LECTURA INMERSIVA)
       ============================================================================ */
    function hideHudNow() {
      if (commentModal.classList.contains('flex') || exportModal.classList.contains('flex') || state.selectedFreeTextId) return;
      clearTimeout(state.hudTimer);
      topHud.classList.add('hud-hidden');
      pagePill.classList.add('hud-hidden');
      const epPanel = document.getElementById('epub-panel');
      if (epPanel) epPanel.classList.add('hud-hidden');
      document.documentElement.classList.add('cursor-idle');
    }

    function revealHud() {
      topHud.classList.remove('hud-hidden');
      pagePill.classList.remove('hud-hidden');
      const epPanel = document.getElementById('epub-panel');
      if (epPanel) epPanel.classList.remove('hud-hidden');
      document.documentElement.classList.remove('cursor-idle');
      clearTimeout(state.hudTimer);
      state.hudTimer = setTimeout(() => {
        if (!commentModal.classList.contains('flex') && !exportModal.classList.contains('flex') && !state.selectedFreeTextId) {
          topHud.classList.add('hud-hidden');
          pagePill.classList.add('hud-hidden');
          if (epPanel) epPanel.classList.add('hud-hidden');
          document.documentElement.classList.add('cursor-idle');
        }
      }, 3200);
    }

    document.getElementById('hud-wake-zone').addEventListener('mouseenter', revealHud);
    topHud.addEventListener('mouseenter', () => clearTimeout(state.hudTimer));
    topHud.addEventListener('mouseleave', revealHud);
    window.addEventListener('mousemove', () => document.documentElement.classList.remove('cursor-idle'));
    window.addEventListener('mousemove', (e) => {
      if (e.clientX > window.innerWidth - 65) revealHud();
      else if (e.clientY > window.innerHeight - 56 && e.clientX < 560) revealHud(); // esquina inferior izquierda (barra de página)
    });
    // Un clic en la pantalla oculta las barras al instante
    document.addEventListener('click', (e) => {
      if (e.target.closest('#top-hud, #page-pill, #epub-panel, #goto-popup, #comment-modal, #export-modal, #comment-tooltip')) return;
      hideHudNow();
    });
    pagePill.addEventListener('mouseenter', () => clearTimeout(state.hudTimer));
    pagePill.addEventListener('mouseleave', revealHud);
    document.getElementById('btn-reset-stats').addEventListener('click', resetReadingStats);

    function updatePageIndicator() {
      scheduleProgress();
      if (!state.pdfDoc) {
        pagePill.textContent = 'Sin documento';
        return;
      }
      const speed = getReadingSpeedMetrics();
      const timeTxt = formatDuration(state.readingTimeSec, true);
      const sessTxt = formatDuration(state.sessionTimeSec, true);
      const timesHtml =
        `<span class="pill-time" title="Tiempo de esta sesión"><span class="pill-lbl">sesión</span> ${sessTxt}</span>` +
        `<span class="pill-sep">·</span>` +
        `<span class="pill-time" title="Tiempo total acumulado en este libro"><span class="pill-lbl">total</span> ${timeTxt}</span>`;

      if (state.epubReflow) {
        const pct = Math.round((state.epubFrac || 0) * 100);
        const posPart = (state.numPages > 1 ? `Cap. ${state.currentPage}/${state.numPages} · ` : '') + `${pct}%`;
        pagePill.innerHTML =
          `<span>${posPart}</span>` +
          `<span class="pill-sep">·</span>` +
          `<span class="pill-speed" title="Velocidad de lectura estimada">⚡ ${speed.label}</span>` +
          `<span class="pill-sep">·</span>` +
          timesHtml +
          `<span>⌕</span>`;
        return;
      }

      pagePill.innerHTML =
        `<span>Pág. ${state.currentPage}/${state.numPages}</span>` +
        `<span class="pill-sep">·</span>` +
        `<span class="pill-speed" title="Ritmo de lectura">⚡ ${speed.label}</span>` +
        `<span class="pill-sep">·</span>` +
        timesHtml +
        `<span>⌕</span>`;
    }
    /* ============================================================================
       CAPTURA DE SELECCIÓN DE TEXTO (COORDINADAS NORMALIZADAS EXACTAS)
       ============================================================================ */
    function captureTextSelection() {
      if (state.epubReflow) return captureEpubSelection();
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) return null;

      const selectedText = sel.toString().replace(/\s+/g, ' ').trim();
      if (!selectedText) return null;

      const range = sel.getRangeAt(0);
      let node = range.commonAncestorContainer;
      if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;

      const pageWrapper = node ? node.closest('.pdf-page-wrapper') : null;
      if (!pageWrapper) return null;

      const pageNum = Number(pageWrapper.dataset.page);
      const pageRect = pageWrapper.getBoundingClientRect();
      const clientRects = Array.from(range.getClientRects());

      const normalizedRects = [];
      for (const r of clientRects) {
        if (r.width < 2 || r.height < 2) continue;
        const x = Math.max(0, (r.left - pageRect.left) / pageRect.width);
        const y = Math.max(0, (r.top - pageRect.top) / pageRect.height);
        const w = Math.min(1 - x, r.width / pageRect.width);
        const h = Math.min(1 - y, r.height / pageRect.height);
        if (w > 0.001 && h > 0.001) {
          normalizedRects.push({
            x: Number(x.toFixed(5)),
            y: Number(y.toFixed(5)),
            w: Number(w.toFixed(5)),
            h: Number(h.toFixed(5))
          });
        }
      }

      if (!normalizedRects.length) return null;

      const mergedRects = mergeLineRects(normalizedRects);

      return {
        page: pageNum,
        text: selectedText,
        rects: mergedRects
      };
    }

    function mergeLineRects(rects) {
      if (rects.length <= 1) return rects;
      const sorted = [...rects].sort((a, b) => (Math.abs(a.y - b.y) < 0.006 ? a.x - b.x : a.y - b.y));
      const merged = [sorted[0]];
      for (let i = 1; i < sorted.length; i++) {
        const prev = merged[merged.length - 1];
        const curr = sorted[i];
        const sameLine = Math.abs(prev.y - curr.y) < 0.008 && Math.abs(prev.h - curr.h) < 0.01;
        if (sameLine && curr.x <= prev.x + prev.w + 0.015) {
          const right = Math.max(prev.x + prev.w, curr.x + curr.w);
          const bottom = Math.max(prev.y + prev.h, curr.y + curr.h);
          prev.x = Math.min(prev.x, curr.x);
          prev.y = Math.min(prev.y, curr.y);
          prev.w = Number((right - prev.x).toFixed(5));
          prev.h = Number((bottom - prev.y).toFixed(5));
        } else {
          merged.push(curr);
        }
      }
      return merged;
    }

    /* ============================================================================
       SISTEMA DE SUBRAYADO (ATAJOS 1 - 5)
       ============================================================================ */
    function applyHighlight(colorKey) {
      const palette = HIGHLIGHT_PALETTE[colorKey];
      if (!palette) return;

      const selData = captureTextSelection();
      if (!selData) {
        showToast('Selecciona un fragmento de texto primero');
        return;
      }

      const highlight = {
        id: uid(),
        page: selData.page,
        colorKey,
        colorName: palette.name,
        colorHex: palette.hex,
        text: selData.text,
        rects: selData.rects,
        anchor: selData.anchor || null
      };

      state.annotations.highlights.push(highlight);
      saveAnnotationsToStorage();
      if (state.epubReflow) renderEpubAnnotations();

      const layer = viewport.querySelector(`.annotationLayer[data-page="${selData.page}"]`);
      if (layer) renderPageAnnotations(selData.page, layer);

      window.getSelection().removeAllRanges();
      showToast(`Subrayado ${palette.name.toLowerCase()}`);
    }

    /* ============================================================================
       SISTEMA DE COMENTARIOS (ATAJO 0 + POPUP HOVER / TÁCTIL)
       ============================================================================ */
    function openCommentModalForSelection() {
      const selData = captureTextSelection();
      if (!selData) {
        showToast('Selecciona un fragmento de texto para comentar');
        return;
      }
      state.pendingSelection = selData;
      state.editingCommentId = null;
      setModalHl(null);
      document.getElementById('comment-modal-quote').textContent = `"${selData.text}"`;
      document.getElementById('comment-modal-input').value = '';
      commentModal.classList.remove('hidden');
      commentModal.classList.add('flex');
      setTimeout(() => document.getElementById('comment-modal-input').focus(), 30);
    }

    function openEditCommentModal(commentObj) {
      state.editingCommentId = commentObj.id;
      state.pendingSelection = null;
      setModalHl(null);
      document.getElementById('comment-modal-quote').textContent = `"${commentObj.text}"`;
      document.getElementById('comment-modal-input').value = commentObj.comment;
      commentTooltip.style.display = 'none';
      commentModal.classList.remove('hidden');
      commentModal.classList.add('flex');
      setTimeout(() => document.getElementById('comment-modal-input').focus(), 30);
    }

    function closeCommentModal() {
      commentModal.classList.add('hidden');
      commentModal.classList.remove('flex');
      state.pendingSelection = null;
      state.editingCommentId = null;
      setModalHl(null);
    }

    function setModalHl(id) {
      state.modalHlId = id || null;
      document.getElementById('comment-remove-hl-btn').classList.toggle('hidden', !id);
    }

    function refreshHighlightsView(page) {
      if (state.epubReflow) { renderEpubAnnotations(); return; }
      const layer = viewport.querySelector(`.annotationLayer[data-page="${page}"]`);
      if (layer) renderPageAnnotations(page, layer);
    }

    function deleteHighlightById(id) {
      const hl = state.annotations.highlights.find(h => h.id === id);
      if (!hl) return;
      state.annotations.highlights = state.annotations.highlights.filter(h => h.id !== id);
      saveAnnotationsToStorage();
      refreshHighlightsView(hl.page);
      showToast('Subrayado eliminado (Ctrl+Z para deshacer)');
    }

    function openCommentForHighlight(hl) {
      const existing = state.annotations.comments.find(c => c.hlId === hl.id);
      if (existing) {
        openEditCommentModal(existing);
        setModalHl(hl.id);
        return;
      }
      state.pendingSelection = { page: hl.page, text: hl.text, rects: hl.rects || [], anchor: hl.anchor || null, hlId: hl.id };
      state.editingCommentId = null;
      document.getElementById('comment-modal-quote').textContent = `"${hl.text}"`;
      document.getElementById('comment-modal-input').value = '';
      commentModal.classList.remove('hidden');
      commentModal.classList.add('flex');
      setModalHl(hl.id);
      setTimeout(() => document.getElementById('comment-modal-input').focus(), 30);
    }

    function saveCommentFromModal() {
      const content = document.getElementById('comment-modal-input').value.trim();
      if (!content) {
        closeCommentModal();
        return;
      }

      if (state.editingCommentId) {
        const target = state.annotations.comments.find(c => c.id === state.editingCommentId);
        if (target) {
          target.comment = content;
          saveAnnotationsToStorage();
          showToast('Comentario actualizado');
        }
      } else if (state.pendingSelection) {
        const firstRect = state.pendingSelection.rects[0] || { x: 0.02, y: 0 };
        const newComment = {
          id: uid(),
          page: state.pendingSelection.page,
          text: state.pendingSelection.text,
          comment: content,
          x: Number(Math.max(0.02, firstRect.x - 0.012).toFixed(5)),
          y: Number(firstRect.y.toFixed(5)),
          rects: state.pendingSelection.rects,
          anchor: state.pendingSelection.anchor || null,
          hlId: state.pendingSelection.hlId || null
        };
        state.annotations.comments.push(newComment);
        saveAnnotationsToStorage();
        if (state.epubReflow) renderEpubAnnotations();

        const layer = viewport.querySelector(`.annotationLayer[data-page="${newComment.page}"]`);
        if (layer) renderPageAnnotations(newComment.page, layer);
        window.getSelection().removeAllRanges();
        showToast('Comentario agregado');
      }

      closeCommentModal();
    }

    function showCommentTooltip(commentObj, anchorEl) {
      clearTimeout(state.tooltipHideTimer);
      const rect = anchorEl.getBoundingClientRect();
      document.getElementById('tooltip-quote').textContent = `"${commentObj.text}"`;
      document.getElementById('tooltip-body').textContent = commentObj.comment;

      commentTooltip.style.display = 'block';
      const tipRect = commentTooltip.getBoundingClientRect();

      let left = rect.right + 10;
      let top = rect.top - 8;

      if (left + tipRect.width > window.innerWidth - 16) {
        left = Math.max(16, rect.left - tipRect.width - 10);
      }
      if (top + tipRect.height > window.innerHeight - 16) {
        top = Math.max(16, window.innerHeight - tipRect.height - 16);
      }

      commentTooltip.style.left = `${left}px`;
      commentTooltip.style.top = `${top}px`;

      document.getElementById('tooltip-edit-btn').onclick = () => openEditCommentModal(commentObj);
      document.getElementById('tooltip-delete-btn').onclick = () => {
        state.annotations.comments = state.annotations.comments.filter(c => c.id !== commentObj.id);
        saveAnnotationsToStorage();
        commentTooltip.style.display = 'none';
        if (state.epubReflow) renderEpubAnnotations();
        const layer = viewport.querySelector(`.annotationLayer[data-page="${commentObj.page}"]`);
        if (layer) renderPageAnnotations(commentObj.page, layer);
        showToast('Comentario eliminado');
      };
    }

    function scheduleHideCommentTooltip() {
      clearTimeout(state.tooltipHideTimer);
      state.tooltipHideTimer = setTimeout(() => {
        commentTooltip.style.display = 'none';
      }, 240);
    }

    commentTooltip.addEventListener('mouseenter', () => clearTimeout(state.tooltipHideTimer));
    commentTooltip.addEventListener('mouseleave', scheduleHideCommentTooltip);

    /* ============================================================================
       TEXTO LIBRE VERTICAL EN MÁRGENES (ATAJO 9)
       ============================================================================ */
    const NOTE_X = 0.04;
    const NOTE_ANGLE = -90;

    function cancelFreeTextEdit(ft, pageNum, layer, content) {
      if (state.newFreeTextId === ft.id) {
        state.newFreeTextId = null;
        state.annotations.freeTexts = state.annotations.freeTexts.filter(i => i.id !== ft.id);
        state.selectedFreeTextId = null;
        saveAnnotationsToStorage();
        renderPageAnnotations(pageNum, layer);
        showToast('Nota cancelada');
        return;
      }
      const orig = content.dataset.orig;
      if (orig !== undefined && orig !== ft.text) {
        ft.text = orig;
        saveAnnotationsToStorage();
        renderPageAnnotations(pageNum, layer);
        showToast('Edición cancelada');
      } else {
        content.blur();
      }
    }

    function insertFreeTextOnCurrentPage() {
      if (state.epubReflow) {
        showToast('Las notas en el margen no están disponibles en EPUB. Usa un comentario (tecla 0).');
        return;
      }
      if (!state.pdfDoc) {
        showToast('Abre un documento primero');
        return;
      }

      let pageNum = state.currentPage;
      let ny = 0.5;
      let nx = 0;
      const el = document.elementFromPoint(lastMouse.x, lastMouse.y);
      const wrapper = el ? el.closest('.pdf-page-wrapper') : null;
      if (wrapper) {
        const r = wrapper.getBoundingClientRect();
        pageNum = Number(wrapper.dataset.page);
        nx = (lastMouse.x - r.left) / r.width;
        ny = (lastMouse.y - r.top) / r.height;
      } else if (lastPageHover) {
        pageNum = lastPageHover.page;
        nx = lastPageHover.nx;
        ny = lastPageHover.ny;
      }

      const side = nx < 0.5 ? 'left' : 'right';
      const freeText = {
        id: uid(),
        page: pageNum,
        text: 'Idea clave',
        side,
        x: side === 'left' ? NOTE_X : 1 - NOTE_X,
        y: Number(Math.min(0.96, Math.max(0.04, ny)).toFixed(4)),
        angle: NOTE_ANGLE,
        fontSize: 13,
        color: '#0369a1'
      };

      state.annotations.freeTexts.push(freeText);
      state.selectedFreeTextId = freeText.id;
      state.newFreeTextId = freeText.id;
      saveAnnotationsToStorage();

      const layer = viewport.querySelector(`.annotationLayer[data-page="${pageNum}"]`);
      if (layer) {
        renderPageAnnotations(pageNum, layer);
        const box = layer.querySelector(`.free-text-box[data-id="${freeText.id}"] .free-text-content`);
        if (box) {
          box.focus();
          document.execCommand('selectAll', false, null);
        }
      }
      showToast('Nota vertical insertada en el margen');
    }

    /* ============================================================================
       EXPORTACIÓN PARA INTELIGENCIA ARTIFICIAL (JSON & TXT)
       ============================================================================ */
    function buildStructuredAiData() {
      const records = [];

      for (const hl of state.annotations.highlights) {
        records.push({
          documento: state.fileName,
          pagina: hl.page,
          tipo: 'Subrayado',
          texto_seleccionado: hl.text,
          color: hl.colorName,
          comentario: null,
          posicion: {
            x: hl.rects[0]?.x ?? 0,
            y: hl.rects[0]?.y ?? 0
          }
        });
      }

      for (const cm of state.annotations.comments) {
        records.push({
          documento: state.fileName,
          pagina: cm.page,
          tipo: 'Comentario',
          texto_seleccionado: cm.text,
          color: 'Azul nota',
          comentario: cm.comment,
          posicion: { x: cm.x, y: cm.y }
        });
      }

      for (const ft of state.annotations.freeTexts) {
        records.push({
          documento: state.fileName,
          pagina: ft.page,
          tipo: 'Texto libre',
          texto_seleccionado: null,
          color: 'Marginal',
          comentario: ft.text,
          posicion: { x: ft.x, y: ft.y, rotacion_grados: ft.angle }
        });
      }

      records.sort((a, b) => a.pagina - b.pagina || a.posicion.y - b.posicion.y);
      return records;
    }

    function exportForAiJson() {
      if (!state.pdfDoc) return showToast('Carga un documento primero');
      const payload = {
        documento: state.fileName,
        tiempo_lectura_segundos: Math.floor(state.readingTimeSec),
        tiempo_lectura_legible: formatDuration(state.readingTimeSec),
        comentario_general: getBookNote(state.docFingerprint || state.fileName) || null,
        fecha_exportacion: new Date().toISOString(),
        total_anotaciones:
          state.annotations.highlights.length +
          state.annotations.comments.length +
          state.annotations.freeTexts.length,
        anotaciones: buildStructuredAiData(),
        respaldo_interno: state.annotations
      };
      const baseName = state.fileName.replace(/\.(pdf|epub)$/i, '');
      triggerDownload(
        new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
        `${baseName}-anotaciones-ia.json`
      );
      showToast('Exportado JSON para IA y respaldo');
    }

    function exportForAiTxt() {
      if (!state.pdfDoc) return showToast('Carga un documento primero');
      const records = buildStructuredAiData();
      const lines = [
        `DOCUMENTO: ${state.fileName}`,
        `TIEMPO DE LECTURA: ${formatDuration(state.readingTimeSec)}`,
        `TOTAL DE ANOTACIONES: ${records.length}`,
        `COMENTARIO GENERAL: ${getBookNote(state.docFingerprint || state.fileName) || '(sin comentario)'}`,
        `====================================================================`,
        ''
      ];

      records.forEach((rec, i) => {
        lines.push(`[#${i + 1}] Página: ${rec.pagina} | Tipo: ${rec.tipo} | Color: ${rec.color} | Posición: (${rec.posicion.x}, ${rec.posicion.y})`);
        if (rec.texto_seleccionado) {
          lines.push(`Texto seleccionado: "${rec.texto_seleccionado}"`);
        }
        if (rec.comentario) {
          lines.push(`Contenido / Comentario: ${rec.comentario}`);
        }
        lines.push('--------------------------------------------------------------------');
      });

      const baseName = state.fileName.replace(/\.(pdf|epub)$/i, '');
      triggerDownload(
        new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' }),
        `${baseName}-anotaciones-ia.txt`
      );
      showToast('Exportado TXT estructurado para IA');
    }

    function triggerDownload(blob, filename) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    }

    let pdfPlace = null;

    function samePlace(a, el) {
      return a && a.doc === state.pdfDoc && Math.abs(el.scrollLeft - a.left) < 3 && Math.abs(el.scrollTop - a.top) < 3;
    }
    /* ============================================================================
       BIBLIOTECA PERSISTENTE (IndexedDB) + ESTADÍSTICAS
       ============================================================================ */
    const LIB = { db: null };

    function libOpen() {
      return new Promise((resolve, reject) => {
        if (LIB.db) return resolve(LIB.db);
        if (!window.indexedDB) return reject(new Error('IndexedDB no disponible'));
        const req = indexedDB.open('visor_biblioteca', 1);
        req.onupgradeneeded = () => {
          const d = req.result;
          d.createObjectStore('meta', { keyPath: 'id' });
          d.createObjectStore('files');
        };
        req.onsuccess = () => { LIB.db = req.result; resolve(LIB.db); };
        req.onerror = () => reject(req.error);
      });
    }

    async function libRead(store, fn) {
      const db = await libOpen();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(store, 'readonly');
        const r = fn(tx.objectStore(store));
        tx.oncomplete = () => resolve(r.result);
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    }

    async function libSave(meta, data) {
      const db = await libOpen();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['meta', 'files'], 'readwrite');
        tx.objectStore('meta').put(meta);
        if (data) tx.objectStore('files').put(data, meta.id);
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    }

    async function libDelete(id) {
      const db = await libOpen();
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['meta', 'files'], 'readwrite');
        tx.objectStore('meta').delete(id);
        tx.objectStore('files').delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = tx.onabort = () => reject(tx.error);
      });
    }

    function libIdFor(name, size) { return `${name}__${size}`; }

    async function makePdfThumb() {
      const page = await state.pdfDoc.getPage(1);
      const base = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: 240 / base.width });
      const c = document.createElement('canvas');
      c.width = Math.floor(vp.width);
      c.height = Math.floor(vp.height);
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      return c.toDataURL('image/jpeg', 0.72);
    }

    function makeEpubThumb(title) {
      const c = document.createElement('canvas');
      c.width = 240; c.height = 320;
      const ctx = c.getContext('2d');
      const g = ctx.createLinearGradient(0, 0, 240, 320);
      g.addColorStop(0, '#1e3a5f'); g.addColorStop(1, '#0f172a');
      ctx.fillStyle = g; ctx.fillRect(0, 0, 240, 320);
      ctx.fillStyle = '#38bdf8'; ctx.font = 'bold 22px sans-serif'; ctx.textAlign = 'center';
      ctx.fillText('EPUB', 120, 60);
      ctx.fillStyle = '#e5e7eb'; ctx.font = '18px Georgia, serif';
      const words = title.replace(/\.epub$/i, '').split(/\s+/);
      let line = '', y = 130, lines = 0;
      for (const w of words) {
        const test = line ? line + ' ' + w : w;
        if (ctx.measureText(test).width > 200 && line) {
          ctx.fillText(line, 120, y); y += 26; line = w; lines++;
          if (lines >= 5) break;
        } else line = test;
      }
      if (lines < 5 && line) ctx.fillText(line, 120, y);
      return c.toDataURL('image/jpeg', 0.8);
    }

    async function saveCurrentToLibrary(buffer, file) {
      try {
        const isEpub = state.docType === 'epub';
        const thumb = isEpub ? makeEpubThumb(file.name) : await makePdfThumb();
        const prevMeta = await libRead('meta', s => s.get(libIdFor(file.name, file.size))).catch(() => null);
        const fp = state.docFingerprint;
        await libSave({
          fp,
          note: getBookNote(fp) || undefined,
          id: libIdFor(file.name, file.size),
          name: file.name,
          type: isEpub ? 'epub' : 'pdf',
          size: file.size,
          numPages: state.numPages,
          lastPage: state.currentPage,
          lastFrac: isEpub ? (state.epubFrac || 0) : undefined,
          totalWords: isEpub ? state.epubTotalWords : undefined,
          readingTimeSec: Math.floor(state.readingTimeSec),
          folderId: prevMeta ? (prevMeta.folderId || null) : (localStorage.getItem('visor_lib_folder') || null),
          thumb,
          lastOpened: Date.now()
        }, buffer);
        if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
      } catch (e) {
        console.warn('No se pudo guardar en la biblioteca:', e);
        showToast('No se pudo guardar en la biblioteca (¿poco espacio?)');
      }
    }

    async function openFromLibrary(id) {
      try {
        const [meta, data] = await Promise.all([
          libRead('meta', s => s.get(id)),
          libRead('files', s => s.get(id))
        ]);
        if (!meta || !data) { showToast(`No se encontró el archivo guardado (registro: ${meta ? 'sí' : 'no'}, archivo: ${data ? 'sí' : 'no'})`); return; }
        const metaKind = meta.type === 'epub' ? 'epub' : 'pdf';
        if (metaKind !== VIEWER_KIND) { location.replace(SIBLING[metaKind] + location.search); return; }
        showToast('Abriendo ' + meta.name + '…');
        const buf = data.slice(0);
        const isNew = !meta.thumb; // recién agregado desde la biblioteca
        if (meta.type === 'epub') await loadEpubFromArrayBuffer(buf, meta.name);
        else await loadPdfFromArrayBuffer(buf, meta.name);
        if (!state.pdfDoc) { if (isNew) await libDelete(id); return; }
        state.libraryId = id;
        // Sincronizar tiempo previo guardado en meta si fuera mayor que localStorage
        if (meta.readingTimeSec && meta.readingTimeSec > state.readingTimeSec) {
          state.readingTimeSec = meta.readingTimeSec;
        }
        meta.lastOpened = Date.now();
        meta.fp = state.docFingerprint;
        if (isNew) {
          meta.thumb = meta.type === 'epub' ? makeEpubThumb(meta.name) : await makePdfThumb();
          meta.numPages = state.numPages;
          meta.lastPage = state.currentPage;
          if (meta.type === 'epub') meta.totalWords = state.epubTotalWords;
          meta.note = getBookNote(meta.fp) || undefined;
        }
        if (meta.type !== 'epub' && state.pageCum) meta.pageCum = state.pageCum;
        await libSave(meta, null);
      } catch (e) {
        console.error(e);
        showToast('Error al abrir desde la biblioteca');
      }
    }


    document.getElementById('btn-home').addEventListener('click', () => {
      saveBookTimeNow();
      saveReadingNow();
      setTimeout(() => { location.href = BIBLIOTECA; }, 150); // da tiempo a guardar el progreso
    });

    function handleFileSelection(file) {
      if (!file) return;
      const nameLower = file.name.toLowerCase();
      const isPdf = file.type === 'application/pdf' || nameLower.endsWith('.pdf');
      const isEpub = file.type === 'application/epub+zip' || nameLower.endsWith('.epub');
      const fileKind = isEpub ? 'epub' : 'pdf';
      if (!isPdf && !isEpub) {
        showToast('Selecciona un archivo PDF o EPUB válido');
        return;
      }
      if (fileKind !== VIEWER_KIND) {
        showToast(fileKind === 'epub' ? 'Este es un EPUB: ábrelo en el visor de EPUB' : 'Este es un PDF: ábrelo en el visor de PDF');
        return;
      }
      const reader = new FileReader();
      reader.onload = async (ev) => {
        const buffer = ev.target.result;
        const backup = buffer.slice(0);
        const before = state.pdfDoc;
        if (isEpub) await loadEpubFromArrayBuffer(buffer, file.name);
        else await loadPdfFromArrayBuffer(buffer, file.name);
        if (state.pdfDoc && state.pdfDoc !== before) {
          state.libraryId = libIdFor(file.name, file.size);
          await saveCurrentToLibrary(backup, file);
          history.replaceState(null, '', '?' + new URLSearchParams({ id: state.libraryId }));
        }
      };
      reader.readAsArrayBuffer(file);
    }

    document.getElementById('file-input').addEventListener('change', (e) => handleFileSelection(e.target.files[0]));

    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      if (e.dataTransfer.files && e.dataTransfer.files[0]) {
        handleFileSelection(e.dataTransfer.files[0]);
      }
    });

    const wheelZoom = { factor: 1, raf: 0, x: 0, y: 0 };
    viewport.addEventListener('wheel', (e) => {
      if (!state.pdfDoc) return;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        wheelZoom.factor *= e.deltaY < 0 ? 1.08 : 1 / 1.08;
        wheelZoom.x = e.clientX;
        wheelZoom.y = e.clientY;
        if (!wheelZoom.raf) {
          wheelZoom.raf = requestAnimationFrame(() => {
            const f = wheelZoom.factor;
            wheelZoom.factor = 1;
            wheelZoom.raf = 0;
            setZoom(state.scale * f, wheelZoom.x, wheelZoom.y);
          });
        }
        return;
      }
      if (state.scale > state.minScale + 0.005) {
        e.preventDefault();
        viewport.scrollLeft += e.deltaX;
        viewport.scrollTop += e.deltaY;
        return;
      }
      if ((state.layoutMode === 'horizontal' || state.layoutMode === 'spread') && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        viewport.scrollLeft += e.deltaY;
      }
    }, { passive: false });

    let resizeTimeout = null;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimeout);
      resizeTimeout = setTimeout(() => {
        if (!state.pdfDoc) return;
        // al cambiar el tamaño (o girar la tableta) se usa el último lugar registrado
        const place = state.epubReflow ? null : (pdfPlace && pdfPlace.doc === state.pdfDoc ? pdfPlace : capturePdfPlace());
        computeControlledZoomLimits(false);
        rebuildAllPagesPreservingScroll();
        restorePdfPlace(place);
      }, 180);
    });

    const lastMouse = { x: window.innerWidth / 2, y: window.innerHeight / 2 };
    let lastPageHover = null;
    window.addEventListener('mousemove', (e) => {
      lastMouse.x = e.clientX;
      lastMouse.y = e.clientY;
      const w = e.target && e.target.closest ? e.target.closest('.pdf-page-wrapper') : null;
      if (w) {
        const r = w.getBoundingClientRect();
        lastPageHover = {
          page: Number(w.dataset.page),
          nx: (e.clientX - r.left) / r.width,
          ny: (e.clientY - r.top) / r.height
        };
      }
    }, { passive: true });

    let mouseDownPt = null;
    viewport.addEventListener('mousedown', (e) => {
      if (e.button === 0 && !isUserTyping() && !e.target.closest('.free-text-box,.comment-pin,.highlight-rect')) {
        mouseDownPt = { x: e.clientX, y: e.clientY };
      }
    });
    window.addEventListener('mousemove', (e) => {
      if (mouseDownPt && Math.hypot(e.clientX - mouseDownPt.x, e.clientY - mouseDownPt.y) > 4) {
        document.body.classList.add('sel-dragging');
      }
    }, { passive: true });
    window.addEventListener('mouseup', () => {
      mouseDownPt = null;
      document.body.classList.remove('sel-dragging');
    });

    function jumpPage(delta) {
      if (!state.pdfDoc) return;
      const target = Math.min(state.numPages, Math.max(1, state.currentPage + delta));
      const el = viewport.querySelector(`.pdf-page-wrapper[data-page="${target}"]`);
      if (!el) return;
      if (state.layoutMode === 'vertical') {
        viewport.scrollTo({ top: el.offsetTop - 24, behavior: 'smooth' });
      } else {
        viewport.scrollTo({ left: el.offsetLeft - 48, behavior: 'smooth' });
      }
    }

    function stepView(dir) {
      if (state.epubReflow) { stepEpub(dir); return; }
      const step = state.layoutMode === 'spread' ? 2 : 1;
      jumpPage(dir * step);
    }

    /* ============================================================================
       ATAJOS DE TECLADO GLOBALES
       ============================================================================ */
    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        exportAnnotatedPdf();
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'g') {
        if (state.pdfDoc) {
          e.preventDefault();
          toggleGotoPopup();
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'o') {
        if (state.pdfDoc || notesModal.classList.contains('open')) {
          e.preventDefault();
          toggleNotesPopup();
        }
        return;
      }

      if (notesModal.classList.contains('open')) {
        if (e.key === 'Escape') { e.preventDefault(); closeNotesPopup(); }
        else if (!isUserTyping() && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
          e.preventDefault();
          stepNotesTab(e.key === 'ArrowRight' ? 1 : -1);
        }
        return;
      }

      if (gotoPopup.classList.contains('open')) {
        if (e.key === 'Escape') {
          e.preventDefault();
          closeGotoPopup();
        }
        return;
      }

      if (e.key === 'Escape') {
        closeCommentModal();
        exportModal.classList.add('hidden');
        exportModal.classList.remove('flex');
        commentTooltip.style.display = 'none';
        if (state.selectedFreeTextId) {
          state.selectedFreeTextId = null;
          viewport.querySelectorAll('.free-text-box').forEach(b => b.classList.remove('selected'));
        }
        return;
      }

      if (isUserTyping()) return;

      if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        if (!state.pdfDoc) return;
        e.preventDefault();
        jumpPage(e.key === 'ArrowRight' ? 1 : -1);
        return;
      }

      if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'PageUp' || e.key === 'PageDown')) {
        if (!state.pdfDoc) return;
        e.preventDefault();
        jumpPage(e.key === 'PageDown' ? 2 : -2);
        return;
      }

      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        const lk = e.key.toLowerCase();
        if (lk === 's') {
          if (!state.pdfDoc || state.epubReflow) return;
          e.preventDefault();
          setZoom(state.scale + state.fitScale * 0.1, lastMouse.x, lastMouse.y);
          return;
        }
        if (lk === 'a') {
          if (!state.pdfDoc || state.epubReflow) return;
          e.preventDefault();
          setZoom(state.scale - state.fitScale * 0.1, lastMouse.x, lastMouse.y);
          return;
        }
      }

      if (e.key >= '1' && e.key <= '5' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) {
          e.preventDefault();
          applyHighlight(e.key);
        }
        return;
      }

      if (e.key === '0' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) {
          e.preventDefault();
          openCommentModalForSelection();
        }
        return;
      }

      if (e.key === '9' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        insertFreeTextOnCurrentPage();
        return;
      }

      if ((e.key === '+' || e.key === '=') && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        setZoom(state.scale + state.fitScale * 0.1);
      } else if (e.key === '-' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        setZoom(state.scale - state.fitScale * 0.1);
      }
    });

    /* ============================================================================
       DESHACER / REHACER ANOTACIONES (Ctrl + Z / Ctrl + Y)
       ============================================================================ */
    const undoStack = { list: [], index: -1 };

    function cloneAnnotations() {
      return JSON.parse(JSON.stringify(state.annotations));
    }

    function undoReset() {
      undoStack.list = [cloneAnnotations()];
      undoStack.index = 0;
    }

    function undoRecord() {
      if (undoStack.index < 0) { undoReset(); return; }
      const snap = cloneAnnotations();
      if (JSON.stringify(snap) === JSON.stringify(undoStack.list[undoStack.index])) return;
      undoStack.list.splice(undoStack.index + 1);
      undoStack.list.push(snap);
      if (undoStack.list.length > 60) undoStack.list.shift();
      undoStack.index = undoStack.list.length - 1;
    }

    function applyUndoStep(delta) {
      if (!state.pdfDoc) return;
      const next = undoStack.index + delta;
      if (next < 0 || next >= undoStack.list.length) {
        showToast(delta < 0 ? 'Nada que deshacer' : 'Nada que rehacer');
        return;
      }
      undoStack.index = next;
      state.annotations = JSON.parse(JSON.stringify(undoStack.list[next]));
      state.selectedFreeTextId = null;
      commentTooltip.style.display = 'none';
      try { localStorage.setItem(getStorageKey(), JSON.stringify(state.annotations)); } catch (_) {}
      if (state.epubReflow) {
        renderEpubAnnotations();
      } else {
        viewport.querySelectorAll('.annotationLayer').forEach(layer => {
          renderPageAnnotations(Number(layer.dataset.page), layer);
        });
      }
      showToast(delta < 0 ? 'Deshecho' : 'Rehecho');
    }

    window.addEventListener('keydown', (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k !== 'z' && k !== 'y') return;
      if (isUserTyping()) return;
      if (commentModal.classList.contains('flex') || exportModal.classList.contains('flex')) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (k === 'y' || e.shiftKey) applyUndoStep(1);
      else applyUndoStep(-1);
    }, true);

    /* ============================================================================
       TAMAÑO DE INTERFAZ Y DESLIZAR EN PANTALLA TÁCTIL
       ============================================================================ */
    const UI_SCALES = [1, 1.25, 1.5];
    const UI_NAMES = ['Normal', 'Grande', 'Extra grande'];
    let uiScaleIdx = 1;

    function applyUiScale(idx, notify) {
      uiScaleIdx = idx;
      document.documentElement.style.setProperty('--ui-zoom', UI_SCALES[idx]);
      try { localStorage.setItem('visor_ui_zoom', idx); } catch (_) {}
      if (typeof syncHudWidth === 'function') syncHudWidth();
      if (notify) showToast('Interfaz: ' + UI_NAMES[idx]);
    }

    (function () {
      try {
        const saved = localStorage.getItem('visor_ui_zoom');
        if (saved !== null && UI_SCALES[Number(saved)]) uiScaleIdx = Number(saved);
      } catch (_) {}
      applyUiScale(uiScaleIdx, false);
    })();

    document.getElementById('btn-ui-size').addEventListener('click', () => {
      applyUiScale((uiScaleIdx + 1) % UI_SCALES.length, true);
    });

    (function () {
      let sx = 0, sy = 0, st = 0, ok = false;
      const shouldIgnore = (t) =>
        isUserTyping() || t.closest('#top-hud, #comment-tooltip, .free-text-box, .comment-pin') ||
        commentModal.classList.contains('flex') || exportModal.classList.contains('flex');

      viewport.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1 || shouldIgnore(e.target)) { ok = false; return; }
        sx = e.touches[0].clientX;
        sy = e.touches[0].clientY;
        st = Date.now();
        ok = true;
      }, { passive: true });

      viewport.addEventListener('touchmove', (e) => {
        if (e.touches.length > 1) ok = false;
      }, { passive: true });

      viewport.addEventListener('touchend', (e) => {
        if (!ok || !state.pdfDoc || e.changedTouches.length !== 1) return;
        ok = false;
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed) return;
        if (state.scale > state.minScale + 0.02) return;
        if (Date.now() - st > 650) return;

        const dx = e.changedTouches[0].clientX - sx;
        const dy = e.changedTouches[0].clientY - sy;
        const horiz = state.layoutMode !== 'vertical';
        const main = horiz ? dx : dy;
        const cross = horiz ? dy : dx;

        if (Math.abs(main) > 55 && Math.abs(main) > Math.abs(cross) * 1.6) {
          stepView(main < 0 ? 1 : -1);
        }
      }, { passive: true });
    })();

    /* ============================================================================
       MARCADOR DE PROGRESO (BARRA EN EL BORDE IZQUIERDO)
       ============================================================================ */
    const progressMarker = document.getElementById('progress-marker');

    function updateProgressMarker() {
      if (!state.pdfDoc) {
        progressMarker.style.display = 'none';
        return;
      }
      const p = state.epubReflow
        ? Math.min(1, Math.max(0, state.epubFrac || 0))
        : (state.numPages <= 1 ? 1 : (state.currentPage - 1) / (state.numPages - 1));
      const travel = Math.max(0, window.innerHeight - progressMarker.offsetHeight);
      progressMarker.style.display = 'block';
      progressMarker.style.backgroundColor = `hsl(${Math.round(p * 120)}, 85%, 52%)`;
      progressMarker.style.transform = `translateY(${Math.round(p * travel)}px)`;
    }

    let progressRaf = 0;
    function scheduleProgress() {
      if (progressRaf) return;
      progressRaf = requestAnimationFrame(() => {
        progressRaf = 0;
        updateProgressMarker();
      });
    }

    window.addEventListener('resize', scheduleProgress);

    /* ============================================================================
       VENTANA DE SUBRAYADOS Y COMENTARIOS (Ctrl + O)
       ============================================================================ */
    const notesModal = document.getElementById('notes-popup');
    const npTabs = document.getElementById('np-tabs');
    const npList = document.getElementById('np-list');
    const npDoc = document.getElementById('np-doc');
    const npNote = document.getElementById('np-note');
    let npTab = 'all';
    let npScope = null;
    let npCache = null;

    function getBookNote(fp) {
      if (!fp) return '';
      try { return localStorage.getItem('visor_book_note_' + fp) || ''; } catch (_) { return ''; }
    }

    function syncNoteToLibrary(libId, fp) {
      const note = getBookNote(fp);
      libRead('meta', s => libId ? s.get(libId) : s.getAll()).then(res => {
        const list = libId ? (res ? [res] : []) : (res || []).filter(m => m.fp === fp || m.name === fp);
        list.forEach(m => {
          if (note) m.note = note; else delete m.note;
          libSave(m, null);
        });
      }).catch(() => {});
    }

    let npNoteTimer = null;
    npNote.addEventListener('input', () => {
      if (!npScope) return;
      const v = npNote.value;
      try {
        if (v.trim()) localStorage.setItem('visor_book_note_' + npScope.fp, v);
        else localStorage.removeItem('visor_book_note_' + npScope.fp);
      } catch (_) {}
      clearTimeout(npNoteTimer);
      npNoteTimer = setTimeout(() => {
        syncNoteToLibrary(npScope.libId, npScope.fp);
      }, 280);
    });

    function getNotesCatalog() {
      const a = npCache || state.annotations;
      const cats = [
        { id: 'all', name: 'Todo', color: '#38bdf8' },
        { id: 'comments', name: 'Comentarios', color: '#38bdf8' }
      ];
      Object.entries(HIGHLIGHT_PALETTE).forEach(([k, p]) => {
        cats.push({ id: 'c' + k, name: p.name, color: p.hex });
      });
      if ((a.freeTexts || []).length) cats.push({ id: 'free', name: 'Margen', color: '#a78bfa' });
      return cats;
    }

    function filterNotes(catId) {
      const a = npCache || state.annotations;
      const cmByHl = new Map();
      (a.comments || []).forEach(c => { if (c.hlId) cmByHl.set(c.hlId, c); });
      const items = [];

      if (catId === 'all' || catId === 'comments') {
        (a.comments || []).forEach(c => {
          const hl = c.hlId ? (a.highlights || []).find(h => h.id === c.hlId) : null;
          items.push({ kind: 'cm', id: c.id, page: c.page || 1, y: c.y || 0,
            color: hl ? hl.colorHex : '#38bdf8', quote: c.text, note: c.comment, obj: c });
        });
      }
      (a.highlights || []).forEach(h => {
        if (catId !== 'all' && catId !== 'c' + h.colorKey) return;
        const linked = cmByHl.get(h.id);
        if (catId === 'all' && linked) return;
        items.push({ kind: 'hl', id: h.id, page: h.page || 1, y: (h.rects && h.rects[0]?.y) || 0,
          color: h.colorHex, quote: h.text, note: linked ? linked.comment : '', obj: h });
      });
      if (catId === 'all' || catId === 'free') {
        (a.freeTexts || []).forEach(f => {
          items.push({ kind: 'ft', id: f.id, page: f.page || 1, y: f.y || 0,
            color: '#a78bfa', quote: '', note: f.text, obj: f });
        });
      }
      items.sort((x, y) => x.page - y.page || x.y - y.y);
      return items;
    }

    function renderNotesModal() {
      const cats = getNotesCatalog();
      if (!cats.some(c => c.id === npTab)) npTab = 'all';

      npTabs.innerHTML = '';
      cats.forEach(c => {
        const count = filterNotes(c.id).length;
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'np-tab' + (c.id === npTab ? ' on' : '');
        b.style.setProperty('--c', c.color);
        b.innerHTML = `<i style="background:${c.color}"></i><span>${c.name}</span><b>${count}</b>`;
        b.addEventListener('click', () => { npTab = c.id; renderNotesModal(); });
        npTabs.appendChild(b);
      });

      const items = filterNotes(npTab);
      const copyBtn = document.getElementById('np-copy');
      const copyAllBtn = document.getElementById('np-copy-all');
      const total = filterNotes('all').length;
      copyBtn.disabled = !items.length;
      copyBtn.style.opacity = items.length ? '' : '.4';
      const curCat = cats.find(c => c.id === npTab);
      copyBtn.textContent = npTab === 'all'
        ? `Copiar todo (${items.length})`
        : `Copiar "${curCat.name}" (${items.length})`;
      copyAllBtn.style.display = (npTab === 'all' || !total) ? 'none' : '';
      npList.innerHTML = '';
      if (!items.length) {
        const empty = document.createElement('div');
        empty.className = 'np-empty';
        empty.textContent = npTab === 'all'
          ? 'Todavía no hay subrayados ni comentarios en este documento.'
          : 'No hay elementos en esta categoría.';
        npList.appendChild(empty);
        return;
      }

      const locOf = (it) => {
        if (npScope && !npScope.inDoc) {
          return npScope.isEpub ? (it.page > 1 ? `Cap. ${it.page}` : 'EPUB') : `Pág. ${it.page}`;
        }
        return state.epubReflow ? (state.numPages > 1 ? `Cap. ${it.page}` : 'EPUB') : `Pág. ${it.page}`;
      };
      items.forEach(it => {
        const row = document.createElement('div');
        row.className = 'np-item';
        row.style.setProperty('--c', it.color);

        const pg = document.createElement('div');
        pg.className = 'np-page';
        pg.textContent = locOf(it);

        const body = document.createElement('div');
        body.className = 'np-body';
        if (it.quote) {
          const q = document.createElement('div');
          q.className = 'np-quote';
          q.textContent = `"${it.quote}"`;
          body.appendChild(q);
        }
        if (it.note) {
          const n = document.createElement('div');
          n.className = 'np-note';
          n.textContent = (it.quote ? '💬 ' : '') + it.note;
          body.appendChild(n);
        }

        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'np-del';
        del.title = 'Eliminar';
        del.textContent = '×';
        del.addEventListener('click', (e) => {
          e.stopPropagation();
          deleteNoteFromModal(it);
        });

        row.append(pg, body, del);
        row.addEventListener('click', () => jumpToNoteItem(it));
        npList.appendChild(row);
      });
    }

    function deleteNoteFromModal(it) {
      const store = npCache || state.annotations;
      if (it.kind === 'hl') store.highlights = store.highlights.filter(h => h.id !== it.id);
      else if (it.kind === 'cm') store.comments = store.comments.filter(c => c.id !== it.id);
      else store.freeTexts = store.freeTexts.filter(f => f.id !== it.id);

      if (npScope && !npScope.inDoc) {
        try { localStorage.setItem('immersive_pdf_annotations_' + npScope.fp, JSON.stringify(store)); } catch (_) {}
      } else {
        saveAnnotationsToStorage();
        if (state.epubReflow) renderEpubAnnotations();
        else {
          const layer = viewport.querySelector(`.annotationLayer[data-page="${it.page}"]`);
          if (layer) renderPageAnnotations(it.page, layer);
        }
      }
      renderNotesModal();
      showToast('Eliminado' + (npScope && npScope.inDoc ? ' (Ctrl+Z para deshacer)' : ''));
    }

    async function jumpToNoteItem(it) {
      closeNotesPopup();
      if (state.epubReflow) {
        const sel = it.kind === 'cm' ? `mark.ecm[data-cm-id="${it.id}"]` : `mark.ehl[data-hl-id="${it.id}"]`;
        let el = document.querySelector(sel);
        if (!el && it.kind === 'hl') {
          const cm = state.annotations.comments.find(c => c.hlId === it.id);
          if (cm) el = document.querySelector(`mark.ecm[data-cm-id="${cm.id}"]`);
        }
        if (el) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
          el.classList.add('flash');
          setTimeout(() => el.classList.remove('flash'), 1200);
          if (it.kind === 'cm') setTimeout(() => showCommentTooltip(it.obj, el), 350);
          return;
        }
        const ch = document.querySelectorAll('#epub-flow .epub-ch')[it.page - 1];
        if (ch) ch.scrollIntoView({ behavior: 'smooth', block: 'start', inline: 'start' });
        return;
      }

      const wrap = viewport.querySelector(`.pdf-page-wrapper[data-page="${it.page}"]`);
      if (!wrap) return;
      if (state.layoutMode === 'vertical') {
        viewport.scrollTo({ top: Math.max(0, wrap.offsetTop + it.y * wrap.offsetHeight - viewport.clientHeight * 0.35), behavior: 'smooth' });
      } else {
        viewport.scrollTo({ left: Math.max(0, wrap.offsetLeft - 48), behavior: 'smooth' });
      }
      if (it.kind === 'cm') {
        setTimeout(() => {
          const pin = wrap.querySelector('.comment-pin');
          if (pin) showCommentTooltip(it.obj, pin);
        }, 420);
      }
    }

    function openNotesModal(scope, data) {
      npScope = scope;
      npCache = data;
      npDoc.textContent = scope.name;
      npNote.value = getBookNote(scope.fp);
      notesModal.classList.add('open');
      renderNotesModal();
    }

    function closeNotesPopup() {
      notesModal.classList.remove('open');
      if (npScope) {
        clearTimeout(npNoteTimer);
        syncNoteToLibrary(npScope.libId, npScope.fp);
      }
      npScope = null;
      npCache = null;
    }

    function toggleNotesPopup() {
      if (notesModal.classList.contains('open')) { closeNotesPopup(); return; }
      if (!state.pdfDoc) return;
      openNotesModal({
        inDoc: true,
        libId: state.libraryId || null,
        fp: state.docFingerprint || state.fileName,
        name: state.fileName,
        isEpub: state.docType === 'epub'
      }, null);
    }


    function stepNotesTab(dir) {
      const cats = getNotesCatalog();
      const i = cats.findIndex(c => c.id === npTab);
      npTab = cats[(i + dir + cats.length) % cats.length].id;
      renderNotesModal();
    }

    function formatNotesForCopy(catId) {
      const locOf = (it) => {
        if (npScope && !npScope.inDoc) {
          return npScope.isEpub ? (it.page > 1 ? `Cap. ${it.page}` : 'EPUB') : `Pág. ${it.page}`;
        }
        return state.epubReflow ? (state.numPages > 1 ? `Cap. ${it.page}` : 'EPUB') : `Pág. ${it.page}`;
      };
      const fmtItem = (it) => {
        const lines = [`[${locOf(it)}]`];
        if (it.quote) lines.push(`"${it.quote}"`);
        if (it.note) lines.push((it.quote ? 'Comentario: ' : '') + it.note);
        return lines.join('\n');
      };

      const docName = (npScope && npScope.name) || state.fileName;
      const gNote = npNote.value.trim();
      const head = [`Documento: ${docName}`];
      if (gNote) head.push(`Comentario general:\n${gNote}`);

      if (catId !== 'all') {
        const items = filterNotes(catId);
        if (!items.length) return '';
        const cat = getNotesCatalog().find(c => c.id === catId);
        return [...head, `Categoría: ${cat.name} (${items.length})`, '', items.map(fmtItem).join('\n\n')].join('\n');
      }

      const sections = [];
      getNotesCatalog().filter(c => c.id !== 'all').forEach(c => {
        const items = filterNotes(c.id);
        if (!items.length) return;
        sections.push(`=== ${c.name.toUpperCase()} (${items.length}) ===\n\n` + items.map(fmtItem).join('\n\n'));
      });
      if (!sections.length && !gNote) return '';
      return [...head, '', sections.join('\n\n\n')].join('\n').trim();
    }

    async function copyNotes(catId) {
      const text = formatNotesForCopy(catId);
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
      } catch (_) {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
      }
      showToast('Copiado al portapapeles');
    }

    document.getElementById('np-close').addEventListener('click', closeNotesPopup);
    document.getElementById('np-copy').addEventListener('click', () => copyNotes(npTab));
    document.getElementById('np-copy-all').addEventListener('click', () => copyNotes('all'));
    notesModal.addEventListener('click', (e) => { if (e.target === notesModal) closeNotesPopup(); });

    /* ============================================================================
       IR A UNA PÁGINA O BUSCAR TEXTO EN EL DOCUMENTO (clic en el indicador o Ctrl+G)
       ============================================================================ */
    const gotoPopup = document.getElementById('goto-popup');
    const gotoInput = document.getElementById('goto-input');
    const gotoResults = document.getElementById('goto-results');
    const pageTextCache = new Map();
    let searchRunId = 0;

    function openGotoPopup() {
      if (!state.pdfDoc) return;
      gotoPopup.classList.add('open');
      gotoInput.value = '';
      gotoResults.innerHTML = '';
      gotoInput.focus();
    }

    function closeGotoPopup() {
      gotoPopup.classList.remove('open');
      searchRunId++;
    }

    function toggleGotoPopup() {
      if (gotoPopup.classList.contains('open')) closeGotoPopup();
      else openGotoPopup();
    }

    function goToPageNumber(num) {
      const n = Math.round(Number(num));
      if (!n || n < 1 || n > state.numPages) {
        showToast(`Página fuera de rango (1–${state.numPages})`);
        return;
      }
      closeGotoPopup();
      if (state.epubReflow) {
        const ch = document.querySelectorAll('#epub-flow .epub-ch')[n - 1];
        if (ch) {
          ch.scrollIntoView({ behavior: 'smooth', block: 'start', inline: 'start' });
          state.currentPage = n;
          updatePageIndicator();
        }
        return;
      }
      const el = viewport.querySelector(`.pdf-page-wrapper[data-page="${n}"]`);
      if (!el) return;
      if (state.layoutMode === 'vertical') {
        viewport.scrollTo({ top: el.offsetTop - 24, behavior: 'smooth' });
      } else {
        viewport.scrollTo({ left: el.offsetLeft - 48, behavior: 'smooth' });
      }
    }

    function normText(s) {
      return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    }

    async function getPagePlainText(pageNum) {
      const key = `${state.docFingerprint || state.fileName}_${pageNum}`;
      if (pageTextCache.has(key)) return pageTextCache.get(key);
      let text = '';
      if (state.epubReflow) {
        const ch = document.querySelectorAll('#epub-flow .epub-ch')[pageNum - 1];
        text = ch ? (ch.textContent || '').replace(/\s+/g, ' ').trim() : '';
      } else if (state.docType === 'epub') {
        const div = document.createElement('div');
        div.innerHTML = state.epubPages[pageNum - 1] || '';
        text = (div.textContent || '').replace(/\s+/g, ' ').trim();
      } else {
        const page = await state.pdfDoc.getPage(pageNum);
        const content = await page.getTextContent();
        text = content.items.map(it => it.str).join(' ').replace(/\s+/g, ' ').trim();
      }
      pageTextCache.set(key, text);
      return text;
    }

    async function searchInDocument(query) {
      const q = normText(query.trim());
      if (!q) return;
      const runId = ++searchRunId;
      gotoResults.innerHTML = '<div class="gp-status">Buscando…</div>';
      let hits = 0;

      for (let p = 1; p <= state.numPages; p++) {
        if (runId !== searchRunId) return;
        const text = await getPagePlainText(p);
        const norm = normText(text);
        let idx = 0;
        while ((idx = norm.indexOf(q, idx)) !== -1) {
          if (hits === 0) gotoResults.innerHTML = '';
          hits++;
          const start = Math.max(0, idx - 34);
          const end = Math.min(text.length, idx + q.length + 52);
          const row = document.createElement('div');
          row.className = 'gp-hit';
          const b = document.createElement('b');
          b.textContent = (state.epubReflow ? 'Cap. ' : 'Pág. ') + p;
          const span = document.createElement('span');
          if (start > 0) span.append('…');
          span.append(text.slice(start, idx));
          const mark = document.createElement('mark');
          mark.textContent = text.slice(idx, idx + q.length);
          span.append(mark, text.slice(idx + q.length, end));
          if (end < text.length) span.append('…');
          row.append(b, span);
          const targetPage = p;
          row.addEventListener('click', () => goToPageNumber(targetPage));
          gotoResults.appendChild(row);
          if (hits >= 80) {
            const more = document.createElement('div');
            more.className = 'gp-status';
            more.textContent = 'Mostrando las primeras 80 coincidencias';
            gotoResults.appendChild(more);
            return;
          }
          idx += q.length;
        }
      }

      if (runId === searchRunId && hits === 0) {
        gotoResults.innerHTML = '<div class="gp-status">Sin coincidencias</div>';
      }
    }

    function submitGoto() {
      const raw = gotoInput.value.trim();
      if (!raw) return;
      if (/^\d+$/.test(raw)) {
        goToPageNumber(Number(raw));
      } else {
        searchInDocument(raw);
      }
    }

    pagePill.addEventListener('click', toggleGotoPopup);
    document.getElementById('goto-go').addEventListener('click', submitGoto);
    gotoInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submitGoto(); }
      else if (e.key === 'Escape') { e.preventDefault(); closeGotoPopup(); }
    });
    document.addEventListener('mousedown', (e) => {
      if (gotoPopup.classList.contains('open') && !gotoPopup.contains(e.target) && e.target !== pagePill) {
        closeGotoPopup();
      }
    });

    /* ============================================================================
       MEMORIA DE LECTURA (restaurar página, zoom y ajustes al volver a abrir)
       ============================================================================ */
    const THEMES_VALID = new Set(['white', 'coffee-parchment', 'paper-white', 'recycled', 'black']);
    const LAYOUTS_VALID = new Set(['horizontal', 'spread', 'vertical']);
    let saveReadingTimer = null;

    function readingKey() {
      const fp = state.docFingerprint || state.fileName;
      return fp ? 'visor_read_' + fp : null;
    }

    function readSavedReading() {
      const k = readingKey();
      if (!k) return null;
      try { return JSON.parse(localStorage.getItem(k) || 'null'); } catch (_) { return null; }
    }

    function saveReadingNow() {
      if (!state.pdfDoc || !state.readingReady) return;
      const k = readingKey();
      if (!k) return;

      const data = { theme: state.theme };
      if (state.epubReflow) {
        data.frac = state.epubFrac || 0;
        const place = currentEpubPlace();
        if (place) data.pos = place.offset;
        data.epubPrefs = epubPrefs;
      } else {
        data.page = state.currentPage;
        data.layout = state.layoutMode;
        data.crop = !!state.cropMargins;
        data.zoom = state.fitScale > 0 ? Number((state.scale / state.fitScale).toFixed(4)) : 1;
        data.sx = viewport.scrollLeft;
        data.sy = viewport.scrollTop;
      }
      try { localStorage.setItem(k, JSON.stringify(data)); } catch (_) {}

      if (state.libraryId) {
        libRead('meta', s => s.get(state.libraryId)).then(meta => {
          if (!meta) return;
          meta.lastPage = state.currentPage;
          meta.numPages = state.numPages;
          if (!state.epubReflow && state.pageCum) meta.pageCum = state.pageCum;
          meta.readingTimeSec = Math.floor(state.readingTimeSec);
          if (state.epubReflow) {
            meta.lastFrac = state.epubFrac || 0;
            meta.totalWords = state.epubTotalWords || meta.totalWords;
          }
          libSave(meta, null);
        }).catch(() => {});
      }
    }

    function scheduleSaveReading() {
      clearTimeout(saveReadingTimer);
      saveReadingTimer = setTimeout(saveReadingNow, 400);
    }

    function applyThemeSilent(theme) {
      if (!THEMES_VALID.has(theme)) return;
      state.theme = theme;
      document.body.setAttribute('data-theme', theme);
      document.querySelectorAll('[data-set-theme]').forEach(b => b.classList.toggle('active', b.dataset.setTheme === theme));
    }

    function restoreReading() {
      const saved = readSavedReading();
      if (!saved) { state.readingReady = true; return; }
      if (saved.theme) applyThemeSilent(saved.theme);

      if (state.epubReflow) {
        if (saved.epubPrefs) {
          epubPrefs = Object.assign({}, EPUB_DEFAULTS, saved.epubPrefs);
          syncEpubPanel();
          applyEpubPrefs(false);
        }
        const frac = Number(saved.frac) || 0;
        requestAnimationFrame(() => requestAnimationFrame(() => {
          if (frac > 0) {
            if (epubIsCols()) epubReader.scrollLeft = frac * Math.max(0, epubReader.scrollWidth - epubReader.clientWidth);
            else epubReader.scrollTop = frac * Math.max(0, epubReader.scrollHeight - epubReader.clientHeight);
          }
          if (Number.isInteger(saved.pos) && frac > 0) {
            restoreEpubPlace({ doc: state.pdfDoc, offset: saved.pos, dy: null });
          }
          updateEpubScroll();
          state.readingReady = true;
        }));
        return;
      }

      let rebuilt = false;
      if (saved.layout && LAYOUTS_VALID.has(saved.layout) && saved.layout !== state.layoutMode) {
        state.layoutMode = saved.layout;
        viewport.classList.remove('mode-horizontal', 'mode-spread', 'mode-vertical');
        viewport.classList.add('mode-' + saved.layout);
        document.getElementById('btn-mode-horizontal').classList.toggle('active', saved.layout === 'horizontal');
        document.getElementById('btn-mode-spread').classList.toggle('active', saved.layout === 'spread');
        document.getElementById('btn-mode-vertical').classList.toggle('active', saved.layout === 'vertical');
        rebuilt = true;
      }
      if (typeof saved.crop === 'boolean' && saved.crop !== state.cropMargins) {
        state.cropMargins = saved.crop;
        viewport.classList.toggle('crop-margins', saved.crop);
        document.getElementById('btn-crop-margins').classList.toggle('active', saved.crop);
        rebuilt = true;
      }
      computeControlledZoomLimits(true);
      const z = Number(saved.zoom);
      if (z > 1.005) {
        state.scale = Math.min(state.maxScale, Math.max(state.minScale, Number((state.fitScale * z).toFixed(3))));
        updateZoomLabel();
        rebuilt = true;
      }
      if (rebuilt) buildPagePlaceholders();

      const page = Math.min(state.numPages, Math.max(1, Number(saved.page) || 1));
      requestAnimationFrame(() => {
        if (z > 1.005 && (saved.sx || saved.sy)) {
          viewport.scrollLeft = Number(saved.sx) || 0;
          viewport.scrollTop = Number(saved.sy) || 0;
        } else if (page > 1) {
          const el = viewport.querySelector(`.pdf-page-wrapper[data-page="${page}"]`);
          if (el) {
            if (state.layoutMode === 'vertical') viewport.scrollTop = el.offsetTop - 24;
            else viewport.scrollLeft = el.offsetLeft - 48;
          }
        }
        renderVisiblePages();
        state.readingReady = true;
      });
    }

    viewport.addEventListener('scroll', scheduleSaveReading, { passive: true });
    window.addEventListener('pagehide', () => { saveBookTimeNow(); saveReadingNow(); });
    window.addEventListener('beforeunload', () => { saveBookTimeNow(); saveReadingNow(); });
    document.querySelectorAll('[data-set-theme]').forEach(b => b.addEventListener('click', scheduleSaveReading));

