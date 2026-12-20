const form = document.querySelector('#settings-form');
const apiKeyInput = document.querySelector('#openai-api-key');
const modelSelect = document.querySelector('#openai-model');
const customModelInput = document.querySelector('#custom-model');
const languageSelect = document.querySelector('#target-language');
const excludeCodeCheckbox = document.querySelector('#exclude-code');
const preserveEnglishTermsCheckbox = document.querySelector('#preserve-english-terms');
const saveButton = document.querySelector('#save-settings');
const translateButton = document.querySelector('#translate');
const translateLabel = document.querySelector('#translate-label');
const statusMessage = document.querySelector('#status');

const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/;
const DEFAULT_MODEL = 'gpt-4o-mini';
const CUSTOM_MODEL = 'custom';

let savedSettings = null;

function showStatus(message, kind = 'info') {
    statusMessage.textContent = message;
    statusMessage.dataset.kind = kind;
}

function updateCustomModelVisibility() {
    const isCustom = modelSelect.value === CUSTOM_MODEL;
    customModelInput.hidden = !isCustom;
    customModelInput.required = isCustom;
}

// 목록에 있는 모델이면 드롭다운에서 고르고, 예전에 직접 입력해 둔 모델이면 '직접 입력'으로 보여 줍니다.
function showModel(model) {
    const isListed = Array.from(modelSelect.options).some(
        (option) => option.value === model && option.value !== CUSTOM_MODEL,
    );
    if (isListed) {
        modelSelect.value = model;
    } else {
        modelSelect.value = CUSTOM_MODEL;
        customModelInput.value = model;
    }
    updateCustomModelVisibility();
}

function readModel() {
    if (modelSelect.value !== CUSTOM_MODEL) {
        return modelSelect.value;
    }
    const model = customModelInput.value.trim();
    if (!model) {
        throw new Error('사용할 모델 이름을 입력해 주세요.');
    }
    if (!MODEL_PATTERN.test(model)) {
        throw new Error('모델 이름 형식이 올바르지 않습니다.');
    }
    return model;
}

function updateTranslateButton() {
    translateButton.disabled = !savedSettings;
}

async function loadSettings() {
    const settings = await chrome.storage.local.get([
        'openaiApiKey',
        'openaiModel',
        'targetLanguage',
        'excludeCode',
        'preserveEnglishTerms',
    ]);

    if (settings.openaiApiKey) {
        apiKeyInput.value = settings.openaiApiKey;
    }
    showModel(settings.openaiModel || DEFAULT_MODEL);
    if (settings.targetLanguage) {
        languageSelect.value = settings.targetLanguage;
    }
    excludeCodeCheckbox.checked = settings.excludeCode !== false;
    preserveEnglishTermsCheckbox.checked = settings.preserveEnglishTerms !== false;

    if (settings.openaiApiKey) {
        savedSettings = settings;
        updateTranslateButton();
        showStatus('저장된 설정이 있어요. 현재 화면을 번역해 보세요.');
    }
}

form.addEventListener('submit', async (event) => {
    event.preventDefault();
    saveButton.disabled = true;

    try {
        const openaiApiKey = apiKeyInput.value.trim();
        if (!openaiApiKey) {
            throw new Error('OpenAI API 키를 입력해 주세요.');
        }

        const openaiModel = readModel();

        const settings = {
            openaiApiKey,
            openaiModel,
            targetLanguage: languageSelect.value,
            excludeCode: excludeCodeCheckbox.checked,
            preserveEnglishTerms: preserveEnglishTermsCheckbox.checked,
        };
        await chrome.storage.local.set(settings);
        // 이전 버전(서버 방식)에서 남은 설정은 더 이상 쓰지 않으므로 정리합니다.
        await chrome.storage.local.remove(['serverUrl', 'accessToken']);
        savedSettings = settings;
        updateTranslateButton();
        showStatus('설정 저장 완료. 현재 화면을 번역해 보세요.', 'success');
    } catch (error) {
        showStatus(error instanceof Error ? error.message : '설정을 저장하지 못했습니다.', 'error');
    } finally {
        saveButton.disabled = false;
    }
});

modelSelect.addEventListener('change', () => {
    updateCustomModelVisibility();
    if (!customModelInput.hidden) {
        customModelInput.focus();
    }
});

translateButton.addEventListener('click', async () => {
    if (!savedSettings) {
        return;
    }

    translateButton.disabled = true;
    translateLabel.textContent = '번역기를 시작하는 중...';
    showStatus('현재 페이지의 자동 번역을 시작하고 있어요.');

    try {
        const result = await chrome.runtime.sendMessage({ type: 'ahn:start-active-tab' });
        if (typeof result?.error === 'string') {
            throw new Error(result.error);
        }
        showStatus('자동 번역을 시작했어요. 스크롤하면 새 문장도 번역돼요.', 'success');
    } catch (error) {
        showStatus(
            error instanceof Error ? error.message : '번역 중 문제가 발생했습니다.',
            'error',
        );
    } finally {
        translateButton.disabled = !savedSettings;
        translateLabel.textContent = '현재 웹페이지 번역하기';
    }
});

loadSettings().catch((error) => {
    showStatus(
        error instanceof Error ? error.message : '저장된 설정을 불러오지 못했습니다.',
        'error',
    );
});
