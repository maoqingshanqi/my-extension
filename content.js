(() => {
  'use strict';

  const COOK_CLASS = 'cp-cook-mode';
  const DOCK_ID = 'cp-cook-dock';
  const STATUS_ID = 'cp-cook-status';
  const TOGGLE_BTN_ID = 'cp-cook-toggle-btn';
  const MIN_COOLDOWN_MS = 60 * 1000;
  const MIN_WORK_MS = 60 * 1000;
  const PREP_CARD_ID = 'cp-cook-prep-card';

  const PLAY_ICON_SVG =
    '<svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">' +
    '<path d="M5 3.5l12 6.5-12 6.5V3.5z"/>' +
    '</svg>';

  const STOP_ICON_SVG =
    '<svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">' +
    '<rect x="4" y="4" width="12" height="12" rx="2"/>' +
    '</svg>';

  // 状態管理
  const state = {
    active: false,
    paused: false,
    pauseReason: '',
    completed: false,
    initialScrollY: 0,
    ingredientsEl: null,
    stepsSectionEl: null,
    stepsListEl: null,
    stepItems: [],
    originalStepItems: [],
    hasStepImages: false,
    stepsWithImageEls: [],
    mediaLayoutEls: [],
    mediaRootEls: [],
    mediaWrapEls: [],
    mediaTextColEls: [],
    mediaNumColEls: [],
    stepImgEls: [],
    prepCardEl: null,
    hasPrepCard: false,
    stepCooldownsMs: [],
    stepDurationsMs: [],
    stepNotes: [],
    phase: 'cooldown', // 'cooldown' (準備時間) | 'work' (作業タイマー)
    ancestors: [],
    pageShiftEls: [],
    currentIndex: 0,
    stepElapsedMs: 0,
    stepStartTimestamp: 0,
    isScrollingTransition: false,
    rafId: null,
    scrollAnimId: null,
    resizeObserver: null,
    resizeTimer: null,
    lastUrl: location.href,
    domObserver: null,
  };

  /* -------------------------------------------------------
   * ユーティリティ：全角→半角正規化 / ISO8601 時間パース
   * ------------------------------------------------------- */
  function normalizeText(text) {
    return (text || '')
      .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
      .replace(/．/g, '.')
      .replace(/[〜～―ー－–—]/g, '~')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function parseIsoDurationMs(value) {
    if (typeof value !== 'string') return 0;
    const match = value.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i);
    if (!match) return 0;
    const days = Number(match[1] || 0);
    const hours = Number(match[2] || 0);
    const minutes = Number(match[3] || 0);
    const seconds = Number(match[4] || 0);
    return ((days * 24 + hours) * 60 + minutes) * 60 * 1000 + seconds * 1000;
  }

  function getRecipeJsonLdMeta() {
    const scripts = document.querySelectorAll('script[type="application/ld+json"]');
    for (const script of scripts) {
      try {
        const data = JSON.parse(script.textContent || '');
        const items = Array.isArray(data) ? data : (data['@graph'] || [data]);
        for (const item of items) {
          if (!item || typeof item !== 'object') continue;
          const type = item['@type'];
          const isRecipe = type === 'Recipe' || (Array.isArray(type) && type.includes('Recipe'));
          if (isRecipe) {
            return {
              totalMs: parseIsoDurationMs(item.totalTime),
              prepMs: parseIsoDurationMs(item.prepTime),
              cookMs: parseIsoDurationMs(item.cookTime),
            };
          }
        }
      } catch (_) {
        // 不正なJSON-LDは無視
      }
    }
    return { totalMs: 0, prepMs: 0, cookMs: 0 };
  }

  function getViewportMetrics() {
    const width = window.innerWidth || document.documentElement.clientWidth || 1024;
    const height = window.innerHeight || document.documentElement.clientHeight || 768;
    const isMobile = width < 768;
    // スマートフォンは1画面あたりの情報密度と操作距離を考慮して少し長めに待機
    const dwellMultiplier = isMobile ? 1.15 : width < 1200 ? 1.0 : 0.95;
    // スクロール遷移速度も画面高さに比例させて計算（一定速度にしない）
    const scrollPxPerSec = Math.max(180, Math.min(560, height * 0.45));
    return { width, height, isMobile, dwellMultiplier, scrollPxPerSec };
  }

  function formatClockSeconds(totalSec) {
    const clamped = Math.max(0, Math.floor(totalSec));
    const h = Math.floor(clamped / 3600);
    const m = Math.floor((clamped % 3600) / 60);
    const s = clamped % 60;
    if (h > 0) {
      return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    }
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  /* -------------------------------------------------------
   * レシピ要素の検出（Cookpadの構造変化にも耐える多段探索）
   * ------------------------------------------------------- */
  function getSearchRoot() {
    return (
      document.getElementById('main_contents') ||
      document.querySelector('main') ||
      document.getElementById('main') ||
      document.body
    );
  }

  function findHeadingContainer(root, regex) {
    const headings = root.querySelectorAll('h2, h3, h4');
    for (const h of headings) {
      const text = normalizeText(h.textContent);
      if (!regex.test(text)) continue;

      // 直近のsectionを優先
      const section = h.closest('section');
      if (section && section !== root && root.contains(section)) {
        return section;
      }

      // sectionがない場合は、リスト要素を含む最も小さい親コンテナを選ぶ
      let node = h.parentElement;
      while (node && node !== root && node !== document.body) {
        if (node.querySelector('ul, ol, li, [id^="step"]')) {
          return node;
        }
        node = node.parentElement;
      }
      if (h.parentElement && h.parentElement !== root) {
        return h.parentElement;
      }
    }
    return null;
  }

  function findIngredientsSection() {
    const root = getSearchRoot();
    if (!root) return null;

    const selectors = [
      'section#ingredients',
      '#ingredients',
      '[data-testid="ingredients"]',
      '#ingredients_list',
      '.ingredients-list',
    ];
    for (const sel of selectors) {
      const el = root.querySelector(sel) || document.querySelector(sel);
      if (el && el.textContent.trim().length > 0) {
        return el.closest('section') || el;
      }
    }

    const listEl = root.querySelector('.ingredient-list');
    if (listEl) {
      return listEl.closest('section') || listEl.parentElement || listEl;
    }

    return findHeadingContainer(root, /^材料(\s|（|\(|$)/);
  }

  function findStepsSection() {
    const root = getSearchRoot();
    if (!root) return null;

    const selectors = [
      'section#steps',
      '#steps',
      '[data-testid="steps"]',
      '#steps_list',
      'ol#steps',
    ];
    for (const sel of selectors) {
      const el = root.querySelector(sel) || document.querySelector(sel);
      if (el && el.textContent.trim().length > 0) {
        return el.closest('section') || el;
      }
    }

    return findHeadingContainer(root, /^(作り方|手順|レシピの手順)(\s|（|\(|$)/);
  }

  function isMeaningfulStepElement(el) {
    if (!el || !(el instanceof HTMLElement)) return false;
    if (['SCRIPT', 'STYLE', 'H1', 'H2', 'H3', 'H4'].includes(el.tagName)) return false;
    if (el.matches('.ad, [data-ad], [data-testid*="ad"], .advertisement')) return false;
    const text = normalizeText(el.textContent);
    const hasImg = Boolean(el.querySelector('img'));
    return text.length >= 2 || hasImg;
  }

  function findStepListAndItems(stepsSection) {
    if (!stepsSection) return { listEl: null, items: [] };

    // パターン1: step_ / step- ID や .step クラス
    const idSteps = Array.from(
      stepsSection.querySelectorAll('[id^="step_"], [id^="step-"], li.step')
    ).filter(isMeaningfulStepElement);
    if (idSteps.length >= 2) {
      return { listEl: idSteps[0].parentElement, items: idSteps };
    }

    // パターン2: 最も要素数の多い ol / ul（本文の手順リスト）
    const lists = Array.from(stepsSection.querySelectorAll('ol, ul'));
    let bestList = null;
    let bestItems = [];
    for (const list of lists) {
      const directLis = Array.from(list.children).filter(
        (child) => child.tagName === 'LI' && isMeaningfulStepElement(child)
      );
      if (directLis.length > bestItems.length) {
        bestList = list;
        bestItems = directLis;
      }
    }
    if (bestItems.length >= 1) {
      return { listEl: bestList, items: bestItems };
    }

    // パターン3: ステップセクション直下の有効な子要素群
    const fallbackChildren = Array.from(stepsSection.children).filter(isMeaningfulStepElement);
    if (fallbackChildren.length >= 1) {
      // ラッパー1個だけなら中を展開してみる
      if (fallbackChildren.length === 1) {
        const inner = Array.from(fallbackChildren[0].children).filter(isMeaningfulStepElement);
        if (inner.length >= 2) {
          return { listEl: fallbackChildren[0], items: inner };
        }
      }
      return { listEl: stepsSection, items: fallbackChildren };
    }

    return { listEl: null, items: [] };
  }

  function detectRecipeElements() {
    const ingredientsEl = findIngredientsSection();
    const stepsSectionEl = findStepsSection();
    if (!ingredientsEl || !stepsSectionEl) return null;
    if (ingredientsEl === stepsSectionEl) return null;

    const { listEl, items } = findStepListAndItems(stepsSectionEl);
    if (items.length === 0) return null;

    return { ingredientsEl, stepsSectionEl, stepsListEl: listEl, stepItems: items };
  }

  /* -------------------------------------------------------
   * 作業時間・複雑さに応じた可変待機時間の推定
   * ------------------------------------------------------- */
  function extractExplicitTimeMs(normalizedText) {
    let explicitMs = 0;
    let note = '';

    // 範囲表現（例: 3~5分）は追い付かない事態を防ぐため上限値を採用
    const hourRangeRe = /(\d+(?:\.\d+)?)\s*(?:~\s*(\d+(?:\.\d+)?))?\s*(?:時間|じかん)/g;
    let match;
    while ((match = hourRangeRe.exec(normalizedText)) !== null) {
      const value = Number(match[2] || match[1]);
      if (value > 0 && value <= 24) {
        explicitMs += value * 3600 * 1000;
        note = `${value}時間の工程`;
      }
    }

    if (/半時間/.test(normalizedText)) {
      explicitMs += 30 * 60 * 1000;
      note = note || '30分の工程';
    }

    // 「分量」「半分」「分ける」「4分の1」を除外した分表記
    const minRangeRe = /(?<![半一二三四五六七八九十])(\d+(?:\.\d+)?)\s*(?:~\s*(\d+(?:\.\d+)?))?\s*(?:分間?|ふん|ぷん)(?![量けの])/g;
    while ((match = minRangeRe.exec(normalizedText)) !== null) {
      const value = Number(match[2] || match[1]);
      if (value > 0 && value <= 240) {
        explicitMs += value * 60 * 1000;
        note = note || `${value}分の工程`;
      }
    }

    const secRangeRe = /(\d+(?:\.\d+)?)\s*(?:~\s*(\d+(?:\.\d+)?))?\s*(?:秒間?|びょう)/g;
    while ((match = secRangeRe.exec(normalizedText)) !== null) {
      const value = Number(match[2] || match[1]);
      if (value > 0 && value <= 600) {
        explicitMs += value * 1000;
        note = note || `${value}秒の工程`;
      }
    }

    // 「一晩」「ひと晩」などの長時間放置
    if (explicitMs === 0 && /(?:一晩|ひと晩|半日)/.test(normalizedText)) {
      note = '長時間待機あり（「次へ」で進行可）';
      explicitMs = 90 * 1000;
    }

    return { explicitMs, note };
  }

  function estimateActionBonusMs(normalizedText) {
    let bonus = 0;
    const actionRules = [
      { re: /煮込|煮る|煮立|蒸す|揚げ|揚げる|オーブン|発酵|冷ます|寝かせ|浸す|漬け/, ms: 20000 },
      { re: /沸騰|沸かし|茹で|ゆで|焼く|焼き|炒め|レンジ|加熱|電子レンジ/, ms: 14000 },
      { re: /みじん切り|千切り|いちょう切り|乱切り|輪切り|薄切り|そぎ切り|食べやすい大き|皮をむ|おろす|すりおろ|こねる|包む|丸める|成形/, ms: 16000 },
      { re: /切る|切り|刻む|混ぜ|あえる|和える|ほぐす|潰す|つぶす|巻く|絞る|しぼる|溶かす|水気を切/, ms: 11000 },
      { re: /加え|入れ|ふりかけ|かけ|添え|盛る|盛り付|仕上げ|完成|できあがり|出来上がり/, ms: 6000 },
    ];
    for (const rule of actionRules) {
      if (rule.re.test(normalizedText)) {
        bonus += rule.ms;
      }
    }
    return bonus;
  }

  function estimatePrevRecoveryMs(normalizedText, prevDurationMs) {
    let recovery = 0;
    if (/揚げ|煮込|煮る|煮立|蒸す|オーブン|沸騰|湯を切|水気を切|火を止め/.test(normalizedText)) {
      recovery += 4000;
    } else if (/焼く|焼き|炒め|茹で|ゆで|レンジ/.test(normalizedText)) {
      recovery += 2500;
    }
    if (/みじん切り|こねる|おろす|すりおろ|混ぜ|包む|丸める|成形|皮をむ/.test(normalizedText)) {
      recovery += 3000;
    }
    // 長時間タイマー後は確認・クールダウンの余裕を対数スケールで加算（上限5秒）
    if (prevDurationMs > 0) {
      recovery += Math.min(5000, Math.round(Math.log10(1 + prevDurationMs / 60000) * 3500));
    }
    return recovery;
  }

  function estimateNextSetupMs(normalizedText, nextActionBonusMs) {
    const readingMs = Math.max(2500, Math.min(8000, Math.round((normalizedText.length / 7) * 1000)));
    const prepBonusMs = Math.min(7000, Math.round(nextActionBonusMs * 0.35));
    return readingMs + prepBonusMs;
  }

  function computeStepSchedule(stepItems) {
    const metrics = getViewportMetrics();
    const meta = getRecipeJsonLdMeta();
    const texts = [];
    const actionBonuses = [];
    const rawWeights = [];
    const notes = [];
    const hasExplicitList = [];

    for (const el of stepItems) {
      const text = normalizeText(el.textContent);
      const { explicitMs, note } = extractExplicitTimeMs(text);
      const readingMs = Math.max(4000, Math.round((text.length / 5) * 1000)); // 調理中の一瞥を想定し5文字/秒
      const actionBonusMs = estimateActionBonusMs(text);

      texts.push(text);
      actionBonuses.push(actionBonusMs);

      if (explicitMs > 0) {
        // 準備時間を前段に用意したため、明示時間がある工程はタイマーとして正確な時間を採用（最低1分を保証）
        rawWeights.push(Math.max(MIN_WORK_MS, explicitMs));
        notes.push(note);
        hasExplicitList.push(true);
      } else {
        const estimated = Math.max(MIN_WORK_MS, Math.round((readingMs + actionBonusMs) * metrics.dwellMultiplier));
        rawWeights.push(estimated);
        notes.push(actionBonusMs >= 16000 ? '作業多めの工程' : '');
        hasExplicitList.push(false);
      }
    }

    // JSON-LDのtotalTimeがあり、明示時間が1つもない手順群は全体比率を穏やかに補正（最低1分を維持）
    const explicitCount = hasExplicitList.filter(Boolean).length;
    const referenceTotalMs = meta.totalMs || (meta.prepMs + meta.cookMs);
    if (referenceTotalMs > 0 && explicitCount === 0 && rawWeights.length > 0) {
      const sum = rawWeights.reduce((acc, v) => acc + v, 0);
      // 過度な長時間化・短縮を避けるため 0.7〜2.5倍の範囲に収める
      const ratio = Math.max(0.7, Math.min(2.5, referenceTotalMs / sum));
      for (let i = 0; i < rawWeights.length; i++) {
        rawWeights[i] = Math.max(MIN_WORK_MS, Math.round(rawWeights[i] * ratio));
      }
    }

    // ひとつ前の作業と次の作業量に応じた準備時間（クールタイム）を最低1分以上で各工程の前に設定
    const cooldownsMs = stepItems.map((_, i) => {
      const nextSetupMs = estimateNextSetupMs(texts[i], actionBonuses[i]);
      if (i === 0) {
        return Math.max(
          MIN_COOLDOWN_MS,
          Math.min(80000, MIN_COOLDOWN_MS + Math.round(nextSetupMs * metrics.dwellMultiplier))
        );
      }
      const prevRecoveryMs = estimatePrevRecoveryMs(texts[i - 1], rawWeights[i - 1]);
      return Math.max(
        MIN_COOLDOWN_MS,
        Math.min(120000, MIN_COOLDOWN_MS + Math.round((prevRecoveryMs + nextSetupMs) * metrics.dwellMultiplier))
      );
    });

    return { cooldownsMs, durationsMs: rawWeights, notes };
  }

  /* -------------------------------------------------------
   * 画面サイズに応じたレイアウト計測・CSS変数更新
   * ------------------------------------------------------- */
  function updateLayoutVariables() {
    if (!state.active || !state.ingredientsEl) return;

    const { width, height, isMobile } = getViewportMetrics();
    const headerEl = document.getElementById('header');
    const headerHeight = headerEl ? Math.max(0, Math.ceil(headerEl.getBoundingClientRect().height)) : 0;

    const rootStyle = document.documentElement.style;
    rootStyle.setProperty('--cp-header-offset', `${headerHeight}px`);

    if (isMobile) {
      const measuredHeight = Math.ceil(state.ingredientsEl.getBoundingClientRect().height);
      const clampedHeight = Math.min(measuredHeight, Math.ceil(height * 0.28));
      const ingHeight = Math.max(80, clampedHeight);
      rootStyle.setProperty('--cp-ing-height', `${ingHeight}px`);
      rootStyle.setProperty('--cp-side-gap', '8px');

      const dockEl = document.getElementById(DOCK_ID);
      const dockHeight = dockEl && !dockEl.hidden ? Math.ceil(dockEl.getBoundingClientRect().height) : 0;
      const dockReserve = Math.min(Math.round(height * 0.24), Math.max(dockHeight + 16, 120));
      const visibleHeight = Math.max(220, height - headerHeight - ingHeight - dockReserve - 24);
      const targetSteps = Math.max(3, Math.min(5, state.stepItems.length || 4));
      const rawImgMaxH = Math.floor(visibleHeight / targetSteps) - 22;
      const stepImgMaxH = Math.max(52, Math.min(84, rawImgMaxH));
      const stepImgMaxW = Math.max(70, Math.min(112, Math.round(stepImgMaxH * 1.35)));
      const multiImgMaxH = Math.max(44, Math.round(stepImgMaxH * 0.78));
      const multiImgMaxW = Math.max(58, Math.round(stepImgMaxW * 0.75));
      rootStyle.setProperty('--cp-step-img-max-h', `${stepImgMaxH}px`);
      rootStyle.setProperty('--cp-step-img-max-w', `${stepImgMaxW}px`);
      rootStyle.setProperty('--cp-step-multi-img-max-h', `${multiImgMaxH}px`);
      rootStyle.setProperty('--cp-step-multi-img-max-w', `${multiImgMaxW}px`);
    } else {
      const ingWidth = Math.max(240, Math.min(340, Math.round(width * 0.28)));
      const sideGap = width < 1024 ? 14 : 24;
      rootStyle.setProperty('--cp-ing-width', `${ingWidth}px`);
      rootStyle.setProperty('--cp-side-gap', `${sideGap}px`);

      const visibleHeight = Math.max(320, height - headerHeight - 44);
      const targetSteps = Math.max(4, Math.min(8, state.stepItems.length || 6));
      const rawImgMaxH = Math.floor(visibleHeight / targetSteps) - 28;
      const stepImgMaxH = Math.max(64, Math.min(112, rawImgMaxH));
      const stepImgMaxW = Math.max(96, Math.min(168, Math.round(stepImgMaxH * 1.45)));
      const multiImgMaxH = Math.max(50, Math.round(stepImgMaxH * 0.78));
      const multiImgMaxW = Math.max(72, Math.round(stepImgMaxW * 0.75));
      rootStyle.setProperty('--cp-step-img-max-h', `${stepImgMaxH}px`);
      rootStyle.setProperty('--cp-step-img-max-w', `${stepImgMaxW}px`);
      rootStyle.setProperty('--cp-step-multi-img-max-h', `${multiImgMaxH}px`);
      rootStyle.setProperty('--cp-step-multi-img-max-w', `${multiImgMaxW}px`);
    }
  }

  function getStepScrollTopForIndex(index) {
    const currEl = state.stepItems[index];
    if (!currEl) return 0;

    const { height: viewportHeight, isMobile } = getViewportMetrics();
    const headerEl = document.getElementById('header');
    const headerHeight = headerEl ? Math.max(0, Math.ceil(headerEl.getBoundingClientRect().height)) : 0;
    const ingBottom =
      isMobile && state.ingredientsEl
        ? Math.ceil(state.ingredientsEl.getBoundingClientRect().bottom)
        : headerHeight;
    const visibleTop = Math.max(headerHeight + 18, isMobile ? ingBottom + 14 : headerHeight + 22);

    // モバイルでは左下の操作ドックに現在の手順が隠れないよう下余白を確保
    let bottomMargin = 16;
    if (isMobile) {
      const dockEl = document.getElementById(DOCK_ID);
      const dockHeight = dockEl && !dockEl.hidden ? Math.ceil(dockEl.getBoundingClientRect().height) : 0;
      bottomMargin = Math.min(Math.round(viewportHeight * 0.25), dockHeight + 20);
    }
    const visibleBottom = Math.max(visibleTop + 120, viewportHeight - bottomMargin);

    const currRect = currEl.getBoundingClientRect();
    const currAbsTop = currRect.top + window.scrollY;
    const currAbsBottom = currRect.bottom + window.scrollY;
    const currTopY = currAbsTop - visibleTop;

    if (index <= 0) {
      return Math.max(0, Math.round(currTopY));
    }

    const prevEl = state.stepItems[index - 1];
    const prevTopY = prevEl.getBoundingClientRect().top + window.scrollY - visibleTop;
    const fitCurrBottomY = currAbsBottom - visibleBottom;

    // 1. 前の手順を最上部に置いても現在の手順が収まる → prevTopY
    // 2. 収まらない → 現在の手順の下端を画面下端に合わせ、前の手順も可能な限り表示 (fitCurrBottomY)
    // 3. 現在の手順単体が画面より高い → 現在の手順の先頭を最上部に表示 (currTopY)
    const idealY = Math.min(currTopY, Math.max(prevTopY, fitCurrBottomY));
    return Math.max(0, Math.round(idealY));
  }

  /* -------------------------------------------------------
   * DOMレイアウトの安全な適用・完全復元（本文は一切変更しない）
   * ------------------------------------------------------- */
  function markAncestorsForFixed(targetEl) {
    const marked = [];
    let node = targetEl.parentElement;
    while (node && node !== document.body && node !== document.documentElement) {
      node.classList.add('cp-cook-ancestor');
      marked.push(node);
      node = node.parentElement;
    }
    return marked;
  }

  /* -------------------------------------------------------
   * 先頭でまとめて行える下ごしらえ手順の抽出（元の本文は変更しない）
   * ------------------------------------------------------- */
  function extractPrepItems(ingredientsEl, originalStepItems) {
    const items = [];
    const seenKeys = new Set();

    const addItem = (text, source, sourceType, category) => {
      const cleaned = normalizeText(text).replace(/[。．]+$/g, '').trim();
      if (cleaned.length < 3) return;
      const key = cleaned.replace(/[\s、,・（）()]/g, '').slice(0, 60);
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
      items.push({ text: cleaned, source, sourceType, category });
    };

    const postCookRe = /焼き上が|炊き上が|蒸し上が|粗熱が取|冷めてから|冷めたら|切り分け|器に盛|皿に盛|盛り付|仕上げ|できあがり|出来上がり|完成|食べるとき|食べる直前/;
    const preheatRe = /予熱|オーブンを\s*\d+|オーブンを.*温め|トースターを.*温め|型に.*(?:クッキングシート|オーブンシート|バター|油)/;
    const explicitCutRe = /みじん切り|千切り|いちょう切り|乱切り|輪切り|薄切り|ざく切り|細切り|角切り|そぎ切り|食べやすい大き|皮をむ|種を取|へたを取|ヘタを取|石づき|筋を取|骨を取|わたを取|下処理|水で洗/;
    const generalCutRe = /(?<!火を|水気を|湯を|汁気を|電源を|スイッチを)(?:切る|切り|カット|刻む)/;
    const upfrontPrepRe = /室温に戻|常温に戻|解凍|水にさら|水に浸|水で戻|ぬるま湯で戻|塩もみ|アク抜き|あく抜き|湯通し|下味|湯を沸か|お湯を沸か|水気を切|合わせ調味料|混ぜ合わせておく|合わせておく/;

    // A. 手順の途中（2番目以降）に記載されている下ごしらえを抽出
    originalStepItems.forEach((stepEl, i) => {
      if (i === 0) return; // 手順1は既に先頭にあるため重複表示しない
      const stepText = normalizeText(stepEl.textContent).replace(/^\d+[\.\)．、\s]+/, '');
      const clauses = stepText.split(/[。！!]+/).map((s) => s.trim()).filter(Boolean);

      for (const rawClause of clauses) {
        if (postCookRe.test(rawClause)) continue;
        const clause = rawClause.replace(/^(まず|次に|そして|その間に|あと|途中で|さらに|最後に)[、,\s]*/, '').trim();
        if (clause.length < 4) continue;

        if (preheatRe.test(clause)) {
          addItem(clause, `手順 ${i + 1} より`, 'from-step', 'preheat');
        } else if (explicitCutRe.test(clause) || generalCutRe.test(clause)) {
          // 直前の手順が茹で・加熱なら「水気を切る」だけでなく実カット系に絞る
          addItem(clause, `手順 ${i + 1} より`, 'from-step', 'cut');
        } else if (upfrontPrepRe.test(clause)) {
          // 加熱直後の「水気を切る」は除外
          if (/水気を切/.test(clause) && /茹で|ゆで|さらし/.test(stepText) === false && /戻/.test(stepText) === false) {
            continue;
          }
          addItem(clause, `手順 ${i + 1} より`, 'from-step', 'prep');
        }
      }
    });

    // B. 手順に明記されていないが最初に行える一般的な下ごしらえを推測
    const ingredientsText = normalizeText(ingredientsEl ? ingredientsEl.textContent : '');
    const allStepsText = originalStepItems.map((el) => normalizeText(el.textContent)).join(' ');
    const extractedCutText = items.map((it) => it.text).join(' ');
    const step1Text = originalStepItems[0] ? normalizeText(originalStepItems[0].textContent) : '';
    const coveredText = `${step1Text} ${extractedCutText}`;

    if (/オーブン/.test(allStepsText) && !/予熱/.test(allStepsText)) {
      addItem('オーブンを予熱しておく（使用する温度を確認して設定）', 'おすすめ準備', 'inferred', 'preheat');
    }

    if (/型に入れ|型に流し/.test(allStepsText) && !/クッキングシート|オーブンシート|型にバター|型に油/.test(allStepsText)) {
      addItem('型にクッキングシートを敷くか、バター・油を塗っておく', 'おすすめ準備', 'inferred', 'preheat');
    }

    if (/(?:パスタ|スパゲッティ|うどん|そば|そうめん|マカロニ|ペンネ).{0,12}(?:茹で|ゆで)/.test(allStepsText) && !/湯を沸か|お湯を沸か/.test(allStepsText)) {
      addItem('麺を茹でる用のお湯を沸かす準備をする', 'おすすめ準備', 'inferred', 'prep');
    }

    if (/水溶き片栗粉/.test(allStepsText) && !/水溶き片栗粉/.test(coveredText)) {
      addItem('水溶き片栗粉をあらかじめ混ぜて準備しておく', 'おすすめ準備', 'inferred', 'prep');
    }

    if (/冷凍/.test(ingredientsText) && !/解凍/.test(allStepsText)) {
      addItem('冷凍の食材を必要に応じて解凍しておく', 'おすすめ準備', 'inferred', 'prep');
    }

    if (/オーブン|生地|ケーキ|クッキー|マフィン|パン/.test(allStepsText) && /バター|クリームチーズ/.test(ingredientsText) && !/室温|常温/.test(allStepsText)) {
      addItem('バター・卵などの冷蔵食材を必要に応じて室温に戻しておく', 'おすすめ準備', 'inferred', 'prep');
    }

    // 野菜・きのこ・香味野菜で手順1や抽出項目にまだ出ていないもの
    const veggies = [
      '玉ねぎ', 'たまねぎ', 'にんじん', '人参', 'じゃがいも', 'ジャガイモ', 'さつまいも',
      'キャベツ', '白菜', '大根', 'だいこん', '長ねぎ', '長ネギ', 'ねぎ', 'ネギ',
      'ピーマン', 'パプリカ', 'なす', 'ナス', 'トマト', 'きゅうり', 'ブロッコリー',
      'カリフラワー', 'ほうれん草', '小松菜', 'もやし', 'しめじ', 'えのき', 'しいたけ',
      '椎茸', 'まいたけ', 'エリンギ', 'ごぼう', 'れんこん', 'かぼちゃ', 'ズッキーニ',
      'にんにく', 'ニンニク', 'しょうが', '生姜',
    ];
    const missingVeggies = [];
    for (const v of veggies) {
      if (!ingredientsText.includes(v)) continue;
      if (coveredText.includes(v)) continue;
      // 「長ねぎ」が含まれていれば「ねぎ」の重複追加を防ぐ
      if (missingVeggies.some((existing) => existing.includes(v) || v.includes(existing))) continue;
      missingVeggies.push(v);
    }
    if (missingVeggies.length > 0) {
      const displayList = missingVeggies.slice(0, 6).join('、');
      const suffix = missingVeggies.length > 6 ? ' など' : '';
      addItem(`${displayList}${suffix} を洗い、必要に応じて皮むき・カットしておく`, 'おすすめ準備', 'inferred', 'cut');
    }

    // 実行しやすい順（予熱・型準備 → 戻し・湯沸かし等 → カット）に並べ替え
    const order = { preheat: 0, prep: 1, cut: 2 };
    items.sort((a, b) => (order[a.category] ?? 9) - (order[b.category] ?? 9));

    return items.slice(0, 10);
  }

  function buildPrepCard(prepItems) {
    const card = document.createElement('div');
    card.id = PREP_CARD_ID;
    card.setAttribute('aria-label', '最初にまとめて行う下ごしらえ');

    const header = document.createElement('div');
    header.className = 'cp-cook-prep-header';

    const title = document.createElement('h3');
    title.className = 'cp-cook-prep-title';
    title.textContent = '最初にまとめて行う下ごしらえ';

    const subtitle = document.createElement('p');
    subtitle.className = 'cp-cook-prep-subtitle';
    subtitle.textContent = '手順の途中にある下準備や先に行える作業をまとめました（元の手順本文は変更していません）';

    header.appendChild(title);
    header.appendChild(subtitle);

    const list = document.createElement('ul');
    list.className = 'cp-cook-prep-list';

    for (const item of prepItems) {
      const li = document.createElement('li');
      li.className = 'cp-cook-prep-item';

      const tag = document.createElement('span');
      tag.className = `cp-cook-prep-tag cp-cook-prep-tag--${item.sourceType}`;
      tag.textContent = item.source;

      const text = document.createElement('span');
      text.textContent = item.text;

      li.appendChild(tag);
      li.appendChild(text);
      list.appendChild(li);
    }

    card.appendChild(header);
    card.appendChild(list);
    return card;
  }

  /* -------------------------------------------------------
   * 手順内の画像をコンパクトに整形（1画面に収まる手順数を最大化）
   * ------------------------------------------------------- */
  function isStepContentImage(img) {
    if (!(img instanceof HTMLImageElement)) return false;
    if (img.closest('svg')) return false;
    const attrW = Number(img.getAttribute('width') || 0);
    const attrH = Number(img.getAttribute('height') || 0);
    if ((attrW > 0 && attrW <= 32) || (attrH > 0 && attrH <= 32)) return false;
    const src = (
      img.currentSrc ||
      img.getAttribute('src') ||
      img.getAttribute('data-src') ||
      ''
    ).toLowerCase();
    if (/(?:avatar|emoji|favicon|sprite|badge|icon[_-])/.test(src)) return false;
    if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      if (img.naturalWidth <= 32 && img.naturalHeight <= 32) return false;
    }
    return true;
  }

  function applyStepMediaLayout(originalStepItems, stepsListEl) {
    state.hasStepImages = false;
    state.stepsWithImageEls = [];
    state.mediaLayoutEls = [];
    state.mediaRootEls = [];
    state.mediaWrapEls = [];
    state.mediaTextColEls = [];
    state.mediaNumColEls = [];
    state.stepImgEls = [];

    const layoutSet = new Set();
    const rootSet = new Set();
    const wrapSet = new Set();
    const textColSet = new Set();
    const numColSet = new Set();
    const mediaRootsByHost = new Map();

    for (const stepEl of originalStepItems) {
      const imgs = Array.from(stepEl.querySelectorAll('img')).filter(isStepContentImage);
      if (imgs.length === 0) continue;

      state.hasStepImages = true;
      stepEl.classList.add('cp-cook-step-has-image');
      state.stepsWithImageEls.push(stepEl);

      const isMultiInStep = imgs.length >= 2;
      const stepRoots = new Set();

      for (const img of imgs) {
        img.classList.add('cp-cook-step-img');
        if (isMultiInStep) {
          img.classList.add('cp-cook-step-img-multi');
        }
        state.stepImgEls.push(img);

        let topTextFreeEl = img;
        let node = img.parentElement;
        while (node && node !== stepEl) {
          if (normalizeText(node.textContent) !== '') {
            break;
          }
          if (!wrapSet.has(node)) {
            node.classList.add('cp-cook-step-media-wrap');
            wrapSet.add(node);
            state.mediaWrapEls.push(node);
          }
          topTextFreeEl = node;
          node = node.parentElement;
        }

        if (topTextFreeEl !== img) {
          stepRoots.add(topTextFreeEl);
        } else if (img.parentElement && !['P', 'SPAN'].includes(img.parentElement.tagName)) {
          stepRoots.add(img);
        }
      }

      for (const rootEl of stepRoots) {
        if (!rootSet.has(rootEl)) {
          rootEl.classList.add('cp-cook-step-media-root');
          if (isMultiInStep) {
            rootEl.classList.add('cp-cook-step-multi-media');
          }
          rootSet.add(rootEl);
          state.mediaRootEls.push(rootEl);
        }

        const hostEl = rootEl.parentElement;
        if (!hostEl || ['P', 'SPAN'].includes(hostEl.tagName)) continue;
        if (!stepEl.contains(hostEl)) continue;
        if (normalizeText(hostEl.textContent) === '') continue;

        if (!mediaRootsByHost.has(hostEl)) {
          mediaRootsByHost.set(hostEl, new Set());
        }
        mediaRootsByHost.get(hostEl).add(rootEl);
      }
    }

    for (const [hostEl, roots] of mediaRootsByHost.entries()) {
      if (!layoutSet.has(hostEl)) {
        hostEl.classList.add('cp-cook-step-media-layout');
        if (roots.size >= 2) {
          hostEl.classList.add('cp-cook-step-media-layout-multi');
        }
        layoutSet.add(hostEl);
        state.mediaLayoutEls.push(hostEl);
      }

      for (const child of Array.from(hostEl.children)) {
        if (roots.has(child) || rootSet.has(child)) continue;
        const childText = normalizeText(child.textContent);
        if (childText.length === 0) continue;
        if (/^\d{1,2}[.．、)]?$/.test(childText)) {
          if (!numColSet.has(child)) {
            child.classList.add('cp-cook-step-num-col');
            numColSet.add(child);
            state.mediaNumColEls.push(child);
          }
        } else if (!textColSet.has(child)) {
          child.classList.add('cp-cook-step-text-col');
          textColSet.add(child);
          state.mediaTextColEls.push(child);
        }
      }
    }

    if (state.hasStepImages && stepsListEl) {
      stepsListEl.classList.add('cp-cook-has-images');
    }
  }

  function applyCookLayout(detected) {
    state.ingredientsEl = detected.ingredientsEl;
    state.stepsSectionEl = detected.stepsSectionEl;
    state.stepsListEl = detected.stepsListEl;
    state.originalStepItems = detected.stepItems;

    // 既存の下ごしらえカードが残っていれば掃除
    const stalePrep = document.getElementById(PREP_CARD_ID);
    if (stalePrep) stalePrep.remove();
    state.prepCardEl = null;
    state.hasPrepCard = false;

    const prepItems = extractPrepItems(state.ingredientsEl, state.originalStepItems);
    if (prepItems.length > 0) {
      const prepCard = buildPrepCard(prepItems);
      if (state.stepsListEl && state.stepsListEl !== state.stepsSectionEl && state.stepsListEl.parentElement) {
        state.stepsListEl.insertAdjacentElement('beforebegin', prepCard);
      } else {
        state.stepsSectionEl.prepend(prepCard);
      }
      state.prepCardEl = prepCard;
      state.hasPrepCard = true;
      state.stepItems = [prepCard, ...state.originalStepItems];
    } else {
      state.stepItems = [...state.originalStepItems];
    }

    document.documentElement.classList.add(COOK_CLASS);
    state.ancestors = markAncestorsForFixed(state.ingredientsEl);
    state.ingredientsEl.classList.add('cp-cook-ingredients-fixed');
    state.stepsSectionEl.classList.add('cp-cook-steps-container');
    if (state.stepsListEl) {
      state.stepsListEl.classList.add('cp-cook-steps-list');
    }
    for (const item of state.stepItems) {
      item.classList.add('cp-cook-step-item');
    }
    applyStepMediaLayout(state.originalStepItems, state.stepsListEl);

    // Cookpadの #main_contents や #page の最大幅制約を調理中のみ解除して見やすく配置
    const shiftCandidates = [
      document.getElementById('page'),
      document.getElementById('main'),
      document.getElementById('main_contents'),
    ].filter(Boolean);
    state.pageShiftEls = shiftCandidates;
    for (const el of shiftCandidates) {
      el.classList.add('cp-cook-page-shift');
    }

    updateLayoutVariables();

    if (typeof ResizeObserver !== 'undefined') {
      state.resizeObserver = new ResizeObserver(() => {
        if (state.active) {
          updateLayoutVariables();
        }
      });
      state.resizeObserver.observe(state.ingredientsEl);
    }
  }

  function restoreInitialLayout() {
    if (state.resizeObserver) {
      state.resizeObserver.disconnect();
      state.resizeObserver = null;
    }

    document.documentElement.classList.remove(COOK_CLASS);

    if (state.prepCardEl) {
      state.prepCardEl.remove();
      state.prepCardEl = null;
    }
    state.hasPrepCard = false;

    if (state.ingredientsEl) {
      state.ingredientsEl.classList.remove('cp-cook-ingredients-fixed');
    }
    if (state.stepsSectionEl) {
      state.stepsSectionEl.classList.remove('cp-cook-steps-container');
    }
    if (state.stepsListEl) {
      state.stepsListEl.classList.remove('cp-cook-steps-list', 'cp-cook-has-images');
    }
    for (const el of state.stepsWithImageEls) {
      el.classList.remove('cp-cook-step-has-image');
    }
    for (const el of state.mediaLayoutEls) {
      el.classList.remove('cp-cook-step-media-layout', 'cp-cook-step-media-layout-multi');
    }
    for (const el of state.mediaRootEls) {
      el.classList.remove('cp-cook-step-media-root', 'cp-cook-step-multi-media');
    }
    for (const el of state.mediaWrapEls) {
      el.classList.remove('cp-cook-step-media-wrap');
    }
    for (const el of state.mediaTextColEls) {
      el.classList.remove('cp-cook-step-text-col');
    }
    for (const el of state.mediaNumColEls) {
      el.classList.remove('cp-cook-step-num-col');
    }
    for (const img of state.stepImgEls) {
      img.classList.remove('cp-cook-step-img', 'cp-cook-step-img-multi');
    }
    for (const item of state.originalStepItems) {
      item.classList.remove('cp-cook-step-item', 'cp-cook-step-active', 'cp-cook-step-cooldown');
    }
    for (const item of state.stepItems) {
      item.classList.remove('cp-cook-step-item', 'cp-cook-step-active', 'cp-cook-step-cooldown');
    }
    for (const el of state.ancestors) {
      el.classList.remove('cp-cook-ancestor');
    }
    for (const el of state.pageShiftEls) {
      el.classList.remove('cp-cook-page-shift');
    }

    const rootStyle = document.documentElement.style;
    rootStyle.removeProperty('--cp-header-offset');
    rootStyle.removeProperty('--cp-ing-width');
    rootStyle.removeProperty('--cp-ing-height');
    rootStyle.removeProperty('--cp-side-gap');
    rootStyle.removeProperty('--cp-step-img-max-h');
    rootStyle.removeProperty('--cp-step-img-max-w');
    rootStyle.removeProperty('--cp-step-multi-img-max-h');
    rootStyle.removeProperty('--cp-step-multi-img-max-w');

    state.originalStepItems = [];
    state.hasStepImages = false;
    state.stepsWithImageEls = [];
    state.mediaLayoutEls = [];
    state.mediaRootEls = [];
    state.mediaWrapEls = [];
    state.mediaTextColEls = [];
    state.mediaNumColEls = [];
    state.stepImgEls = [];
    state.ancestors = [];
    state.pageShiftEls = [];
  }

  /* -------------------------------------------------------
   * スムーズスクロール＆可変速度ステップ進行ループ
   * ------------------------------------------------------- */
  function cancelAnimations() {
    if (state.rafId !== null) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    if (state.scrollAnimId !== null) {
      cancelAnimationFrame(state.scrollAnimId);
      state.scrollAnimId = null;
    }
    state.isScrollingTransition = false;
  }

  function easeInOutCubic(t) {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }

  function smoothScrollTo(targetY, onDone) {
    if (state.scrollAnimId !== null) {
      cancelAnimationFrame(state.scrollAnimId);
      state.scrollAnimId = null;
    }

    const startY = window.scrollY;
    const distance = targetY - startY;
    if (Math.abs(distance) < 4) {
      window.scrollTo(0, targetY);
      if (onDone) onDone();
      return;
    }

    const { scrollPxPerSec } = getViewportMetrics();
    const durationMs = Math.max(450, Math.min(1800, Math.abs(distance / scrollPxPerSec) * 1000));
    const startedAt = performance.now();
    state.isScrollingTransition = true;

    const frame = (now) => {
      if (!state.active || state.paused) {
        state.isScrollingTransition = false;
        state.scrollAnimId = null;
        return;
      }
      const progress = Math.min(1, (now - startedAt) / durationMs);
      const nextY = startY + distance * easeInOutCubic(progress);
      window.scrollTo(0, nextY);

      if (progress < 1) {
        state.scrollAnimId = requestAnimationFrame(frame);
      } else {
        state.isScrollingTransition = false;
        state.scrollAnimId = null;
        if (onDone) onDone();
      }
    };

    state.scrollAnimId = requestAnimationFrame(frame);
  }

  function getCurrentPhaseDurationMs() {
    if (state.phase === 'cooldown') {
      return state.stepCooldownsMs[state.currentIndex] || MIN_COOLDOWN_MS;
    }
    return state.stepDurationsMs[state.currentIndex] || MIN_WORK_MS;
  }

  function highlightActiveStep(index) {
    state.stepItems.forEach((el, i) => {
      const isCurrent = i === index;
      el.classList.toggle('cp-cook-step-cooldown', isCurrent && state.phase === 'cooldown');
      el.classList.toggle('cp-cook-step-active', isCurrent && state.phase === 'work');
    });
  }

  function focusStep(index, { resetElapsed = true, startPhase = 'cooldown' } = {}) {
    if (!state.active || index < 0 || index >= state.stepItems.length) return;
    state.currentIndex = index;
    state.phase = startPhase;
    state.completed = false;
    if (resetElapsed) {
      state.stepElapsedMs = 0;
    }
    highlightActiveStep(index);
    updateDockUI();

    // 1手順前を最上部に置きつつ、現在の手順が収まらない場合は現在の手順全体を優先して表示
    const targetY = getStepScrollTopForIndex(index);

    if (state.paused) {
      // 一時停止中でも「前へ」「次へ」で手動移動できるように即移動
      window.scrollTo({ top: targetY, behavior: 'smooth' });
      return;
    }

    smoothScrollTo(targetY, () => {
      state.stepStartTimestamp = performance.now();
      startTickLoop();
    });
  }

  function startWorkPhase() {
    if (!state.active || state.completed) return;
    state.phase = 'work';
    state.stepElapsedMs = 0;
    highlightActiveStep(state.currentIndex);
    updateDockUI();
    if (!state.paused) {
      state.stepStartTimestamp = performance.now();
      startTickLoop();
    }
  }

  function startTickLoop() {
    if (state.rafId !== null) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }
    if (!state.active || state.paused || state.completed) return;

    state.stepStartTimestamp = performance.now();

    const tick = (now) => {
      if (!state.active || state.paused || state.completed || state.isScrollingTransition) {
        state.rafId = null;
        return;
      }

      const delta = now - state.stepStartTimestamp;
      state.stepStartTimestamp = now;
      state.stepElapsedMs += delta;

      const durationMs = getCurrentPhaseDurationMs();
      updateDockUI();

      if (state.stepElapsedMs >= durationMs) {
        state.rafId = null;
        if (state.phase === 'cooldown') {
          startWorkPhase();
        } else if (state.currentIndex < state.stepItems.length - 1) {
          focusStep(state.currentIndex + 1, { resetElapsed: true, startPhase: 'cooldown' });
        } else {
          state.completed = true;
          updateDockUI();
        }
        return;
      }

      state.rafId = requestAnimationFrame(tick);
    };

    state.rafId = requestAnimationFrame(tick);
  }

  function pauseAutoScroll(reason) {
    if (!state.active || state.paused || state.completed) return;
    state.paused = true;
    state.pauseReason = reason || '';
    cancelAnimations();
    updateDockUI();
  }

  function resumeAutoScroll() {
    if (!state.active || state.completed) return;
    state.paused = false;
    state.pauseReason = '';
    updateDockUI();
    startTickLoop();
  }

  /* -------------------------------------------------------
   * 開始・停止トグル
   * ------------------------------------------------------- */
  function startCookMode() {
    const detected = detectRecipeElements();
    if (!detected) return;

    state.active = true;
    state.paused = false;
    state.pauseReason = '';
    state.completed = false;
    state.initialScrollY = window.scrollY;
    state.currentIndex = 0;
    state.stepElapsedMs = 0;

    applyCookLayout(detected);

    const schedule = computeStepSchedule(state.stepItems);
    state.stepCooldownsMs = schedule.cooldownsMs;
    state.stepDurationsMs = schedule.durationsMs;
    state.stepNotes = schedule.notes;
    state.phase = 'cooldown';

    updateDockUI();

    // レイアウト確定後の座標を使って手順1へスムーズ移動（準備時間から開始）
    requestAnimationFrame(() => {
      if (!state.active) return;
      updateLayoutVariables();
      focusStep(0, { resetElapsed: true, startPhase: 'cooldown' });
    });
  }

  function stopCookMode({ restoreScroll = true } = {}) {
    if (!state.active) return;

    cancelAnimations();
    state.active = false;
    state.paused = false;
    state.pauseReason = '';
    state.completed = false;

    const targetScrollY = state.initialScrollY;
    restoreInitialLayout();
    updateDockUI();

    if (restoreScroll) {
      window.scrollTo({ top: targetScrollY, behavior: 'smooth' });
    }
  }

  /* -------------------------------------------------------
   * 操作UIの生成・配置・更新（通常時：レシピ下 / 実行中：左下固定）
   * ------------------------------------------------------- */
  function placeDockBelowRecipe(dock, detected) {
    if (!dock || !detected) return;
    const { ingredientsEl, stepsSectionEl } = detected;
    // DOM順で後ろに来るレシピセクション（通常は手順セクション）の直後に配置
    let anchorEl = stepsSectionEl;
    if (
      ingredientsEl &&
      stepsSectionEl &&
      (stepsSectionEl.compareDocumentPosition(ingredientsEl) & Node.DOCUMENT_POSITION_FOLLOWING)
    ) {
      anchorEl = ingredientsEl;
    }
    if (!anchorEl || !anchorEl.parentElement) return;
    // 親が折り返さない横並びflexの場合は、その外側に配置してレシピ直下の行へ置く
    while (anchorEl.parentElement && anchorEl.parentElement !== document.body) {
      const parentStyle = window.getComputedStyle(anchorEl.parentElement);
      const isNoWrapRowFlex =
        parentStyle.display.includes('flex') &&
        parentStyle.flexDirection.startsWith('row') &&
        parentStyle.flexWrap === 'nowrap';
      if (!isNoWrapRowFlex) break;
      anchorEl = anchorEl.parentElement;
    }
    if (anchorEl.nextElementSibling !== dock) {
      anchorEl.insertAdjacentElement('afterend', dock);
    }
  }

  function ensureDock() {
    if (!document.body) return null;

    let dock = document.getElementById(DOCK_ID);
    if (dock) return dock;

    dock = document.createElement('div');
    dock.id = DOCK_ID;

    const status = document.createElement('div');
    status.id = STATUS_ID;
    status.hidden = true;

    const row = document.createElement('div');
    row.className = 'cp-cook-status-row';

    const stepLabel = document.createElement('span');
    stepLabel.className = 'cp-cook-step-label';

    const timerLabel = document.createElement('span');
    timerLabel.className = 'cp-cook-timer-label';

    row.appendChild(stepLabel);
    row.appendChild(timerLabel);

    const clocks = document.createElement('div');
    clocks.className = 'cp-cook-clocks';

    const remainBox = document.createElement('div');
    remainBox.className = 'cp-cook-clock-box cp-cook-clock-box--remain';
    const remainTitle = document.createElement('span');
    remainTitle.className = 'cp-cook-clock-title';
    remainTitle.textContent = '残り';
    const remainValue = document.createElement('span');
    remainValue.className = 'cp-cook-clock-value';
    remainValue.textContent = '00:00';
    remainBox.appendChild(remainTitle);
    remainBox.appendChild(remainValue);

    const elapsedBox = document.createElement('div');
    elapsedBox.className = 'cp-cook-clock-box cp-cook-clock-box--elapsed';
    const elapsedTitle = document.createElement('span');
    elapsedTitle.className = 'cp-cook-clock-title';
    elapsedTitle.textContent = '経過';
    const elapsedValue = document.createElement('span');
    elapsedValue.className = 'cp-cook-clock-value';
    elapsedValue.textContent = '00:00';
    elapsedBox.appendChild(elapsedTitle);
    elapsedBox.appendChild(elapsedValue);

    clocks.appendChild(remainBox);
    clocks.appendChild(elapsedBox);

    const track = document.createElement('div');
    track.className = 'cp-cook-progress-track';
    const fill = document.createElement('div');
    fill.className = 'cp-cook-progress-fill';
    track.appendChild(fill);

    const controls = document.createElement('div');
    controls.className = 'cp-cook-controls';

    const prevBtn = document.createElement('button');
    prevBtn.type = 'button';
    prevBtn.className = 'cp-cook-sub-btn';
    prevBtn.dataset.action = 'prev';
    prevBtn.textContent = '← 前へ';

    const pauseBtn = document.createElement('button');
    pauseBtn.type = 'button';
    pauseBtn.className = 'cp-cook-sub-btn';
    pauseBtn.dataset.action = 'pause';
    pauseBtn.textContent = '一時停止';

    const nextBtn = document.createElement('button');
    nextBtn.type = 'button';
    nextBtn.className = 'cp-cook-sub-btn';
    nextBtn.dataset.action = 'next';
    nextBtn.textContent = '次へ →';

    controls.appendChild(prevBtn);
    controls.appendChild(pauseBtn);
    controls.appendChild(nextBtn);

    status.appendChild(row);
    status.appendChild(clocks);
    status.appendChild(track);
    status.appendChild(controls);

    const toggleBtn = document.createElement('button');
    toggleBtn.id = TOGGLE_BTN_ID;
    toggleBtn.type = 'button';
    toggleBtn.setAttribute('aria-pressed', 'false');

    const iconSpan = document.createElement('span');
    iconSpan.className = 'cp-cook-toggle-icon';
    iconSpan.setAttribute('aria-hidden', 'true');
    iconSpan.innerHTML = PLAY_ICON_SVG;

    const textSpan = document.createElement('span');
    textSpan.className = 'cp-cook-toggle-label';
    textSpan.textContent = '自動スクロール開始';

    toggleBtn.appendChild(iconSpan);
    toggleBtn.appendChild(textSpan);

    // イベント
    toggleBtn.addEventListener('click', () => {
      if (state.active) {
        stopCookMode({ restoreScroll: true });
      } else {
        startCookMode();
      }
    });

    prevBtn.addEventListener('click', () => {
      if (state.active && state.currentIndex > 0) {
        focusStep(state.currentIndex - 1, { resetElapsed: true, startPhase: 'cooldown' });
      }
    });

    pauseBtn.addEventListener('click', () => {
      if (!state.active || state.completed) return;
      if (state.paused) {
        resumeAutoScroll();
      } else {
        pauseAutoScroll('一時停止中');
      }
    });

    nextBtn.addEventListener('click', () => {
      if (!state.active) return;
      if (state.phase === 'cooldown' && !state.completed) {
        startWorkPhase();
        return;
      }
      if (state.currentIndex < state.stepItems.length - 1) {
        focusStep(state.currentIndex + 1, { resetElapsed: true, startPhase: 'cooldown' });
      } else {
        state.completed = true;
        cancelAnimations();
        updateDockUI();
      }
    });

    dock.appendChild(status);
    dock.appendChild(toggleBtn);
    document.body.appendChild(dock);

    return dock;
  }

  function updateDockUI() {
    const dock = ensureDock();
    if (!dock) return;

    const toggleBtn = dock.querySelector(`#${TOGGLE_BTN_ID}`);
    const status = dock.querySelector(`#${STATUS_ID}`);
    const iconSpan = toggleBtn.querySelector('.cp-cook-toggle-icon');
    const labelSpan = toggleBtn.querySelector('.cp-cook-toggle-label');

    if (state.active) {
      toggleBtn.setAttribute('aria-pressed', 'true');
      toggleBtn.setAttribute('title', '自動スクロールを停止して元の表示に戻します');
      iconSpan.innerHTML = STOP_ICON_SVG;
      labelSpan.textContent = '停止して元に戻す';

      status.hidden = false;
      const stepLabel = status.querySelector('.cp-cook-step-label');
      const timerLabel = status.querySelector('.cp-cook-timer-label');
      const fill = status.querySelector('.cp-cook-progress-fill');
      const prevBtn = status.querySelector('[data-action="prev"]');
      const pauseBtn = status.querySelector('[data-action="pause"]');
      const nextBtn = status.querySelector('[data-action="next"]');

      const total = state.stepItems.length;
      const isCooldown = state.phase === 'cooldown' && !state.completed;
      const durationMs = getCurrentPhaseDurationMs();
      const totalSec = Math.max(0, Math.ceil(durationMs / 1000));
      const elapsedSec = state.completed
        ? totalSec
        : Math.min(totalSec, Math.floor(state.stepElapsedMs / 1000));
      const remainingSec = Math.max(0, totalSec - elapsedSec);
      const progressPct = Math.min(100, (state.stepElapsedMs / durationMs) * 100);
      const note = state.stepNotes[state.currentIndex] || '';

      const remainTitle = status.querySelector('.cp-cook-clock-box--remain .cp-cook-clock-title');
      const remainValue = status.querySelector('.cp-cook-clock-box--remain .cp-cook-clock-value');
      const elapsedTitle = status.querySelector('.cp-cook-clock-box--elapsed .cp-cook-clock-title');
      const elapsedValue = status.querySelector('.cp-cook-clock-box--elapsed .cp-cook-clock-value');

      status.classList.toggle('is-cooldown', isCooldown);
      const badgeText = state.completed ? '完了' : isCooldown ? '準備' : 'タイマー';
      const isPrepStep = state.hasPrepCard && state.currentIndex === 0;
      const realStepTotal = state.hasPrepCard ? state.stepItems.length - 1 : state.stepItems.length;
      const realStepNum = state.hasPrepCard ? state.currentIndex : state.currentIndex + 1;
      const stepText = isPrepStep ? '下ごしらえ' : `手順 ${realStepNum} / ${realStepTotal}`;
      let stepTextNode = stepLabel.querySelector('.cp-cook-step-text');
      let badge = stepLabel.querySelector('.cp-cook-phase-badge');
      if (!stepTextNode || !badge) {
        stepLabel.textContent = '';
        stepTextNode = document.createElement('span');
        stepTextNode.className = 'cp-cook-step-text';
        badge = document.createElement('span');
        badge.className = 'cp-cook-phase-badge';
        stepLabel.appendChild(stepTextNode);
        stepLabel.appendChild(badge);
      }
      if (stepTextNode.textContent !== stepText) stepTextNode.textContent = stepText;
      if (badge.textContent !== badgeText) badge.textContent = badgeText;

      const nextRemainTitle = isCooldown ? '準備 残り' : '残り';
      const nextElapsedTitle = isCooldown ? '準備 経過' : '経過';
      const nextRemainText = formatClockSeconds(remainingSec);
      const nextElapsedText = formatClockSeconds(elapsedSec);

      if (remainTitle && remainTitle.textContent !== nextRemainTitle) remainTitle.textContent = nextRemainTitle;
      if (elapsedTitle && elapsedTitle.textContent !== nextElapsedTitle) elapsedTitle.textContent = nextElapsedTitle;
      if (remainValue && remainValue.textContent !== nextRemainText) remainValue.textContent = nextRemainText;
      if (elapsedValue && elapsedValue.textContent !== nextElapsedText) elapsedValue.textContent = nextElapsedText;

      if (state.completed) {
        timerLabel.textContent = '全手順を表示しました';
        fill.style.width = '100%';
        pauseBtn.disabled = true;
        pauseBtn.textContent = '完了';
      } else if (state.paused) {
        timerLabel.textContent = state.pauseReason || '一時停止中';
        fill.style.width = `${progressPct}%`;
        pauseBtn.disabled = false;
        pauseBtn.textContent = '再開';
      } else if (isCooldown) {
        timerLabel.textContent = note ? `次: ${note}` : '準備・確認中';
        fill.style.width = `${progressPct}%`;
        pauseBtn.disabled = false;
        pauseBtn.textContent = '一時停止';
      } else {
        timerLabel.textContent = note || '作業中';
        fill.style.width = `${progressPct}%`;
        pauseBtn.disabled = false;
        pauseBtn.textContent = '一時停止';
      }

      prevBtn.disabled = state.currentIndex <= 0;
      nextBtn.textContent = isCooldown ? 'タイマー開始 →' : '次へ →';
      nextBtn.disabled = state.completed && state.currentIndex >= total - 1;
    } else {
      toggleBtn.setAttribute('aria-pressed', 'false');
      toggleBtn.setAttribute('title', '材料を固定表示して、手順を縦に並べて自動スクロールします');
      iconSpan.innerHTML = PLAY_ICON_SVG;
      labelSpan.textContent = '自動スクロール開始';
      status.hidden = true;
    }
  }

  function syncVisibilityForCurrentPage() {
    const dock = ensureDock();
    if (!dock) return;

    const detected = detectRecipeElements();
    dock.hidden = !detected;

    if (detected) {
      placeDockBelowRecipe(dock, detected);
    } else if (state.active) {
      stopCookMode({ restoreScroll: false });
    }
  }

  /* -------------------------------------------------------
   * 手動スクロール検知（作業が追い付かない事態を防止）
   * ------------------------------------------------------- */
  function isEventInsideIngredients(event) {
    return Boolean(
      state.ingredientsEl &&
      event.target instanceof Node &&
      state.ingredientsEl.contains(event.target)
    );
  }

  function handleUserManualScroll(event) {
    if (!state.active || state.paused || state.completed) return;
    // 材料ボックス内のスクロールは一時停止しない
    if (isEventInsideIngredients(event)) return;
    pauseAutoScroll('手動操作で一時停止');
  }

  function handleKeyDown(event) {
    if (!state.active || state.paused || state.completed) return;
    const target = event.target;
    if (
      target instanceof HTMLElement &&
      (['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName) || target.isContentEditable)
    ) {
      return;
    }
    if (['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes(event.key)) {
      if (isEventInsideIngredients(event)) return;
      pauseAutoScroll('手動操作で一時停止');
    }
  }

  function handleResize() {
    if (!state.active) return;
    clearTimeout(state.resizeTimer);
    state.resizeTimer = setTimeout(() => {
      if (!state.active) return;
      updateLayoutVariables();
      // 画面サイズ変更時は準備時間・作業時間を再計算（進行割合を維持）
      const prevDuration = getCurrentPhaseDurationMs();
      const ratio = Math.min(1, state.stepElapsedMs / prevDuration);
      const schedule = computeStepSchedule(state.stepItems);
      state.stepCooldownsMs = schedule.cooldownsMs;
      state.stepDurationsMs = schedule.durationsMs;
      state.stepNotes = schedule.notes;
      state.stepElapsedMs = getCurrentPhaseDurationMs() * ratio;
      updateDockUI();
    }, 150);
  }

  /* -------------------------------------------------------
   * 初期化・Turbo Drive / SPA遷移対応
   * ------------------------------------------------------- */
  function handleNavigation() {
    if (state.active) {
      stopCookMode({ restoreScroll: false });
    }
    state.lastUrl = location.href;
    // DOM差し替え完了を待って再判定
    setTimeout(syncVisibilityForCurrentPage, 50);
    setTimeout(syncVisibilityForCurrentPage, 400);
  }

  function init() {
    syncVisibilityForCurrentPage();

    window.addEventListener('wheel', handleUserManualScroll, { passive: true });
    window.addEventListener('touchmove', handleUserManualScroll, { passive: true });
    window.addEventListener('keydown', handleKeyDown, { passive: true });
    window.addEventListener('resize', handleResize, { passive: true });
    window.addEventListener('orientationchange', handleResize, { passive: true });
    window.addEventListener('popstate', handleNavigation);

    // クックパッドが使用する Hotwire Turbo Drive 遷移に対応
    document.addEventListener('turbo:before-cache', () => {
      if (state.active) {
        stopCookMode({ restoreScroll: false });
      }
      const dock = document.getElementById(DOCK_ID);
      if (dock) dock.remove();
    });
    document.addEventListener('turbo:load', handleNavigation);

    // URL変化や遅延レンダリングに備えた軽量監視
    let checkTimer = null;
    state.domObserver = new MutationObserver((mutations) => {
      if (location.href !== state.lastUrl) {
        handleNavigation();
        return;
      }
      if (state.active) return;
      const dock = document.getElementById(DOCK_ID);
      const hasExternalMutation = mutations.some(
        (m) => !dock || !dock.contains(m.target)
      );
      if (hasExternalMutation) {
        clearTimeout(checkTimer);
        checkTimer = setTimeout(syncVisibilityForCurrentPage, 250);
      }
    });
    state.domObserver.observe(document.documentElement, { childList: true, subtree: true });
  }

  if (document.body) {
    init();
  } else {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  }
})();
