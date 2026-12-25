// 飞书多维表格 → books.json 自动同步脚本（在 GitHub Actions 中运行）
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const BASE_PATH = 'books.json';
const DEFAULT_WHITELIST = [
  'page.kakao.com',
  'ridibooks.com',
  'series.naver.com',
  'link.ridi.com',
  'link-page.kakao.com',
];
const DEFAULT_THRESHOLD_DAYS = 8;
const FETCH_TIMEOUT_MS = 30000;

export function parseWhitelist(raw) {
  const s = String(raw ?? '').trim();
  let list = DEFAULT_WHITELIST;
  if (s) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed) && parsed.length) list = parsed;
      else throw new Error('WHITELIST_DOMAINS 需为非空 JSON 数组');
    } catch (e) {
      throw new Error(`WHITELIST_DOMAINS 解析失败: ${e.message}`);
    }
  }
  return [...new Set(
    list
      .map(d => String(d ?? '').trim().toLowerCase().replace(/^\.+/, ''))
      .filter(Boolean)
  )];
}

export function parseThresholdDays(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return DEFAULT_THRESHOLD_DAYS;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_THRESHOLD_DAYS;
}

// 有效纠错满多少条标「有争议」（反馈需在飞书反馈表里被标为「有效」才计入）
const CORRECTION_THRESHOLD = 1;

// 平台名归一化（表单里可能写成 RidiBooks / ridibooks 等大小写变体）
const PLATFORM_MAP = {
  kakaopage: 'KakaoPage', 'page.kakao.com': 'KakaoPage', kakao: 'KakaoPage',
  ridibooks: 'RidiBooks', 'ridibooks.com': 'RidiBooks', ridi: 'RidiBooks',
  naverseries: 'NaverSeries', 'series.naver.com': 'NaverSeries', naver: 'NaverSeries',
};
export function canonPlatform(v) {
  const s = str(v);
  if (!s) return '';
  return PLATFORM_MAP[normalize(s).replace(/\s+/g, '')] || s;
}

// 字段名（与飞书表列名保持一致）
const F = {
  submitTitle: '韩文书名',
  submitUrl: '平台链接',
  submitPlatform: '连载平台',
  submitZh: '中文译名',
  submitStatus: '状态',
  submitDeriv: '衍生',
  submitTime: '提交时间',
  submitReview: '审核',
  feedbackTarget: '书名',
  feedbackAction: '操作类型',
  feedbackStatus: '处理',
  feedbackNote: '问题描述',
};

export function str(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.trim();
  if (Array.isArray(v)) {
    // 飞书富文本单元格会返回 [{ type: 'text', text: '...' }, ...] 片段数组：
    // 直接拼接以保留内部换行且不把单个词拆开，再整体 trim
    const isRichSegments = v.length > 0 && v.every(x => x && typeof x === 'object' && !Array.isArray(x) && 'text' in x);
    if (isRichSegments) {
      return v.map(x => String(x.text ?? '')).join('').trim();
    }
    return v.map(x => str(x)).filter(Boolean).join(' ');
  }
  if (typeof v === 'object') {
    if (v.text != null) return String(v.text).trim();
    if (v.value != null) return str(v.value);
  }
  return String(v).trim();
}
export function listOf(v) {
  if (v == null) return [];
  if (Array.isArray(v)) return v.map(x => str(x)).filter(Boolean);
  const s = str(v);
  return s ? [s] : [];
}
// 文本字段可能是“带标题的超链接”富文本：把 text 和 link 都拼出来，供提取 URL
export function fieldText(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) return v.map(fieldText).filter(Boolean).join(' ');
  if (typeof v === 'object') {
    const parts = [];
    if (v.link) parts.push(String(v.link));
    if (v.url) parts.push(String(v.url));
    if (v.href) parts.push(String(v.href));
    if (v.text != null) parts.push(String(v.text));
    else if (v.value != null) parts.push(fieldText(v.value));
    return parts.join(' ');
  }
  return String(v);
}

export function hostOf(url) {
  try {
    const s = String(url).trim();
    if (!s) return '';
    const u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.hostname.toLowerCase();
  } catch { return ''; }
}
export function allowed(url, whitelist = DEFAULT_WHITELIST) {
  const h = hostOf(url);
  if (!h) return false;
  return whitelist.some(d => h === d || h.endsWith('.' + d));
}

// 去除常见追踪/视图参数，保留真实作品 ID 参数（如 NaverSeries productNo、Kakao series_id）
const TRACKING_PARAMS = new Set([
  '_rdt_sid', '_rdt_idx', 'rdt_cid', 'tab_type', 'fbclid', 'gclid',
]);
export function key(url) {
  const s = String(url || '').trim();
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      const kl = k.toLowerCase();
      if (kl.startsWith('utm_') || TRACKING_PARAMS.has(kl)) continue;
      kept.push([k, v]);
    }
    kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
    const search = kept.length ? '?' + new URLSearchParams(kept).toString() : '';
    // 协议统一按 https 归一化、域名不区分大小写、末尾斜杠忽略
    return u.hostname.toLowerCase() + u.pathname.replace(/\/+$/, '') + search;
  } catch {
    return s + '|' + hostOf(s);
  }
}

function cleanUrlToken(s) {
  return String(s || '')
    .trim()
    .replace(/^[《<（(【\[「"'`]+/, '')
    .replace(/[》>）)】\]」"'`。.,，;；]+$/, '');
}

// 平台链接：多个用 空格 / 换行 / 分号 / 竖线 / 顿号 / 逗号 隔开都行；也兼容“链接：https://...”紧贴文字的粘贴形态
export function parseUrls(raw, whitelist = DEFAULT_WHITELIST) {
  const text = String(raw || '');
  const candidates = [];
  // 先抓取带协议的显式链接（避免前面紧贴中文/冒号导致切分失败）
  const explicitRe = /https?:\/\/[^\s,，;；、|｜《》<>（）()【】\[\]「」"'`]+/gi;
  let m;
  while ((m = explicitRe.exec(text)) !== null) {
    candidates.push(cleanUrlToken(m[0]));
  }
  // 再按分隔符提取不带协议的裸域名链接（如 ridibooks.com/books/123）
  const remainder = text.replace(explicitRe, ' ');
  const tokens = remainder
    .split(/[\s,，;；、|｜]+/)
    .map(cleanUrlToken)
    .filter(Boolean);
  for (const tk of tokens) {
    if (!/[a-z0-9]/i.test(tk) || !tk.includes('.')) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(tk) && !/^https?:/i.test(tk)) continue;
    candidates.push(/^https?:\/\//i.test(tk) ? tk : 'https://' + tk);
  }
  const out = [];
  const seenKeys = new Set();
  for (const u of candidates) {
    if (!u || !hostOf(u) || !allowed(u, whitelist)) continue;
    const k = key(u);
    if (seenKeys.has(k)) continue;
    seenKeys.add(k);
    out.push(u);
  }
  return out;
}

// 「中文译名」一格可写多个：用书名号《》包起来的内容作为完整译名保留（内部 / 、不被拆）；
// 书名号之外的文本按 / 、／ 或换行拆，兼容《主译名》/ 别名2 混写
export function splitZhNames(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  const names = [];
  const re = /《([^《》]+)》/g;
  let last = 0;
  let m;
  const pushPlain = chunk => {
    for (const part of chunk.split(/[\n\r、／/]+/)) {
      const cleaned = part.replace(/[《》]/g, '').trim();
      if (cleaned) names.push(cleaned);
    }
  };
  while ((m = re.exec(s)) !== null) {
    if (m.index > last) pushPlain(s.slice(last, m.index));
    const q = m[1].trim();
    if (q) names.push(q);
    last = re.lastIndex;
  }
  if (last < s.length) pushPlain(s.slice(last));
  return [...new Set(names)];
}

export function ts(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? (v > 1e12 ? v : v * 1000) : 0;
  if (typeof v === 'object') {
    if (Array.isArray(v)) return v.length ? ts(v[0]) : 0;
    if (v.value != null) return ts(v.value);
    if (v.text != null) return ts(v.text);
    return 0;
  }
  const s = String(v).trim();
  if (!s) return 0;
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    return n > 1e12 ? n : n * 1000;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

export function normalize(s) {
  return String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  const text = await res.text();
  let j;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error(`飞书接口返回非 JSON (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    throw new Error(`飞书接口 HTTP ${res.status}: ${JSON.stringify(j)}`);
  }
  return j;
}

async function getToken(cfg) {
  if (!cfg.appId || !cfg.appSecret) {
    throw new Error('缺少必需的环境变量 FEISHU_APP_ID 或 FEISHU_APP_SECRET');
  }
  const j = await fetchJson('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }),
  });
  if (j.code !== 0) throw new Error('获取 tenant_access_token 失败: ' + JSON.stringify(j));
  return j.tenant_access_token;
}

async function listRecords(cfg, token, tableId) {
  if (!cfg.appToken) throw new Error('缺少必需的环境变量 FEISHU_APP_TOKEN');
  const out = [];
  let pageToken = '';
  do {
    const url = `https://open.feishu.cn/open-apis/bitable/v1/apps/${encodeURIComponent(cfg.appToken)}/tables/${encodeURIComponent(tableId)}/records?page_size=200&automatic_fields=true` +
      (pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : '');
    const j = await fetchJson(url, { headers: { Authorization: `Bearer ${token}` } });
    if (j.code !== 0) throw new Error('读取记录失败: ' + JSON.stringify(j));
    const d = j.data || {};
    out.push(...(d.items || []));
    pageToken = d.has_more ? d.page_token : '';
  } while (pageToken);
  return out;
}

function fingerprintWithoutUpdatedAt(book) {
  const { updated_at: _ignored, ...rest } = book;
  return JSON.stringify(rest);
}

export function syncBooks({
  base = [],
  subs = [],
  feeds = [],
  whitelist = DEFAULT_WHITELIST,
  thresholdDays = DEFAULT_THRESHOLD_DAYS,
  now = Date.now(),
}) {
  const nowIso = new Date(now).toISOString();

  const allBooks = base.map(b => {
    const urls = (Array.isArray(b.urls) && b.urls.length) ? b.urls.slice() : (b.url ? [b.url] : []);
    const platforms = [...new Set((b.platforms || []).map(canonPlatform).filter(Boolean))];
    const copy = {
      ...b,
      urls,
      platforms,
      derivatives: Array.isArray(b.derivatives) ? b.derivatives.slice() : [],
    };
    if (Array.isArray(b.title_zh_aliases)) copy.title_zh_aliases = b.title_zh_aliases.slice();
    if (Array.isArray(b.feedbacks)) copy.feedbacks = b.feedbacks.map(x => ({ ...x }));
    return copy;
  });

  // 记录每本已有书的初始内容指纹与原始 updated_at，避免无实质变化时反复刷新 updated_at 导致无意义提交
  const initialState = new Map();
  for (const b of allBooks) {
    initialState.set(b, {
      fp: fingerprintWithoutUpdatedAt(b),
      updated_at: b.updated_at,
    });
  }

  const titleIndex = new Map();
  for (const b of allBooks) titleIndex.set(normalize(b.title_ko), b);
  const knownUrls = new Set();
  for (const b of allBooks) for (const u of b.urls) knownUrls.add(key(u));

  const rejected = [];
  const warnings = [];
  const accepted = [];
  const removed = new Set();
  const reviewStats = { approved: 0, rejected: 0 };
  let blankRows = 0;

  // 1) 处理提交表
  for (const s of subs) {
    const fld = s.fields || {};
    const title = str(fld[F.submitTitle]);
    const rawUrl = fieldText(fld[F.submitUrl]);
    const urls = parseUrls(rawUrl, whitelist);
    const zhParts = splitZhNames(str(fld[F.submitZh]));
    const titleZh = zhParts[0] || '';
    const zhAliases = [...new Set(zhParts.slice(1))];
    const review = str(fld[F.submitReview]); // 「审核」列：'通过' / '不通过' / 空

    // 完全空白的行（表格里点 + 新建、或表单误提交）：直接跳过，不算拒绝、不写进日志
    if (!title && !rawUrl && !str(fld[F.submitZh]) && !review) {
      blankRows++;
      continue;
    }

    const tNorm = normalize(title);
    const existing = title ? titleIndex.get(tNorm) : null;

    // 审核=不通过：只作废这一行投稿（新投稿不收录、同名补充不合并）。
    // 唯一会删除书的情况：这本书正是由这一行提交创建的（id 为 s_<record_id>），整本移除；
    // 由别的记录/基础书库创建的同名已有书一律不受影响。
    if (review === '不通过') {
      reviewStats.rejected++;
      const ownId = s.record_id ? 's_' + s.record_id : '';
      if (existing && ownId && existing.id === ownId) {
        removed.add(existing);
        titleIndex.delete(tNorm);
      } else {
        rejected.push({ reason: existing ? '审核不通过，仅作废此行（不影响同名已有书）' : '审核不通过，未收录', title, rawUrl });
      }
      continue;
    }

    // 新投稿必须有书名和命中白名单的链接；但“同名补充”允许链接留空，只补译名/衍生/状态等
    if (!existing && (!title || !rawUrl || urls.length === 0)) {
      rejected.push({ reason: '书名缺失或链接不在白名单', title, rawUrl });
      continue;
    }

    // 优先用飞书记录自带的创建时间（不受「最后更新时间」列被改动的影响），再退回表里的「提交时间」列
    const t = ts(s.created_time) || ts(fld[F.submitTime]) || now;
    const days = (now - t) / 86400000;

    // 同名书：视为“补充链接/译名/别名”，合并进已有条目，不新建
    if (existing) {
      if (urls.length === 0) {
        // 没填链接或链接不在白名单：仍按同名补充合并，但日志里留一条警告方便排查
        warnings.push({ reason: '未填写链接，疑似同名补充内容', title, rawUrl });
      }
      // 审核=通过：立刻转已核实，不用等天数
      if (review === '通过') {
        reviewStats.approved++;
        if (existing.verified !== '已核实') {
          existing.verified = '已核实';
        }
      }
      const existingUrlKeys = new Set(existing.urls.map(key));
      for (const u of urls) {
        const k = key(u);
        if (!existingUrlKeys.has(k)) {
          existing.urls.push(u);
          existingUrlKeys.add(k);
        }
        knownUrls.add(k);
      }
      if (!existing.url && existing.urls.length) existing.url = existing.urls[0];
      // 同名补充了新平台链接时，把新平台也并进已有条目（否则卡片上缺对应平台徽标）
      {
        const curPlats = Array.isArray(existing.platforms) ? existing.platforms.slice() : [];
        for (const p of listOf(fld[F.submitPlatform]).map(canonPlatform).filter(Boolean)) {
          if (!curPlats.includes(p)) curPlats.push(p);
        }
        if (curPlats.length) existing.platforms = curPlats;
      }
      // 衍生 / 状态：以提交表这一行当前填的为准（多选以勾选结果为准，清空则保留旧值不动）
      {
        const deriv = listOf(fld[F.submitDeriv]);
        if (deriv.length) existing.derivatives = deriv;
        const st = str(fld[F.submitStatus]);
        if (st) existing.status = st;
      }
      // 合并中文译名：原主译名为空则补为主译名；其余不重复译名并入又名
      if (zhParts.length) {
        let restZh = zhParts;
        if (!str(existing.title_zh) && titleZh) {
          existing.title_zh = titleZh;
          restZh = zhParts.slice(1);
        }
        const mainZhNorm = normalize(existing.title_zh);
        const cur = Array.isArray(existing.title_zh_aliases) ? existing.title_zh_aliases.slice() : [];
        const curNorm = new Set(cur.map(normalize));
        let aliasAdded = false;
        for (const a of restZh) {
          const an = normalize(a);
          if (!an || an === mainZhNorm || curNorm.has(an)) continue;
          cur.push(a);
          curNorm.add(an);
          aliasAdded = true;
        }
        if (aliasAdded) existing.title_zh_aliases = cur;
      }
      continue;
    }

    if (urls.some(u => knownUrls.has(key(u)))) {
      rejected.push({ reason: '重复提交', title, rawUrl });
      continue;
    }

    const entry = {
      id: 's_' + (s.record_id || `${now}_${accepted.length}`),
      title_ko: title,
      title_zh: titleZh,
      title_zh_aliases: zhAliases,
      platforms: [...new Set(listOf(fld[F.submitPlatform]).map(canonPlatform).filter(Boolean))],
      status: str(fld[F.submitStatus]) || '未知',
      derivatives: listOf(fld[F.submitDeriv]),
      url: urls[0],
      urls,
      verified: (review === '通过' || days >= thresholdDays) ? '已核实' : '待核实',
      disputed: false,
      submitted_at: new Date(t).toISOString(),
      updated_at: nowIso,
    };
    if (review === '通过') reviewStats.approved++;
    accepted.push(entry);
    titleIndex.set(tNorm, entry);
    for (const u of urls) knownUrls.add(key(u));
  }

  const books = [...allBooks, ...accepted].filter(b => !removed.has(b));

  // 2) 处理反馈表：目标可以填 韩文书名 或 平台链接；
  //    只有「处理 = 有效」的反馈才计入/展示，「忽略」或留空一律不计
  const byTitle = new Map(); // 韩文书名
  const byZh = new Map();    // 中文译名（主译名 + 又名）；反馈表里有人会直接填中文名，作为兜底匹配
  const byUrl = new Map();
  for (const b of books) {
    byTitle.set(normalize(b.title_ko), b);
    for (const zh of [b.title_zh, ...(Array.isArray(b.title_zh_aliases) ? b.title_zh_aliases : [])]) {
      const k = normalize(zh);
      if (k && !byZh.has(k)) byZh.set(k, b);
    }
    for (const u of (b.urls || [])) byUrl.set(key(u), b);
  }
  const fbByBook = new Map();
  const unmatchedFeedbacks = [];
  for (const f of feeds) {
    const fld = f.fields || {};
    const targetRaw = fieldText(fld[F.feedbackTarget]);
    const target = str(fld[F.feedbackTarget]);
    if (!target && !targetRaw.trim()) continue;
    if (str(fld[F.feedbackStatus]) !== '有效') continue;
    const actions = listOf(fld[F.feedbackAction]);
    // 反馈表只保留「纠错」；「补充」已撤（译名/衍生/状态等结构化补充走提交表的同名合并），
    // 填了「补充」的反馈也不计入、不展示
    const type = actions.includes('纠错') ? '纠错' : '';
    if (!type) continue;
    let book = null;
    // 先从富文本/原文中提取 URL 匹配（兼容飞书自动把链接转成带标题超链接的情况）
    for (const u of parseUrls(targetRaw, whitelist)) {
      book = byUrl.get(key(u));
      if (book) break;
    }
    if (!book && (/^https?:\/\//i.test(target) || (/\./.test(target) && hostOf(target)))) {
      book = byUrl.get(key(target));
    }
    // 书名匹配：先韩文书名，再中文译名/又名（去掉用户顺手带上的书名号）
    const targetKey = normalize(target)
      .replace(/^[《<「【]+/, '')
      .replace(/[》>」】]+$/, '')
      .trim();
    if (!book && targetKey) book = byTitle.get(targetKey) || byZh.get(targetKey);
    if (!book) {
      unmatchedFeedbacks.push({ target: target || targetRaw.trim(), type, note: str(fld[F.feedbackNote]) });
      continue;
    }
    if (!fbByBook.has(book)) fbByBook.set(book, []);
    fbByBook.get(book).push({ type, text: str(fld[F.feedbackNote]).replace(/\s+/g, ' ') });
  }

  // 3) 把有效反馈应用到各书
  for (const b of books) {
    const fb = fbByBook.get(b) || [];
    const corrections = fb.filter(x => x.type === '纠错').length;
    const notes = [];
    const seen = new Set();
    for (const x of fb) {
      // 备注为空的纠错也保留一条（text 为空字符串），否则「有争议」徽标没有任何说明来源；
      // 前端会把空 text 显示为「未填写说明」。空备注的多条纠错合并成一条。
      const k = x.type + '\u0000' + x.text;
      if (seen.has(k)) continue;
      seen.add(k);
      notes.push({ type: x.type, text: x.text });
    }
    b.feedbacks = notes;

    const disputed = corrections >= CORRECTION_THRESHOLD;
    b.disputed = disputed;

    if (disputed && b.verified === '已核实') {
      // 已核实被有效纠错：退回待核实，等处理反馈（标忽略）或人工复核
      b.verified = '待核实';
      b.reverted_by_dispute = true;
    } else if (!disputed && b.reverted_by_dispute) {
      // 争议撤销（反馈被标忽略或删掉）后恢复到争议前的已核实，不再重新等天数
      delete b.reverted_by_dispute;
      if (b.verified === '待核实') {
        b.verified = '已核实';
      }
    }
  }

  // 4) 待核实满 N 天自动转已核实：全量扫描 books.json，不依赖飞书提交表的记录是否还在；
  //    有争议的书不自动转正，停在待核实等人工处理反馈（或提交表点「通过」）
  for (const b of books) {
    if (b.verified !== '待核实' || b.disputed) continue;
    const submittedAt = Date.parse(b.submitted_at || '');
    if (Number.isFinite(submittedAt) && now - submittedAt >= thresholdDays * 86400000) {
      b.verified = '已核实';
    }
  }

  // 仅当已有条目的最终内容确实发生变化时才刷新 updated_at，避免「审核=通过 + 有效纠错」等场景每轮空提交
  for (const b of books) {
    const init = initialState.get(b);
    if (!init) continue;
    const changed = fingerprintWithoutUpdatedAt(b) !== init.fp;
    b.updated_at = changed ? nowIso : init.updated_at;
  }

  // 链接只用于核实「这本书是否真实存在」：已核实的书不再对外展示链接。
  // books.json 仍保留完整链接（管理员核对、争议回退时都要用），只有前端读取的 books.js 里清空。
  const hiddenLinks = books.filter(b => b.verified === '已核实').length;
  const publicBooks = books.map(b => {
    if (b.verified !== '已核实') return b;
    const { url: _u, urls: _us, ...rest } = b;
    return { ...rest, url: '', urls: [] };
  });

  return {
    books,
    publicBooks,
    stats: {
      baseCount: allBooks.length,
      acceptedCount: accepted.length,
      removedCount: removed.size,
      rejected,
      warnings,
      unmatchedFeedbacks,
      blankRows,
      reviewStats,
      disputedCount: books.filter(b => b.disputed).length,
      hiddenLinks,
    },
  };
}

export function serializeBooksJs(publicBooks) {
  const json = JSON.stringify(publicBooks)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return 'window.__BOOKS__ = ' + json + ';\n';
}

async function main() {
  const cfg = {
    appId: process.env.FEISHU_APP_ID || '',
    appSecret: process.env.FEISHU_APP_SECRET || '',
    appToken: process.env.FEISHU_APP_TOKEN || '',
    submitTableId: process.env.FEISHU_SUBMIT_TABLE_ID || '',
    feedbackTableId: process.env.FEISHU_FEEDBACK_TABLE_ID || '',
    // link.ridi.com 是 Ridi 官方分享短链、link-page.kakao.com 是 KakaoPage 官方分享短链
    // （都是 App 里「复制链接」出来的常见形态），点击后会分别跳到 ridibooks.com / page.kakao.com
    whitelist: parseWhitelist(process.env.WHITELIST_DOMAINS),
    thresholdDays: parseThresholdDays(process.env.THRESHOLD_DAYS),
  };

  const token = await getToken(cfg);
  const base = existsSync(BASE_PATH) ? JSON.parse(readFileSync(BASE_PATH, 'utf8')) : [];
  const subs = cfg.submitTableId ? await listRecords(cfg, token, cfg.submitTableId) : [];
  const feeds = cfg.feedbackTableId ? await listRecords(cfg, token, cfg.feedbackTableId) : [];

  const { books, publicBooks, stats } = syncBooks({
    base,
    subs,
    feeds,
    whitelist: cfg.whitelist,
    thresholdDays: cfg.thresholdDays,
  });

  writeFileSync(BASE_PATH, JSON.stringify(books, null, 2) + '\n', 'utf8');
  writeFileSync('books.js', serializeBooksJs(publicBooks), 'utf8');

  console.log(`基础 ${stats.baseCount} 条，新增提交 ${stats.acceptedCount} 条，移除 ${stats.removedCount} 条，拒绝/忽略 ${stats.rejected.length} 条，空行跳过 ${stats.blankRows} 条（审核通过 ${stats.reviewStats.approved} / 不通过 ${stats.reviewStats.rejected}），有争议 ${stats.disputedCount} 条`);
  console.log(`已核实 ${stats.hiddenLinks} 本的链接未写入 books.js（books.json 保留完整链接）`);
  if (stats.rejected.length) console.log('拒绝明细:', JSON.stringify(stats.rejected, null, 2));
  if (stats.warnings && stats.warnings.length) console.log('警告明细（未填写链接，疑似同名补充内容）:', JSON.stringify(stats.warnings, null, 2));
  if (stats.unmatchedFeedbacks.length) console.log('未匹配到书目的有效反馈:', JSON.stringify(stats.unmatchedFeedbacks, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error(e); process.exit(1); });
}
