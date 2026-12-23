// 飞书多维表格 → books.json 自动同步脚本（在 GitHub Actions 中运行）
import { readFileSync, writeFileSync, existsSync } from 'node:fs';

const BASE_PATH = 'books.json';

const cfg = {
  appId: process.env.FEISHU_APP_ID || '',
  appSecret: process.env.FEISHU_APP_SECRET || '',
  appToken: process.env.FEISHU_APP_TOKEN || '',
  submitTableId: process.env.FEISHU_SUBMIT_TABLE_ID || '',
  feedbackTableId: process.env.FEISHU_FEEDBACK_TABLE_ID || '',
  // link.ridi.com 是 Ridi 官方分享短链、link-page.kakao.com 是 KakaoPage 官方分享短链
  // （都是 App 里「复制链接」出来的常见形态），点击后会分别跳到 ridibooks.com / page.kakao.com
  whitelist: JSON.parse(process.env.WHITELIST_DOMAINS || '["page.kakao.com","ridibooks.com","series.naver.com","link.ridi.com","link-page.kakao.com"]'),
  thresholdDays: Number(process.env.THRESHOLD_DAYS || 8),
};

// 有效纠错满多少条标「有争议」（反馈需在飞书反馈表里被标为「有效」才计入）
const CORRECTION_THRESHOLD = 1;

// 平台名归一化（表单里可能写成 RidiBooks / ridibooks 等大小写变体）
const PLATFORM_MAP = {
  kakaopage: 'KakaoPage', 'page.kakao.com': 'KakaoPage', kakao: 'KakaoPage',
  ridibooks: 'RidiBooks', 'ridibooks.com': 'RidiBooks', ridi: 'RidiBooks',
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
  submitStatus: '状态',
  submitDeriv: '衍生',
  submitTime: '提交时间',
  submitReview: '审核',
  feedbackTarget: '书名',
  feedbackAction: '操作类型',
  feedbackStatus: '处理',
  feedbackNote: '备注',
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
  const nowIso = new Date(now).toISOString();
  const rejected = [];
  const accepted = [];
  const removed = new Set();
  const reviewStats = { approved: 0, rejected: 0 };
  let blankRows = 0;

  // 1) 处理提交表
  for (const s of subs) {
    const fld = s.fields || {};
    const title = str(fld[F.submitTitle]);
    const rawUrl = fieldText(fld[F.submitUrl]);
    const urls = parseUrls(rawUrl);
    const zhParts = splitZhNames(str(fld[F.submitZh]));
    const titleZh = zhParts[0] || '';
    const zhAliases = [...new Set(zhParts.slice(1))];
    const review = str(fld[F.submitReview]); // 「审核」列：'通过' / '不通过' / 空

    // 完全空白的行（表格里点 + 新建、或表单误提交）：直接跳过，不算拒绝、不写进日志
    if (!title && !rawUrl && !str(fld[F.submitZh]) && !review) {
      blankRows++;
      continue;
    }

    if (!title || !rawUrl || urls.length === 0) {
      rejected.push({ reason: '书名缺失或链接不在白名单', title, rawUrl });
      continue;
    }

    const tNorm = normalize(title);
    const existing = titleIndex.get(tNorm);
    // 优先用飞书记录自带的创建时间（不受「最后更新时间」列被改动的影响），再退回表里的「提交时间」列
    const t = ts(s.created_time) || ts(fld[F.submitTime]) || now;
    const days = (now - t) / 86400000;

    // 审核=不通过：还没上站的直接不收录（已发布的待核实条目从数据里移除）；曾核实过的转已下架
    if (review === '不通过') {
      reviewStats.rejected++;
      if (existing) {
        if (existing.verified === '待核实') {
          removed.add(existing);
        } else if (existing.verified === '已核实') {
          existing.verified = '已下架';
          existing.updated_at = nowIso;
        }
      } else {
        rejected.push({ reason: '审核不通过，未收录', title, rawUrl });
      }
      continue;
    }

    // 同名书：视为“补充链接/别名”，合并进已有条目，不新建
    if (existing) {
      // 审核=通过：立刻转已核实，不用等天数
      if (review === '通过') {
        reviewStats.approved++;
        if (existing.verified !== '已核实') {
          existing.verified = '已核实';
          existing.updated_at = nowIso;
        }
      }
      for (const u of urls) if (!existing.urls.includes(u)) existing.urls.push(u);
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
      if (zhAliases.length) {
        const cur = Array.isArray(existing.title_zh_aliases) ? existing.title_zh_aliases : [];
        for (const a of zhAliases) if (!cur.includes(a)) cur.push(a);
        existing.title_zh_aliases = cur;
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
      verified: (review === '通过' || days >= cfg.thresholdDays) ? '已核实' : '待核实',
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
  for (const f of feeds) {
    const fld = f.fields || {};
    const target = str(fld[F.feedbackTarget]);
    if (!target) continue;
    if (str(fld[F.feedbackStatus]) !== '有效') continue;
    const actions = listOf(fld[F.feedbackAction]);
    const type = actions.indexOf('纠错') > -1 ? '纠错' : (actions.indexOf('补充') > -1 ? '补充' : '');
    if (!type) continue;
    let book = null;
    if (/^https?:\/\//i.test(target) || /\./.test(target) && hostOf(target)) {
      book = byUrl.get(key(target));
    }
    // 书名匹配：先韩文书名，再中文译名/又名（去掉用户顺手带上的书名号）
    const targetKey = normalize(target).replace(/^[《<「【]+/, '').replace(/[》>」】]+$/, '');
    if (!book) book = byTitle.get(targetKey) || byZh.get(targetKey);
    if (!book) continue;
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
      if (!x.text) continue;
      const k = x.type + '\u0000' + x.text;
      if (seen.has(k)) continue;
      seen.add(k);
      notes.push({ type: x.type, text: x.text });
    }
    b.feedbacks = notes;

    const disputed = corrections >= CORRECTION_THRESHOLD && b.verified !== '已下架';
    b.disputed = disputed;

    if (disputed && b.verified === '已核实') {
      // 已核实被有效纠错：退回待核实，等处理反馈（标忽略）或人工复核
      b.verified = '待核实';
      b.reverted_by_dispute = true;
      b.updated_at = nowIso;
    } else if (!disputed && b.reverted_by_dispute) {
      // 争议撤销（反馈被标忽略或删掉）后恢复到争议前的已核实，不再重新等天数
      delete b.reverted_by_dispute;
      if (b.verified === '待核实') {
        b.verified = '已核实';
        b.updated_at = nowIso;
      }
    }
  }

  // 4) 待核实满 N 天自动转已核实：全量扫描 books.json，不依赖飞书提交表的记录是否还在；
  //    有争议的书不自动转正，停在待核实等人工处理反馈（或提交表点「通过」）
  for (const b of books) {
    if (b.verified !== '待核实' || b.disputed) continue;
    const submittedAt = Date.parse(b.submitted_at || '');
    if (Number.isFinite(submittedAt) && now - submittedAt >= cfg.thresholdDays * 86400000) {
      b.verified = '已核实';
      b.updated_at = nowIso;
    }
  }

  const disputedCount = books.filter(b => b.disputed).length;
  writeFileSync(BASE_PATH, JSON.stringify(books, null, 2) + '\n', 'utf8');

  // 链接只用于核实「这本书是否真实存在」：已核实 / 已下架的书不再对外展示链接。
  // books.json 仍保留完整链接（管理员核对、争议回退时都要用），只有前端读取的 books.js 里清空。
  const HIDDEN_LINK_STATES = new Set(['已核实', '已下架']);
  const hiddenLinks = books.filter(b => HIDDEN_LINK_STATES.has(b.verified)).length;
  const publicBooks = books.map(b => {
    if (!HIDDEN_LINK_STATES.has(b.verified)) return b;
    const { url, urls, ...rest } = b;
    return { ...rest, url: '', urls: [] };
  });
  writeFileSync('books.js', 'window.__BOOKS__ = ' + JSON.stringify(publicBooks) + ';\n', 'utf8');

  console.log(`基础 ${allBooks.length} 条，新增提交 ${accepted.length} 条，移除 ${removed.size} 条，拒绝/忽略 ${rejected.length} 条，空行跳过 ${blankRows} 条（审核通过 ${reviewStats.approved} / 不通过 ${reviewStats.rejected}），有争议 ${disputedCount} 条`);
  console.log(`已核实/已下架 ${hiddenLinks} 本的链接未写入 books.js（books.json 保留完整链接）`);
  if (rejected.length) console.log('拒绝明细:', JSON.stringify(rejected, null, 2));
}

main().catch(e => { console.error(e); process.exit(1); });
