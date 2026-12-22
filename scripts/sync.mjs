// 飞书多维表格 → books.json 自动同步脚本（在 GitHub Actions 中运行）
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const BASE_PATH = 'books.json';

const cfg = {
  appId: process.env.FEISHU_APP_ID || '',
  appSecret: process.env.FEISHU_APP_SECRET || '',
  appToken: process.env.FEISHU_APP_TOKEN || '',
  submitTableId: process.env.FEISHU_SUBMIT_TABLE_ID || '',
  feedbackTableId: process.env.FEISHU_FEEDBACK_TABLE_ID || '',
  whitelist: JSON.parse(process.env.WHITELIST_DOMAINS || '["page.kakao.com","ridibooks.com","series.naver.com"]'),
  thresholdDays: Number(process.env.THRESHOLD_DAYS || 14),
};

// 平台名归一化（表单里可能写成 RidiBooks / ridibooks 等大小写变体）
const PLATFORM_MAP = {
  kakaopage: 'KakaoPage', 'page.kakao.com': 'KakaoPage', kakao: 'KakaoPage',
  ridibooks: 'Ridibooks', 'ridibooks.com': 'Ridibooks', ridi: 'Ridibooks',
  naverseries: 'NaverSeries', 'series.naver.com': 'NaverSeries', naver: 'NaverSeries',
};
function canonPlatform(v) {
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
  submitAlias: '其他译名',
  submitStatus: '状态',
  submitDeriv: '衍生',
  submitTime: '提交时间',
  feedbackTarget: '书名',
  feedbackAction: '操作类型',
};

function str(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v.trim();
  if (Array.isArray(v)) return v.map(x => str(x)).filter(Boolean).join(' ');
  if (typeof v === 'object') {
    if (v.text != null) return String(v.text).trim();
    if (v.value != null) return str(v.value);
  }
  return String(v).trim();
}
function listOf(v) {
  if (v == null) return [];
  if (Array.isArray(v)) return v.map(x => str(x)).filter(Boolean);
  const s = str(v);
  return s ? [s] : [];
}
// 文本字段可能是“带标题的超链接”富文本：把 text 和 link 都拼出来，供提取 URL
function fieldText(v) {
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

function hostOf(url) {
  try {
    const s = String(url).trim();
    const u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
    return u.hostname.toLowerCase();
  } catch { return ''; }
}
function allowed(url) {
  const h = hostOf(url);
  if (!h) return false;
  return cfg.whitelist.some(d => h === d || h.endsWith('.' + d));
}
// 平台链接：多个用 空格 / 换行 / 分号 / 竖线 / 顿号 / 逗号 隔开都行
function parseUrls(raw) {
  const tokens = String(raw || '')
    .split(/[\s,，;；、|｜]+/)
    .map(s => s.trim().replace(/^[《<（(【\[「]+/, '').replace(/[》>）)】\]」。.]+$/, ''))
    .filter(Boolean);
  const out = [];
  for (const tk of tokens) {
    if (!/[a-z0-9]/i.test(tk)) continue;
    const u = /^https?:\/\//i.test(tk) ? tk : 'https://' + tk;
    if (hostOf(u) && allowed(u)) out.push(u);
  }
  return [...new Set(out)];
}
function splitAliases(raw) {
  return [...new Set(String(raw || '').split(/[\n\r、／|;；/]+/).map(s => s.trim()).filter(Boolean))];
}
// 「中文译名」一格可写多个：优先用书名号《》包起来；没写书名号则按 / 、／ 或换行拆
function splitZhNames(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  const quoted = [...s.matchAll(/《([^《》]+)》/g)].map(m => m[1].trim()).filter(Boolean);
  const names = quoted.length
    ? quoted
    : s.split(/[\n\r、／/]+/).map(x => x.replace(/[《》]/g, '').trim());
  return [...new Set(names.filter(Boolean))];
}

function ts(v) {
  if (v == null) return 0;
  if (typeof v === 'number') return v > 1e12 ? v : v * 1000;
  const s = String(v);
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    return n > 1e12 ? n : n * 1000;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

function normalize(s) {
  return String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
}
function key(url) {
  const s = String(url || '').trim();
  try {
    const u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s);
    // 协议和域名不区分大小写，路径/参数保持原样，末尾斜杠忽略
    return u.protocol + '//' + u.hostname.toLowerCase() + u.pathname.replace(/\/+$/, '') + u.search;
  } catch {
    return s + '|' + hostOf(s);
  }
}

async function getToken() {
  const res = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }),
  });
  const j = await res.json();
  if (j.code !== 0) throw new Error('获取 tenant_access_token 失败: ' + JSON.stringify(j));
  return j.tenant_access_token;
}

async function listRecords(token, tableId) {
  const out = [];
  let pageToken = '';
  do {
    const url = `https://open.feishu.cn/open-apis/bitable/v1/apps/${cfg.appToken}/tables/${tableId}/records?page_size=200` +
      (pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : '');
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    const j = await res.json();
    if (j.code !== 0) throw new Error('读取记录失败: ' + JSON.stringify(j));
    const d = j.data || {};
    out.push(...(d.items || []));
    pageToken = d.has_more ? d.page_token : '';
  } while (pageToken);
  return out;
}

async function main() {
  const token = await getToken();

  const base = existsSync(BASE_PATH) ? JSON.parse(readFileSync(BASE_PATH, 'utf8')) : [];
  const allBooks = base.map(b => {
    const urls = Array.isArray(b.urls) ? b.urls.slice() : (b.url ? [b.url] : []);
    const platforms = [...new Set((b.platforms || []).map(canonPlatform).filter(Boolean))];
    return { ...b, urls, platforms };
  });

  const titleIndex = new Map();
  for (const b of allBooks) titleIndex.set(normalize(b.title_ko), b);
  const knownUrls = new Set();
  for (const b of allBooks) for (const u of b.urls) knownUrls.add(key(u));

  const subs = cfg.submitTableId ? await listRecords(token, cfg.submitTableId) : [];
  const feeds = cfg.feedbackTableId ? await listRecords(token, cfg.feedbackTableId) : [];

  const now = Date.now();
  const rejected = [];
  const accepted = [];

  // 1) 处理提交表
  for (const s of subs) {
    const fld = s.fields || {};
    const title = str(fld[F.submitTitle]);
    const rawUrl = fieldText(fld[F.submitUrl]);
    const urls = parseUrls(rawUrl);
    const aliasRaw = splitAliases(str(fld[F.submitAlias]));
    const zhParts = splitZhNames(str(fld[F.submitZh]));
    const titleZh = zhParts[0] || '';
    const zhAliases = [...new Set([...zhParts.slice(1), ...aliasRaw])];

    if (!title || !rawUrl || urls.length === 0) {
      rejected.push({ reason: '书名缺失或链接不在白名单', title, rawUrl });
      continue;
    }

    const tNorm = normalize(title);
    const existing = titleIndex.get(tNorm);
    const t = ts(fld[F.submitTime]) || ts(s.created_time) || now;
    const days = (now - t) / 86400000;

    // 同名书：视为“补充链接/别名”，合并进已有条目，不新建；
    // 之前同步进来的「待核实」书，满 14 天后在这里升级为「已核实」
    if (existing) {
      for (const u of urls) if (!existing.urls.includes(u)) existing.urls.push(u);
      if (!existing.url && existing.urls.length) existing.url = existing.urls[0];
      if (zhAliases.length) {
        const cur = Array.isArray(existing.title_zh_aliases) ? existing.title_zh_aliases : [];
        for (const a of zhAliases) if (!cur.includes(a)) cur.push(a);
        existing.title_zh_aliases = cur;
      }
      if (existing.verified === '待核实' && days >= cfg.thresholdDays) {
        existing.verified = '已核实';
        existing.updated_at = new Date().toISOString();
      }
      continue;
    }

    if (urls.some(u => knownUrls.has(key(u)))) {
      rejected.push({ reason: '重复提交', title, rawUrl });
      continue;
    }

    const entry = {
      id: 's_' + (s.record_id || String(accepted.length)),
      title_ko: title,
      title_zh: titleZh,
      title_zh_aliases: zhAliases,
      platforms: [...new Set(listOf(fld[F.submitPlatform]).map(canonPlatform).filter(Boolean))],
      status: str(fld[F.submitStatus]) || '未知',
      derivatives: listOf(fld[F.submitDeriv]),
      url: urls[0],
      urls,
      verified: days >= cfg.thresholdDays ? '已核实' : '待核实', // 时间制：满 14 天无报错 → 已核实
      disputed: false,
      submitted_at: new Date(t).toISOString(),
      updated_at: new Date().toISOString(),
    };
    accepted.push(entry);
    titleIndex.set(tNorm, entry);
    for (const u of urls) knownUrls.add(key(u));
  }

  // 2) 处理反馈表：目标可以填 韩文书名 或 平台链接
  const books = [...allBooks, ...accepted];
  const byTitle = new Map();
  const byUrl = new Map();
  for (const b of books) {
    byTitle.set(normalize(b.title_ko), b);
    for (const u of (b.urls || [])) byUrl.set(key(u), b);
  }
  const fbByBook = new Map();
  for (const f of feeds) {
    const fld = f.fields || {};
    const target = str(fld[F.feedbackTarget]);
    if (!target) continue;
    let book = null;
    if (/^https?:\/\//i.test(target) || /\./.test(target) && hostOf(target)) {
      book = byUrl.get(key(target));
    }
    if (!book) book = byTitle.get(normalize(target));
    if (!book) continue;
    if (!fbByBook.has(book)) fbByBook.set(book, []);
    fbByBook.get(book).push({
      actions: listOf(fld[F.feedbackAction]),
    });
  }

  // 3) 把反馈应用到各书
  for (const b of books) {
    const fb = fbByBook.get(b) || [];
    const reports = fb.filter(x => x.actions.indexOf('纠错') > -1).length;
    // 纠错满 2 条只标记“有争议”，不自动下架、不删除（防止恶意举报）；核实由你在飞书里处理
    b.disputed = (reports >= 2) && b.verified !== '已下架';
  }

  writeFileSync(BASE_PATH, JSON.stringify(books, null, 2) + '\n', 'utf8');
  writeFileSync('books.js', 'window.__BOOKS__ = ' + JSON.stringify(books) + ';\n', 'utf8');

  console.log(`基础 ${allBooks.length} 条，新增提交 ${accepted.length} 条，拒绝 ${rejected.length} 条`);
  if (rejected.length) console.log('拒绝明细:', JSON.stringify(rejected, null, 2));
}

main().catch(e => { console.error(e); process.exit(1); });
