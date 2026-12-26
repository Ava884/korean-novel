// 自动更新韩文小说连载状态（连载 / 完结 / 停更）
// 数据源：books.json 中的 url / urls（RidiBooks、KakaoPage、Naver Series 官方页）
// 规则（方案 B）：
//   1. 官方标完结 -> 完结
//   2. 官方标休载（Naver 휴재 标签 / Ridi # 휴재 标签） -> 停更
//   3. 有固定连载周期：超过 14 天无正篇更新 -> 停更，否则连载
//      无固定连载周期：超过 30 天无正篇更新 -> 停更，否则连载
//   4. 抓取或解析失败时【保留原状态】，绝不把「抓不到」当成停更或完结。
//   5. 恢复更新后，下一轮会自动改回连载（双向自纠）。
// 本脚本不修改除 status 和 updated_at 以外的任何字段（updated_at 仅在 status 实际变化时刷新）。

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const BASE_PATH = resolve(process.cwd(), 'books.json');
const JS_PATH = resolve(process.cwd(), 'books.js');
const FETCH_TIMEOUT_MS = 25000;
const MAX_RETRIES = 3;

// 可调阈值（单位：天）
export const THRESHOLD_FIXED_DAYS = 14;
export const THRESHOLD_IRREGULAR_DAYS = 30;

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

export function isDryRun() {
  return process.env.DRY_RUN === '1' || process.argv.includes('--dry-run');
}

async function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function fetchText(url, extraHeaders = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  let lastErr;
  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': UA,
          'Accept-Language': 'ko-KR,ko;q=0.9,en;q=0.8',
          ...extraHeaders,
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 403) {
        throw new Error('HTTP 403 (禁止访问/人机验证，不重试)');
      }
      if (res.status === 404) {
        throw new Error(`HTTP 404 (永久失效，不重试)`);
      }
      if (res.status === 429 || res.status >= 500) {
        throw new Error(`HTTP ${res.status}`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) {
      lastErr = e;
      // 404 这类明确不存在的页面直接抛出，不浪费时间重试
      if (String(e.message).includes('不重试')) throw e;
      if (attempt < MAX_RETRIES) await sleep(1500 * attempt);
    }
  }
  throw lastErr || new Error('请求失败');
}

// 从 URL 列表中识别三平台链接，按优先级排序。
// 实测卡考与 Naver 在 GitHub Actions 直连畅通，且结论与 Ridi 交叉验证一致；
// Ridi 网页有 Cloudflare 浏览器指纹挑战，因此优先查卡考/Naver，仅在 Ridi 独占或前两源失败时查 Ridi。
export function extractSourceLinks(book) {
  const raw = [];
  if (Array.isArray(book.urls)) raw.push(...book.urls);
  if (book.url) raw.push(book.url);

  const found = { RidiBooks: [], KakaoPage: [], NaverSeries: [] };
  for (const u of raw) {
    const s = String(u || '').trim();
    let m;
    if ((m = s.match(/ridibooks\.com\/(?:library\/)?books\/(\d+)/))) {
      const id = m[1];
      if (!found.RidiBooks.some(x => x.id === id)) {
        found.RidiBooks.push({ platform: 'RidiBooks', id, url: `https://ridibooks.com/books/${id}` });
      }
    } else if ((m = s.match(/page\.kakao\.com\/content\/(\d+)/)) || (m = s.match(/[?&]series_id=(\d+)/))) {
      const id = m[1];
      if (!found.KakaoPage.some(x => x.id === id)) {
        found.KakaoPage.push({ platform: 'KakaoPage', id, url: `https://page.kakao.com/content/${id}` });
      }
    } else if ((m = s.match(/series\.naver\.com\/[^?\s]*\?[^\s]*productNo=(\d+)/)) || (m = s.match(/productNo=(\d+)/))) {
      const id = m[1];
      if (!found.NaverSeries.some(x => x.id === id)) {
        found.NaverSeries.push({ platform: 'NaverSeries', id, url: `https://series.naver.com/novel/detail.series?productNo=${id}` });
      }
    }
  }

  const order = ['KakaoPage', 'NaverSeries', 'RidiBooks'];
  return order.flatMap(p => found[p]);
}

function stripHtml(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ');
}

function findRecursive(root, predicate, maxDepth = 25) {
  const stack = [{ node: root, d: 0 }];
  while (stack.length) {
    const { node, d } = stack.pop();
    if (!node || typeof node !== 'object' || d > maxDepth) continue;
    if (!Array.isArray(node) && predicate(node)) return node;
    const vals = Array.isArray(node) ? node : Object.values(node);
    for (const v of vals) {
      if (v && typeof v === 'object') stack.push({ node: v, d: d + 1 });
    }
  }
  return null;
}

// ---------------- Ridi ----------------
export function parseRidi(html, id) {
  const text = stripHtml(html);
  let nextData = null;
  const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
  if (m) {
    try { nextData = JSON.parse(m[1]); } catch { /* fallback to text */ }
  }

  let info = null;
  if (nextData) {
    const holder = findRecursive(nextData, o => o.information && o.information.series && typeof o.information.series.isCompleted === 'boolean');
    if (holder) info = holder;
  }

  // 完结判断（必须明确拿到官方标识，识别不出就抛错换源，绝不默认当连载）
  let isCompleted = info ? info.information.series.isCompleted : null;
  if (isCompleted === null) {
    if (text.includes('# 연재완결')) isCompleted = true;
    else if (text.includes('# 연재중')) isCompleted = false;
  }
  if (isCompleted === null) {
    throw new Error('未能识别 Ridi 官方连载/完结标识，跳过此源');
  }

  // 官方休载：仅看关键词标签 # 휴재（不匹配公告里的「휴재 안내」）
  const officialHiatus = /#\s*휴재/.test(text);

  // 固定周期文本（如 "매주 (월, 화, 수, 목, 금) 18시"）
  let scheduleText = '';
  if (info && info.notice && Array.isArray(info.notice.schedules)) {
    scheduleText = info.notice.schedules.map(s => String((s && s.title) || '')).join(' ');
  }
  if (!scheduleText) {
    const sm = text.match(/매주\s*\(?[월화수목금토일,\s()~\-]+/);
    if (sm) scheduleText = sm[0];
  }
  const hasFixedSchedule = Boolean(
    scheduleText &&
    !/비정기|불규칙/.test(scheduleText) &&
    (/매일/.test(scheduleText) || /[월화수목금토일]/.test(scheduleText))
  );

  // 最新正篇更新日期：优先 __NEXT_DATA__ 的 publishInfo 中 text=업데이트
  let lastDateStr = '';
  if (nextData) {
    const pubHolder = findRecursive(nextData, o => Array.isArray(o.publishInfo) && o.publishInfo.some(x => x && x.text === '업데이트'));
    if (pubHolder) {
      const item = pubHolder.publishInfo.find(x => x && x.text === '업데이트');
      if (item && item.pubDate) lastDateStr = String(item.pubDate);
    }
  }
  if (!lastDateStr) {
    const dm = text.match(/업데이트\s*(\d{4}\.\d{2}\.\d{2})/);
    if (dm) lastDateStr = dm[1];
  }

  return {
    platform: 'RidiBooks',
    id: String(id),
    isCompleted: isCompleted === true,
    officialHiatus,
    hasFixedSchedule,
    scheduleLabel: scheduleText || '(无)',
    lastMs: parseDateKST(lastDateStr),
    lastDateStr,
  };
}

// ---------------- Ridi Markdown（经 r.jina.ai 公共阅读器读取，避开 Cloudflare 指纹挑战） ----------------
export function parseRidiMarkdown(md, id) {
  if (!md || !md.includes('Markdown Content:')) throw new Error('Ridi Markdown 内容无效');
  const kwPos = md.indexOf('## 이 작품의 키워드');
  const header = kwPos > 0 ? md.slice(0, kwPos) : md.slice(0, 8000);
  const kwSection = kwPos > 0 ? md.slice(kwPos, kwPos + 900) : '';

  // 关键词标签在 Markdown 里无空格，形如 #연재완결 / #연재중 / #휴재
  let isCompleted = null;
  if (kwSection.includes('#연재완결') || kwSection.includes('# 연재완결')) isCompleted = true;
  else if (kwSection.includes('#연재중') || kwSection.includes('# 연재중')) isCompleted = false;
  if (isCompleted === null) throw new Error('Ridi Markdown 未识别到官方连载/完结关键词');

  const officialHiatus = kwSection.includes('#휴재') || kwSection.includes('# 휴재');

  // 周期行：头部区域独立成行的 매주 ... / 매일 ...
  let scheduleLabel = '';
  const sm = header.match(/^\s*\*?\s*(매주[^\n]+)$/m) || header.match(/^\s*\*?\s*(매일[^\n]*)$/m);
  if (sm) scheduleLabel = sm[1].trim();
  const hasFixedSchedule = Boolean(
    scheduleLabel &&
    !/비정기|불규칙/.test(scheduleLabel) &&
    (/매일/.test(scheduleLabel) || /[월화수목금토일]/.test(scheduleLabel))
  );

  // 日期行：形如 "2026.12.25 업데이트"
  let lastDateStr = '';
  const dm = header.match(/(\d{4}\.\d{2}\.\d{2})\s*업데이트/);
  if (dm) lastDateStr = dm[1];

  return {
    platform: 'RidiBooks',
    id: String(id),
    isCompleted,
    officialHiatus,
    hasFixedSchedule,
    scheduleLabel: scheduleLabel || '(无)',
    lastMs: parseDateKST(lastDateStr),
    lastDateStr,
  };
}

// ---------------- KakaoPage ----------------
export function parseKakao(overviewJsonText) {
  const j = JSON.parse(overviewJsonText);
  const c = j && j.result && j.result.content;
  if (!c || !c.series_id) throw new Error('卡考返回缺少作品数据');
  if (c.category !== '웹소설') throw new Error(`卡考链接非小说分类（${c.category || '未知'}），跳过此源`);

  if (c.on_issue !== 'Y' && c.on_issue !== 'N') {
    throw new Error(`卡考 on_issue 字段异常（${c.on_issue}），跳过此源`);
  }
  const isCompleted = c.on_issue === 'N';
  const p = String(c.pub_period || '').trim();
  const hasFixedSchedule = Boolean(p && !/비정기|불규칙/.test(p) && (/매일/.test(p) || /[월화수목금토일]/.test(p)));
  const lastDateStr = String(c.last_slide_added_dt || '').slice(0, 10);

  return {
    platform: 'KakaoPage',
    id: String(c.series_id),
    isCompleted,
    // 卡考休载由 14/30 天无正篇更新规则兜底识别（pub_period / on_issue 中无稳定休载字段）
    officialHiatus: false,
    hasFixedSchedule,
    scheduleLabel: p || '(无)',
    lastMs: parseDateKST(c.last_slide_added_dt),
    lastDateStr,
  };
}

// ---------------- Naver Series ----------------
export async function parseNaver(detailHtml, id, fetchImpl = fetchText) {
  // 优先取作品信息列表 info_lst 的第一个标签值（官方状态位，不受「关联内容」广告链接干扰）
  let statusLabel = '';
  const im = detailHtml.match(/class="[^"]*info_lst[^"]*"[\s\S]{0,300}?<li[^>]*>\s*<span[^>]*>([^<]+)<\/span>/);
  if (im) statusLabel = im[1].trim();
  if (!['완결', '연재중', '휴재'].includes(statusLabel)) {
    // 兜底1：meta description 开头形如 "829 화 완결, ..."
    const mm = detailHtml.match(/<meta[^>]*name="description"[^>]*content="([^"]+)"/i);
    const desc = mm ? mm[1] : '';
    const dm = desc.match(/^\s*\d+\s*화\s+(완결|연재중|휴재)/);
    if (dm) statusLabel = dm[1];
  }
  if (!['완결', '연재중', '휴재'].includes(statusLabel)) {
    // 兜底2：文本「공유 ... 완결/연재중/휴재」短窗口内匹配
    const text = stripHtml(detailHtml);
    const sm = text.match(/공유\s+(?:연관\s*콘텐츠\s+\S+\s+)?(휴재|완결|연재중)\s/);
    if (sm) statusLabel = sm[1];
  }
  if (!['완결', '연재중', '휴재'].includes(statusLabel)) {
    throw new Error('未能识别 Naver 官方状态标签（완결/연재중/휴재），跳过此源');
  }

  const totalMatch = detailHtml.match(/nTotalCount\s*:\s*(\d+)/);
  const totalCount = totalMatch ? Number(totalCountSafe(totalMatch[1])) : 999999;

  let lastMs = null;
  let lastDateStr = '';

  if (statusLabel !== '완결' && statusLabel !== '휴재') {
    // 未完结时去正篇列表接口取最新一话的上架日期
    const listUrl = `https://series.naver.com/novel/volumeList.series?productNo=${encodeURIComponent(id)}&sortOrder=DESC&totalCount=${totalCount}`;
    const raw = await fetchImpl(listUrl);
    const lj = JSON.parse(raw);
    const arr = (lj && lj.resultData) || [];
    if (!arr.length) throw new Error('Naver 正篇列表为空，无法确认更新时间');
    // 按 seriesNo 取最大的一话，防止返回顺序差异
    const latest = arr.reduce((a, b) => ((b.seriesNo || 0) > (a.seriesNo || 0) ? b : a), arr[0]);
    const ds = String(latest.lastVolumeUpdateDate || latest.registerDate || '');
    lastDateStr = ds.slice(0, 10);
    lastMs = parseDateKST(ds);
    if (!lastMs) throw new Error('Naver 正篇日期解析失败');
  }

  return {
    platform: 'NaverSeries',
    id: String(id),
    statusLabelRaw: statusLabel,
    isCompleted: statusLabel === '완결',
    officialHiatus: statusLabel === '휴재',
    // Naver 详情页无稳定公开的周课表字段，未完结统一走 30 天规则
    hasFixedSchedule: false,
    scheduleLabel: statusLabel,
    lastMs,
    lastDateStr,
  };
}

function totalCountSafe(s) {
  const n = parseInt(s, 10);
  return Number.isFinite(n) && n > 0 ? n : 999999;
}

export function parseDateKST(s) {
  if (!s) return null;
  const str = String(s).trim();
  let ms = NaN;
  if (/^\d{4}\.\d{2}\.\d{2}$/.test(str)) {
    ms = Date.parse(str.replace(/\./g, '-') + 'T00:00:00+09:00');
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    ms = Date.parse(str + 'T00:00:00+09:00');
  } else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(str)) {
    ms = Date.parse(str.replace(' ', 'T') + '+09:00');
  } else {
    ms = Date.parse(str);
  }
  return Number.isFinite(ms) ? ms : null;
}

// 根据抓取结果套用方案 B 规则；信息不足返回 null（表示保留原状态）
export function decideStatus(parsed, nowMs = Date.now()) {
  if (parsed.isCompleted) return { status: '完结', reason: '官方标完结' };
  if (parsed.officialHiatus) return { status: '停更', reason: '官方标休载(휴재)' };
  if (!parsed.lastMs) return null;
  const daysThreshold = parsed.hasFixedSchedule ? THRESHOLD_FIXED_DAYS : THRESHOLD_IRREGULAR_DAYS;
  const diffMs = nowMs - parsed.lastMs;
  const days = diffMs / 86400000;
  const scheduleKind = parsed.hasFixedSchedule ? `有固定周期(${parsed.scheduleLabel})` : `无固定周期(${parsed.scheduleLabel})`;
  if (diffMs > daysThreshold * 86400000) {
    return { status: '停更', reason: `${scheduleKind}，已 ${days.toFixed(1)} 天未更正篇 > ${daysThreshold}天` };
  }
  return { status: '连载', reason: `${scheduleKind}，距今 ${days.toFixed(1)} 天未超 ${daysThreshold}天` };
}

async function fetchOneSource(src) {
  if (src.platform === 'RidiBooks') {
    // 先尝试直连（若环境未被 Cloudflare 指纹拦截则最快，403 不会重试直接抛出）；
    // 失败后走 r.jina.ai 公共阅读器读取 Markdown 兜底（浏览器渲染，无需密钥）。
    try {
      const html = await fetchText(src.url, {}, 20000);
      return parseRidi(html, src.id);
    } catch (directErr) {
      const jinaUrl = `https://r.jina.ai/${src.url}`;
      const md = await fetchText(jinaUrl, { Accept: 'text/plain, */*' }, 60000);
      if (!md.includes('Markdown Content:') || !md.includes('## 이 작품의 키워드')) {
        throw new Error(`Ridi 直连失败且 jina 返回异常（直连错误: ${String(directErr && directErr.message || directErr).slice(0, 50)}）`);
      }
      const parsed = parseRidiMarkdown(md, src.id);
      parsed.viaJina = true;
      return parsed;
    }
  }
  if (src.platform === 'KakaoPage') {
    const url = `https://bff-page.kakao.com/api/gateway/api/v1/content/overview?series_id=${encodeURIComponent(src.id)}`;
    const txt = await fetchText(url, { Origin: 'https://page.kakao.com', Referer: 'https://page.kakao.com/' });
    return parseKakao(txt);
  }
  if (src.platform === 'NaverSeries') {
    const html = await fetchText(src.url);
    return await parseNaver(html, src.id);
  }
  throw new Error('未知平台');
}

async function evaluateBook(book, nowMs) {
  const sources = extractSourceLinks(book);
  if (!sources.length) return { ok: false, oldStatus: book.status, error: 'books.json 中无可用三平台链接' };

  const errs = [];
  for (const src of sources) {
    try {
      const parsed = await fetchOneSource(src);
      const decision = decideStatus(parsed, nowMs);
      if (decision) {
        return {
          ok: true,
          oldStatus: book.status,
          newStatus: decision.status,
          reason: decision.reason,
          platform: parsed.viaJina ? src.platform + '+jina' : src.platform,
          url: src.url,
          lastDate: parsed.lastDateStr || (parsed.isCompleted ? '(完结无需日期)' : ''),
          schedule: parsed.scheduleLabel,
        };
      }
      errs.push(`${src.platform}: 状态已解析但缺少正篇日期，跳过此源`);
    } catch (e) {
      errs.push(`${src.platform}: ${String(e && e.message || e).slice(0, 120)}`);
    }
    await sleep(400);
  }
  return { ok: false, oldStatus: book.status, error: errs.join(' | ') };
}

// 与 sync.mjs 完全一致的序列化方式
function serializeBooksJs(publicBooks) {
  const json = JSON.stringify(publicBooks)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return 'window.__BOOKS__ = ' + json + ';\n';
}

function fingerprintWithoutUpdatedAt(book) {
  const { updated_at: _ignored, ...rest } = book;
  return JSON.stringify(rest);
}

export async function main() {
  if (!existsSync(BASE_PATH)) throw new Error('找不到 books.json');
  const books = JSON.parse(readFileSync(BASE_PATH, 'utf8'));
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  console.log(`开始检查 ${books.length} 本书的状态（规则：官方完结→完结；官方休载→停更；有固定周期 ${THRESHOLD_FIXED_DAYS} 天无正篇→停更；无固定周期 ${THRESHOLD_IRREGULAR_DAYS} 天无正篇→停更）`);

  // 并发 3 本一批，温和抓取
  const results = new Array(books.length);
  const CONCURRENCY = 3;
  for (let i = 0; i < books.length; i += CONCURRENCY) {
    const slice = books.slice(i, i + CONCURRENCY);
    const settled = await Promise.allSettled(slice.map(b => evaluateBook(b, nowMs)));
    settled.forEach((s, idx) => {
      const pos = i + idx;
      results[pos] = s.status === 'fulfilled' ? s.value : { ok: false, oldStatus: books[pos].status, error: String(s.reason && s.reason.message || s.reason) };
    });
    await sleep(800);
  }

  const changed = [];
  const unchanged = [];
  const failed = [];

  books.forEach((b, i) => {
    const r = results[i];
    if (!r.ok) {
      failed.push({ book: b, r });
      console.log(`  [保留原状态] ${b.id} ${b.title_zh || b.title_ko}：当前=${b.status}（抓取失败: ${r.error}）`);
      return;
    }
    if (r.newStatus !== b.status) {
      const beforeFp = fingerprintWithoutUpdatedAt(b);
      b.status = r.newStatus;
      if (fingerprintWithoutUpdatedAt(b) !== beforeFp) {
        b.updated_at = nowIso;
      }
      changed.push({ b, r });
      console.log(`  [变更] ${b.id} 《${b.title_zh || b.title_ko}》 ${r.oldStatus} -> ${r.newStatus} | 来源 ${r.platform} | 最后正篇 ${r.lastDate || '-'} | 依据: ${r.reason}`);
    } else {
      unchanged.push({ b, r });
      console.log(`  [不变] ${b.id} 《${b.title_zh || b.title_ko}》 ${b.status} | 来源 ${r.platform} | 最后正篇 ${r.lastDate || '-'} | ${r.reason}`);
    }
  });

  console.log(`\n汇总：变更 ${changed.length} 本，保持不变 ${unchanged.length} 本，抓取失败保留原状态 ${failed.length} 本。`);

  // 如果一本书都没成功解析（大概率平台封了 runner IP 或网络故障），退出码 1 报警，且不写文件
  if (changed.length + unchanged.length === 0) {
    console.error('本次没有任何一本书成功获取状态，已中止且不修改文件。');
    process.exitCode = 1;
    return;
  }

  if (isDryRun()) {
    console.log('DRY RUN 模式：未写入任何文件。');
    return;
  }

  if (changed.length > 0) {
    const publicBooks = books.map(b => {
      if (b.verified !== '已核实') return b;
      const { url: _u, urls: _us, ...rest } = b;
      return { ...rest, url: '', urls: [] };
    });
    writeFileSync(BASE_PATH, JSON.stringify(books, null, 2) + '\n', 'utf8');
    writeFileSync(JS_PATH, serializeBooksJs(publicBooks), 'utf8');
    console.log('已写入 books.json 和 books.js');
  } else {
    console.log('状态无变化，不写文件（避免无意义提交）');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => {
    console.error(e);
    process.exit(1);
  });
}
