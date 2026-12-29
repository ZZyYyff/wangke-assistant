(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.WsCommon = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULTS = Object.freeze({
    baseUrl: 'https://api.deepseek.com',
    apiKey: '',
    model: 'deepseek-flash',
    targetLang: '简体中文',
    translateEnabled: true,
    subtitlePosition: 'bottom',
    speed: 1.5,
    stormUseAI: false
  });

  const LEGACY_DEEPSEEK_MODEL = 'deepseek-chat';
  const DEEPSEEK_MODEL = 'deepseek-flash';
  const DEEPSEEK_NOTE_CHAR_BUDGET = 70000;
  const GENERIC_NOTE_CHAR_BUDGET = 20000;

  function normalizeBaseUrl(value) {
    return String(value || '').trim().replace(/\/+$/, '');
  }

  function isOfficialDeepSeek(baseUrl) {
    try {
      return new URL(String(baseUrl || '').trim()).hostname.toLowerCase() === 'api.deepseek.com';
    } catch (_) {
      return false;
    }
  }

  function notesBudgetChars(settings) {
    return isOfficialDeepSeek(settings && settings.baseUrl)
      ? DEEPSEEK_NOTE_CHAR_BUDGET
      : GENERIC_NOTE_CHAR_BUDGET;
  }

  function canUseDeepSeekWebSearch(settings) {
    return isOfficialDeepSeek(settings && settings.baseUrl) &&
      String((settings && settings.model) || '').trim() === DEEPSEEK_MODEL;
  }

  return {
    DEFAULTS,
    LEGACY_DEEPSEEK_MODEL,
    DEEPSEEK_MODEL,
    DEEPSEEK_NOTE_CHAR_BUDGET,
    GENERIC_NOTE_CHAR_BUDGET,
    normalizeBaseUrl,
    isOfficialDeepSeek,
    canUseDeepSeekWebSearch,
    notesBudgetChars
  };
});
