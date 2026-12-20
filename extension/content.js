(() => {
    const stateKey = '__ahnTranslatePageAgent';
    const existingAgent = globalThis[stateKey];

    if (existingAgent) {
        return;
    }

    const ignoredParents =
        "script, style, noscript, svg, canvas, template, input, textarea, select, option, button, [contenteditable='true'], [aria-hidden='true'], [translate='no'], [data-ahn-translate-ui]";
    const codeParents = 'code, pre, kbd, samp';
    const MAX_BATCH_TEXTS = 25;
    const MAX_BATCH_CHARS = 3_000;
    const MAX_TEXT_LENGTH = 2_500;
    const MAX_NODE_ATTEMPTS = 3;
    const MAX_AUTO_RETRIES = 5;
    const pendingNodes = new WeakSet();
    const translatedNodes = new WeakSet();
    const failedAttempts = new WeakMap();
    let active = false;
    let targetLanguage = '한국어';
    let excludeCode = true;
    let preserveEnglishTerms = true;
    let isProcessing = false;
    let scanTimer;
    let observer;
    let translatedCount = 0;
    let givenUpCount = 0;
    let consecutiveErrors = 0;
    let retryTimer;
    let retryNotBefore = 0;
    let host;
    let statusElement;
    let messageElement;

    function ensureStatus() {
        if (host?.isConnected) {
            return;
        }

        host = document.createElement('div');
        host.dataset.ahnTranslateUi = 'true';
        host.style.cssText =
            'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;';
        const shadow = host.attachShadow({ mode: 'closed' });
        const style = document.createElement('style');
        style.textContent =
            ':host{all:initial} .status{display:flex;align-items:center;gap:12px;padding:10px 12px;border:1px solid #315d48;border-radius:8px;background:#194b3c;color:#fff;font:12px/1.4 Arial,sans-serif;box-shadow:0 4px 18px #0003} .stop{padding:5px 8px;border:0;border-radius:5px;background:#d9f179;color:#193c2d;font:700 11px Arial,sans-serif;cursor:pointer}';
        const container = document.createElement('div');
        container.className = 'status';
        statusElement = container;
        messageElement = document.createElement('span');
        const stopButton = document.createElement('button');
        stopButton.className = 'stop';
        stopButton.type = 'button';
        stopButton.textContent = '중지';
        stopButton.addEventListener('click', stop);
        container.append(messageElement, stopButton);
        shadow.append(style, container);
        document.documentElement.append(host);
    }

    function setStatus(message, isError = false) {
        ensureStatus();
        messageElement.textContent = message;
        statusElement.style.background = isError ? '#8d3029' : '#194b3c';
    }

    function stop() {
        active = false;
        window.removeEventListener('scroll', scheduleScan, true);
        observer?.disconnect();
        clearTimeout(scanTimer);
        clearTimeout(retryTimer);
        host?.remove();
        host = undefined;
        statusElement = undefined;
        messageElement = undefined;
    }

    function isVisible(node) {
        const parent = node.parentElement;
        if (
            !parent ||
            parent.closest(ignoredParents) ||
            (excludeCode && parent.closest(codeParents))
        ) {
            return false;
        }

        const style = getComputedStyle(parent);
        if (
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            style.visibility === 'collapse' ||
            Number(style.opacity) === 0
        ) {
            return false;
        }

        const range = document.createRange();
        range.selectNodeContents(node);
        const visible = Array.from(range.getClientRects()).some(
            (rect) =>
                rect.width > 0 &&
                rect.height > 0 &&
                rect.bottom > 0 &&
                rect.right > 0 &&
                rect.top < window.innerHeight &&
                rect.left < window.innerWidth,
        );
        range.detach();
        return visible;
    }

    function isEnglishTerm(text) {
        return /^[A-Za-z][A-Za-z0-9]*(?:['’-][A-Za-z]+)?$/.test(text.trim());
    }

    // 영단어 하나짜리 텍스트라도 문장의 일부(예: "<p>Hello <a>world</a>, ...</p>")라면 번역해야
    // 문장이 반쯤만 번역되지 않습니다. 블록 전체가 그 단어뿐일 때(메뉴, 라벨 등)만 그대로 둡니다.
    function isStandaloneEnglishTerm(node, core) {
        if (!isEnglishTerm(core)) {
            return false;
        }
        let block = node.parentElement;
        while (
            block &&
            block !== document.body &&
            getComputedStyle(block).display.startsWith('inline')
        ) {
            block = block.parentElement;
        }
        const blockText = (block?.textContent ?? '').trim();
        return blockText === core || isEnglishTerm(blockText);
    }

    // 글자가 하나도 없는 조각(구분 기호, 숫자, 아이콘 문자 등)은 번역할 게 없으므로 보내지 않습니다.
    function hasLetters(text) {
        return /\p{L}/u.test(text);
    }

    function splitWhitespace(text) {
        const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(text);
        return { leading: match[1], core: match[2], trailing: match[3] };
    }

    function collectVisibleEntries() {
        const entries = [];
        let totalLength = 0;
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let node;

        while (entries.length < MAX_BATCH_TEXTS && (node = walker.nextNode())) {
            const text = node.nodeValue ?? '';
            const { leading, core, trailing } = splitWhitespace(text);
            if (
                !core ||
                !hasLetters(core) ||
                (preserveEnglishTerms && isStandaloneEnglishTerm(node, core)) ||
                core.length > MAX_TEXT_LENGTH ||
                pendingNodes.has(node) ||
                translatedNodes.has(node) ||
                (failedAttempts.get(node) ?? 0) >= MAX_NODE_ATTEMPTS ||
                !isVisible(node)
            ) {
                continue;
            }

            if (totalLength + core.length > MAX_BATCH_CHARS && entries.length > 0) {
                break;
            }

            entries.push({ node, source: text, leading, core, trailing });
            totalLength += core.length;
        }

        return entries;
    }

    function recordFailure(node) {
        failedAttempts.set(node, (failedAttempts.get(node) ?? 0) + 1);
    }

    function scheduleRetry(message) {
        consecutiveErrors += 1;
        if (consecutiveErrors > MAX_AUTO_RETRIES) {
            setStatus(`${message} 스크롤하면 다시 시도해요.`, true);
            return;
        }
        const delayMs = Math.min(2_000 * 2 ** (consecutiveErrors - 1), 30_000);
        retryNotBefore = Date.now() + delayMs;
        setStatus(`${message} ${Math.round(delayMs / 1_000)}초 후 다시 시도해요.`, true);
        clearTimeout(retryTimer);
        retryTimer = setTimeout(scheduleScan, delayMs);
    }

    function showProgress() {
        setStatus(
            givenUpCount > 0
                ? `자동 번역 중 · ${translatedCount}개 문장 (${givenUpCount}개 실패)`
                : `자동 번역 중 · ${translatedCount}개 문장`,
        );
    }

    async function processVisibleText() {
        if (!active || isProcessing || !document.body || Date.now() < retryNotBefore) {
            return;
        }

        isProcessing = true;
        try {
            while (active) {
                const entries = collectVisibleEntries();
                if (entries.length === 0) {
                    break;
                }
                entries.forEach(({ node }) => pendingNodes.add(node));

                let result;
                try {
                    result = await chrome.runtime.sendMessage({
                        type: 'ahn:translate-texts',
                        texts: entries.map(({ core }) => core),
                    });
                } catch (error) {
                    entries.forEach(({ node }) => pendingNodes.delete(node));
                    if (!active) {
                        break;
                    }
                    if (String(error?.message ?? error).includes('Extension context invalidated')) {
                        setStatus(
                            '확장 프로그램이 다시 로드되었습니다. 페이지를 새로고침한 뒤 다시 번역해 주세요.',
                            true,
                        );
                        active = false;
                        break;
                    }
                    console.error('Could not request page text translations.', error);
                    scheduleRetry('번역기와 통신하지 못했습니다.');
                    break;
                }

                entries.forEach(({ node }) => pendingNodes.delete(node));
                if (!active) {
                    break;
                }

                if (typeof result?.error === 'string') {
                    if (result.retryable) {
                        scheduleRetry(result.error);
                    } else {
                        setStatus(result.error, true);
                    }
                    break;
                }

                if (
                    !Array.isArray(result?.translations) ||
                    result.translations.length !== entries.length
                ) {
                    entries.forEach(({ node }) => recordFailure(node));
                    scheduleRetry('번역 결과 형식이 올바르지 않습니다.');
                    break;
                }

                consecutiveErrors = 0;
                entries.forEach(({ node, source, leading, trailing }, index) => {
                    const translation = result.translations[index];
                    if (typeof translation !== 'string' || !translation.trim()) {
                        recordFailure(node);
                        if ((failedAttempts.get(node) ?? 0) === MAX_NODE_ATTEMPTS) {
                            givenUpCount += 1;
                        }
                        return;
                    }
                    if (node.isConnected && node.nodeValue === source) {
                        translatedNodes.add(node);
                        node.nodeValue = leading + translation.trim() + trailing;
                        translatedCount += 1;
                    }
                });
                showProgress();
            }
        } finally {
            isProcessing = false;
        }
    }

    function scheduleScan() {
        if (!active) {
            return;
        }
        clearTimeout(scanTimer);
        scanTimer = setTimeout(() => {
            processVisibleText().catch((error) => {
                console.error('Could not translate visible page text.', error);
                setStatus('번역 중 오류가 발생했습니다. 다시 스크롤해 재시도해 주세요.', true);
            });
        }, 120);
    }

    function start(language) {
        targetLanguage = language || '한국어';
        active = true;
        consecutiveErrors = 0;
        retryNotBefore = 0;
        ensureStatus();
        setStatus('화면에 보이는 문장을 찾는 중...');
        window.removeEventListener('scroll', scheduleScan, true);
        window.addEventListener('scroll', scheduleScan, { capture: true, passive: true });
        observer?.disconnect();
        observer = new MutationObserver(scheduleScan);
        if (document.documentElement) {
            observer.observe(document.documentElement, {
                childList: true,
                characterData: true,
                subtree: true,
            });
        }
        scheduleScan();
        return { started: true, targetLanguage };
    }

    function onMessage(message, _sender, sendResponse) {
        if (message?.type === 'ahn:start') {
            excludeCode = message.excludeCode !== false;
            preserveEnglishTerms = message.preserveEnglishTerms !== false;
            sendResponse(start(message.targetLanguage));
            return false;
        }
        if (message?.type === 'ahn:error') {
            setStatus(message.error || '페이지 번역을 시작하지 못했습니다.', true);
            return false;
        }
        if (message?.type === 'ahn:stop') {
            stop();
            sendResponse({ stopped: true });
            return false;
        }
        return false;
    }

    globalThis[stateKey] = { onMessage };
    chrome.runtime.onMessage.addListener(onMessage);
})();
