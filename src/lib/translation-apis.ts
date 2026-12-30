import { type DetailedTranslation } from '../store/translation-store';
import { DictionaryManager } from './dictionary-apis';

export interface TranslationAPI {
  name: string;
  translate: (text: string, from: string, to: string) => Promise<string>;
  isAvailable: () => boolean;
  dailyLimit?: number;
  requiresAuth: boolean;
}

/** MyMemory 每日额度耗尽时抛出的错误，用于触发降级/提示 */
export class QuotaExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaExceededError';
  }
}

/** MyMemory /get 接口的响应结构 */
interface MyMemoryResponse {
  responseStatus?: number | string;
  responseDetails?: string;
  responseData?: { translatedText?: string };
  quotaFinished?: boolean | null;
}

/** Google translate_a/single 接口的响应结构：data[0] 为片段数组 */
interface GoogleTranslateResponse {
  [index: number]: unknown;
}

const MYMEMORY_EMAIL_KEY = 'mymemory-email';

/**
 * MyMemory 的配额规则：
 * - 匿名（不带 de 参数）：按 IP 计算，约 5000 字符/天，且所有用户共享该 IP 配额
 * - 带 de=<邮箱>：按邮箱计算，约 50000 字符/天
 * 因此务必配置邮箱，否则同一网络下的用户会互相抢配额，很快就会 429。
 */
export function getMyMemoryEmail(): string {
  try {
    return localStorage.getItem(MYMEMORY_EMAIL_KEY)?.trim() ?? '';
  } catch {
    return '';
  }
}

export function setMyMemoryEmail(email: string) {
  try {
    const value = email.trim();
    if (value) {
      localStorage.setItem(MYMEMORY_EMAIL_KEY, value);
    } else {
      localStorage.removeItem(MYMEMORY_EMAIL_KEY);
    }
  } catch {
    /* localStorage 不可用时忽略 */
  }
}

/** MyMemory 返回的文本可能带 HTML 实体（如 &#39; &amp;），需要解码 */
function decodeHtmlEntities(text: string): string {
  if (!text || !text.includes('&')) return text;

  if (typeof document !== 'undefined') {
    // textarea 是 RCDATA：只解码实体，不会把文本里的 <b> 当成标签解析而丢掉
    const textarea = document.createElement('textarea');
    textarea.innerHTML = text;
    return textarea.value;
  }

  return text
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

// MyMemory 免费翻译API
export const myMemoryAPI: TranslationAPI = {
  name: 'MyMemory',
  requiresAuth: false,
  dailyLimit: 50000,

  isAvailable: () => true,

  translate: async (text: string, from: string, to: string) => {
    const fromLang = from === 'en' ? 'en' : 'zh-CN';
    const toLang = to === 'zh' ? 'zh-CN' : 'en';
    const langPair = `${fromLang}|${toLang}`;

    const url = new URL('https://api.mymemory.translated.net/get');
    url.searchParams.set('q', text);
    url.searchParams.set('langpair', langPair);

    // 带邮箱可获得按邮箱计的独立配额（50000 字符/天），避免与其他用户抢匿名 IP 配额
    const email = getMyMemoryEmail();
    if (email) {
      url.searchParams.set('de', email);
    }

    const response = await fetch(url.toString());

    // 即使 HTTP 非 2xx 也要读 body —— MyMemory 把配额信息放在 JSON 里
    let data: MyMemoryResponse | null = null;
    try {
      data = (await response.json()) as MyMemoryResponse;
    } catch {
      data = null;
    }

    // responseStatus 在成功时是数字，出错时可能是字符串，统一转成数字比较
    const status = Number(data?.responseStatus ?? response.status);
    const details: string = data?.responseDetails || '';
    const translated: string = data?.responseData?.translatedText || '';

    const isQuotaError =
      status === 429 ||
      data?.quotaFinished === true ||
      /YOU USED ALL AVAILABLE FREE TRANSLATIONS|QUOTA/i.test(details) ||
      translated.startsWith('MYMEMORY WARNING');

    if (isQuotaError) {
      throw new QuotaExceededError(
        email
          ? 'MyMemory 每日免费额度已用尽（明天 0 点重置），请在设置中更换邮箱或切换到 Google 翻译'
          : 'MyMemory 每日免费额度已用尽（明天 0 点重置），请在设置中填写邮箱以获得独立配额，或切换到 Google 翻译',
      );
    }

    if (!response.ok) {
      throw new Error(`MyMemory API错误: ${response.status}${details ? ` - ${details}` : ''}`);
    }

    if (status !== 200) {
      throw new Error(`翻译失败: ${details || `未知错误 (${status})`}`);
    }

    return decodeHtmlEntities(translated);
  },
};

// // LibreTranslate 免费开源翻译API
export const libreTranslateAPI: TranslationAPI = {
  name: 'LibreTranslate',
  requiresAuth: false,

  isAvailable: () => false, // 有跨域限制

  translate: async (text: string, from: string, to: string) => {
    const fromLang = from;
    const toLang = to;

    // 使用公共LibreTranslate实例
    const url = 'https://de.libretranslate.com/';

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        q: text,
        source: fromLang,
        target: toLang,
        format: 'text',
      }),
    });

    if (!response.ok) {
      throw new Error(`LibreTranslate API错误: ${response.status}`);
    }

    const data = await response.json();

    if (data.error) {
      throw new Error(`翻译失败: ${data.error}`);
    }

    return data.translatedText;
  },
};

// Google 翻译
export const googleTranslateAPI: TranslationAPI = {
  name: 'Google Translate',
  requiresAuth: false,

  isAvailable: () => true,

  translate: async (text: string, from: string, to: string) => {
    const fromLang = from === 'zh' ? 'zh-CN' : 'en';
    const toLang = to === 'zh' ? 'zh-CN' : 'en';

    // 使用免费的Google Translate代理服务
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${fromLang}&tl=${toLang}&dt=t&q=${encodeURIComponent(text)}`;

    try {
      const response = await fetch(url, {
        method: 'GET',
      });

      if (!response.ok) {
        throw new Error(`Google Translate请求失败: ${response.status}`);
      }

      const data = (await response.json()) as GoogleTranslateResponse;

      // Google 会把长句拆成多个片段放在 data[0] 里，
      // 只取 data[0][0][0] 会丢掉后续所有句子，必须拼接
      const chunks = data?.[0];
      if (Array.isArray(chunks)) {
        const segments = chunks
          .map((segment: unknown) => (Array.isArray(segment) ? segment[0] : ''))
          .filter((s: unknown): s is string => typeof s === 'string' && s.length > 0);

        if (segments.length > 0) {
          return decodeHtmlEntities(segments.join(''));
        }
      }

      throw new Error('Google Translate返回格式错误');
    } catch (error) {
      console.warn(`Google Translate代理 ${url} 请求失败:`, error);

      if (error instanceof Error) {
        throw error;
      }

      throw new Error('Google Translate服务暂时不可用');
    }
  },
};

export class TranslationManager {
  private apis: TranslationAPI[] = [myMemoryAPI, /**libreTranslateAPI,*/ googleTranslateAPI];

  getAvailableAPIs(): TranslationAPI[] {
    return this.apis.filter((api) => api.isAvailable());
  }

  async translate(text: string, from: string, to: string, currentAPIIndex: number = 0) {
    const available = this.getAvailableAPIs();

    if (available.length === 0) {
      throw new Error('没有可用的翻译服务, 请检查网络连接或API配置');
    }

    if (isNaN(currentAPIIndex)) {
      throw new Error('没有预设的的翻译服务, 请检查网络连接或API配置');
    }

    // 优先使用用户选定的服务；失败时按顺序降级到其它可用服务
    const ordered = [...available.slice(currentAPIIndex), ...available.slice(0, currentAPIIndex)];

    const errors: string[] = [];
    let quotaError: QuotaExceededError | null = null;

    for (const api of ordered) {
      try {
        const translatedText = await api.translate(text, from, to);

        // 获取详细翻译信息（音标、词性等）
        const detailedResult = await this.getDetailedTranslation(
          text,
          translatedText,
          from,
          api.name,
        );

        return {
          translatedText,
          detailedResult,
          service: api.name,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(`${api.name} 翻译失败:`, error);
        errors.push(`${api.name}: ${message}`);

        // 配额问题与网络故障不同：记录下来继续降级，全部失败时优先展示配额提示
        if (error instanceof QuotaExceededError) {
          quotaError = error;
        }
      }
    }

    // 保留各服务的真实失败原因，不要替换成「未知错误」
    if (quotaError) {
      throw quotaError;
    }

    throw new Error(errors.join(' | ') || '翻译失败');
  }

  async getDetailedTranslation(
    sourceText: string,
    translatedText: string,
    from: string,
    serviceName: string,
  ): Promise<DetailedTranslation> {
    try {
      // 判断是否为单词或短语（较短的文本才获取详细信息）
      const isShortText = sourceText.trim().split(/\s+/).length <= 3 && sourceText.length <= 50;

      if (!isShortText) {
        return {
          basicTranslation: translatedText,
          words: [],
          service: serviceName,
        };
      }

      // 获取源语言词汇详细信息
      const sourceWords = await DictionaryManager.getTextDetails(sourceText, from as 'en' | 'zh');

      return {
        basicTranslation: translatedText,
        words: sourceWords,
        service: serviceName,
      };
    } catch (error) {
      console.warn('获取详细翻译信息失败:', error);

      // 失败时返回基础翻译结果
      return {
        basicTranslation: translatedText,
        words: [],
        service: serviceName,
      };
    }
  }
}

export const translationManager = new TranslationManager();
