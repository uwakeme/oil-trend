/**
 * 端到端契约自检：后端真实响应 → 前端真实取数链路 → 页面渲染结果
 *
 * 为什么要有这个：
 *   现有自检都是「各数据源自证」——
 *   selftest.js 比的是测试夹具算出的价格 vs 各省基准价（数值，不是接口结构），
 *   check-openapi.js 用 pg-mem 直插 approved 夹具（绕过了真实产出链路）。
 *   两边都盖不住「前端消费后端响应」这一层：
 *   字段名漂一个（latestNotice / notice）、空值当 0（0.00 元）、
 *   来源标错（空态说成实时），这些 bug 静态检查一个都查不出来。
 *
 * ⚠️ 上一版的做法是错的（复审 R1-1）：
 *   stubApi() 直接覆盖 utils/api.js 的 module.exports，
 *   于是 fetchBackend / hasExpected / stampSource **一次都没跑过**；
 *   通知还是手插 reviewStatus:'approved' 夹具，把整条机器判定链路绕开了。
 *   那样测出来的「契约一致」是假的一致 —— 字段漂了也照样全绿。
 *
 * 这一版做的事：
 *   1. pg-mem 起真库、真灌数据、真起 Express，真发 HTTP 请求；
 *   2. wx.request 桩**把请求转发到本地测试服务**（只换 origin），
 *      utils/cloud.js 与 utils/api.js 一行不改地真跑：
 *      action→路径映射、超时、错误分支、来源归一、失败态全是真的；
 *   3. 正式通知由**采集链路**产出：
 *      sources.PARSERS.ndrcNotice(正文) → collector.saveNotice →
 *      机器判定 review_status → 对外可见性。不再手插 approved 夹具；
 *   4. 把真实响应喂给小程序端五个页面的 applyXxx()，断言渲染结果。
 *
 * 用法：node scripts/verify-contract.js
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { URL, URLSearchParams } = require('url');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'server');

/**
 * pg-mem 装在 server/ 下（server/package.json 的 devDependencies）。
 * 根目录没有 package.json，所以这里先试本仓库、再试服务端那份。
 */
function loadPgMem() {
  try {
    return require('pg-mem');
  } catch (e) {
    return require(path.join(SERVER, 'node_modules', 'pg-mem'));
  }
}
var newDb = loadPgMem().newDb;

/** 契约自检用的固定 openid（token 由服务端本地签发，不需要微信） */
var TEST_OPENID = 'contract-test-openid';

var failures = [];
var checks = 0;

function check(name, condition, detail) {
  checks++;
  if (condition) {
    console.log('  OK   ' + name);
  } else {
    console.log('  FAIL ' + name + (detail ? (' —— ' + detail) : ''));
    failures.push(name);
  }
}

/* ---------------- 公告正文夹具 ---------------- */

/**
 * 公告正文夹具。
 *
 * ⚠️ 这几条按发改委公告的**真实写法**构造，
 * 覆盖上一版解析器判错的几类情况（复审 R0-2）：
 *   approved —— 逐项列明 + 共用一个幅度 + 执行日期明确 → 应当 approved
 *   ambiguous —— 只写「调整」，看不出上调还是下调 → 应当 pending
 *   partial  —— 只列了两个油品 → 应当 pending（不能替公告补上缺的幅度）
 */
var NOTICE_TEXT = {
  approved: {
    title: '2026年11月24日国内成品油价格调整',
    publishedAt: '2026/11/24',
    body: '根据国际市场原油价格变化情况，自11月24日24时起，国内汽、柴油（标准品）价格每吨分别下调645元、625元。'
  },
  ambiguous: {
    title: '2026年11月25日国内成品油价格适当调整',
    publishedAt: '2026/11/25',
    body: '根据国际市场原油价格变化情况，国内汽、柴油价格适当调整。'
  },
  partial: {
    title: '2026年11月26日国内成品油价格调整',
    publishedAt: '2026/11/26',
    body: '根据现行价格机制计算，自11月26日24时起，国内汽、柴油（标准品）价格每吨分别应上调440元、420元。'
  }
};

/**
 * 列表页 HTML。
 *
 * ⚠️ 发改委公告是「列表页 → 详情页」两步抓取，夹具也得有两步，
 * 只吐一段正文会让采集器在第一步就断掉。
 */
function noticeListHtml(text) {
  var item = NOTICE_TEXT[text] || NOTICE_TEXT.approved;
  return '<html><body><div class="list"><ul class="u-list">' +
    '<li><a href="./ndrc-detail.html?text=' + text + '" target="_blank" title="' + item.title + '">' +
    item.title + '</a><span>' + item.publishedAt + '</span></li>' +
    '</ul></div></body></html>';
}

/** 详情页 HTML（结构与发改委真实页面一致） */
function noticeDetailHtml(text) {
  var item = NOTICE_TEXT[text] || NOTICE_TEXT.approved;
  return '<html><head>' +
    '<meta name="ArticleTitle" content="' + item.title + '">' +
    '<meta name="PubDate" content="' + item.publishedAt.replace(/\//g, '-') + ' 10:00:00">' +
    '</head><body><div class="article"><div class="article_l">' +
    '<h2 class="article_title">' + item.title + '</h2>' +
    '<div class="article_con article_con_title"><div class=TRS_Editor><div>' + item.body + '</div></div></div>' +
    '</div><div class="article_r"></div></div></body></html>';
}

/* ---------------- 小程序运行时桩 ---------------- */

var storage = {};

/**
 * 传输层控制。
 *
 * delayRegion / delayMs：给指定地区的响应加延迟，用来复现「先发的请求后到」的竞态。
 */
var transport = {
  port: 0,
  delayRegion: '',
  delayMs: 0
};

/**
 * 发一个真实的 HTTP 请求到本地测试服务。
 *
 * ⚠️ 这不是「假装成功」的桩：请求真的发出去、真的收响应，
 * 状态码与响应体都按微信小程序的形式交给上层。
 * 唯一的差别是 origin 被换成了 127.0.0.1 ——
 * 相当于把后端部署在本机来测。
 */
function wxRequest(opts) {
  var done = false;
  var req = null;

  function succeed(res) {
    if (done) return;
    done = true;
    if (opts.success) opts.success(res);
  }
  function fail(err) {
    if (done) return;
    done = true;
    if (opts.fail) opts.fail(err);
  }

  var url = new URL(opts.url);
  var method = (opts.method || 'GET').toUpperCase();
  var payload = opts.data || {};
  var query = '';
  var body = null;

  if (method === 'GET') {
    // 小程序的 wx.request 在 GET 时把 data 拼到 query 上
    var qs = new URLSearchParams();
    Object.keys(payload).forEach(function (k) {
      var v = payload[k];
      if (v === undefined || v === null || v === '') return;
      qs.append(k, String(v));
    });
    query = qs.toString();
  } else {
    body = JSON.stringify(payload);
  }
  var target = url.pathname + (query ? ('?' + query) : '');

  // /api/login 是唯一的例外：code 换 openid 要真调微信 code2session，
  // 那需要正式 AppID + AppSecret，契约自检没有这些凭据。
  // 在传输层换成本地签发的 token，其余环节
  // （Authorization 头、requireAuth 中间件、真实用户数据）都是真的。
  if (target === '/api/login') {
    var auth = require(path.join(SERVER, 'src', 'services', 'auth.js'));
    setTimeout(function () {
      succeed({
        statusCode: 200,
        data: { ok: true, data: { token: auth.issueToken(TEST_OPENID), openid: TEST_OPENID } },
        header: {}
      });
    }, 0);
    return { abort: function () {} };
  }

  var headers = Object.assign({}, opts.header || {});
  if (body) headers['Content-Length'] = Buffer.byteLength(body);

  req = http.request({
    hostname: '127.0.0.1',
    port: transport.port,
    path: target,
    method: method,
    headers: headers,
    // 不用 keep-alive：后面要真的把服务关掉来测「后端不可达」
    agent: false
  }, function (res) {
    var chunks = [];
    res.on('data', function (c) { chunks.push(c); });
    res.on('end', function () {
      var text = Buffer.concat(chunks).toString('utf8');
      var data;
      try { data = JSON.parse(text); } catch (e) { data = text; }
      var payload = {
        statusCode: res.statusCode,
        data: data,
        header: res.headers
      };
      var delay = 0;
      if (transport.delayMs && transport.delayRegion &&
        target.indexOf('regionCode=' + transport.delayRegion) >= 0) {
        delay = transport.delayMs;
      }
      if (delay) setTimeout(function () { succeed(payload); }, delay);
      else succeed(payload);
    });
  });
  req.on('error', function (err) {
    fail({ errMsg: 'request:fail ' + (err && err.message ? err.message : String(err)) });
  });
  if (body) req.write(body);
  req.end();

  return {
    abort: function () {
      try { req.destroy(); } catch (e) { /* 已经结束了 */ }
    }
  };
}

global.wx = {
  getStorageSync: function (k) { return storage[k] === undefined ? '' : storage[k]; },
  setStorageSync: function (k, v) { storage[k] = v; },
  removeStorageSync: function (k) { delete storage[k]; },
  showToast: function () {},
  showModal: function () {},
  stopPullDownRefresh: function () {},
  switchTab: function () {},
  setClipboardData: function () {},
  // 模拟 wx.login：给一个一次性 code，code→token 的兑换在传输层完成
  login: function (opts) {
    if (opts && opts.success) opts.success({ code: 'contract-login-code' });
  },
  request: wxRequest
};

var capturedPage = null;
global.Page = function (def) { capturedPage = def; };
global.getApp = function () { return { globalData: {} }; };
global.Component = function () {};

/** 加载一个页面模块，返回它的 Page 定义 */
function loadPageDef(relPath) {
  capturedPage = null;
  var abs = path.join(ROOT, relPath);
  delete require.cache[require.resolve(abs)];
  require(abs);
  if (!capturedPage) throw new Error('页面没有调用 Page()：' + relPath);
  return capturedPage;
}

/** 造一个页面实例：带 data 深拷贝与 setData */
function makeInstance(def) {
  var inst = {};
  Object.keys(def).forEach(function (k) {
    if (k !== 'data') inst[k] = def[k];
  });
  inst.data = JSON.parse(JSON.stringify(def.data || {}));
  inst.setData = function (patch) {
    Object.keys(patch).forEach(function (k) { inst.data[k] = patch[k]; });
  };
  return inst;
}

/** 把对象里所有字符串拼起来，用于「有没有漏出 undefined / NaN」检查 */
function allText(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'boolean') return '';
  if (Array.isArray(value)) return value.map(allText).join(' ');
  if (typeof value === 'object') return Object.keys(value).map(function (k) {
    return k + ' ' + allText(value[k]);
  }).join(' ');
  return '';
}

function hasBadToken(text) {
  return text.indexOf('undefined') >= 0 || text.indexOf('NaN') >= 0;
}

/** 发一个 HTTP 请求（脚本自己查后端用） */
function request(port, method, target, body) {
  return new Promise(function (resolve, reject) {
    var data = body ? JSON.stringify(body) : null;
    var req = http.request({
      hostname: '127.0.0.1',
      port: port,
      path: target,
      method: method,
      headers: data ? { 'Content-Type': 'application/json' } : {},
      agent: false
    }, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        var text = Buffer.concat(chunks).toString('utf8');
        var json = null;
        try { json = JSON.parse(text); } catch (e) { /* 不是 JSON 就留 null */ }
        resolve({ status: res.statusCode, body: json, text: text });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

/** 两个 YYYY-MM-DD 之间差几天 */
function dayDiffOf(fromDate, toDate) {
  var a = Date.parse(String(fromDate || '').slice(0, 10) + 'T00:00:00Z');
  var b = Date.parse(String(toDate || '').slice(0, 10) + 'T00:00:00Z');
  if (!isFinite(a) || !isFinite(b)) return 0;
  return Math.round((b - a) / 86400000);
}

/** 日期平移（天） */
function shiftDay(dateStr, days) {
  var t = Date.parse(String(dateStr || '').slice(0, 10) + 'T00:00:00Z');
  if (!isFinite(t)) return '';
  return new Date(t + days * 86400000).toISOString().slice(0, 10);
}

/**
 * 固定的「今天」。
 *
 * ⚠️ 不固定时钟的话，这个自检会随日期漂移：夹具里的窗口（2026-11-20）过期后，
 * 首页标题就从「下一次调价窗口」变成「上一轮调价窗口」，断言全红 ——
 * 那是夹具过期，不是代码坏了。
 *
 * 取 2026-11-18：夹具的窗口（11-20）还没到，推算值（11-13）已经过去，
 * 「来源已公布」与「推算已过期」两个分支都能稳定复现。
 */
var FIXED_TODAY = '2026-11-18';

/**
 * 把系统时间钉在 FIXED_TODAY。
 *
 * 装上之后不摘 —— 这个脚本跑完就结束，摘不摘没有区别；
 * 但必须**在灌数据之前**装：测试夹具的日期是按「今天 - 锚点」平移的，
 * 钉住时钟才能让夹具里的每个日期都固定下来。
 */
function installFixedClock(dateStr) {
  var RealDate = Date;
  var shifted = new RealDate(dateStr + 'T08:00:00Z');
  function FakeDate() {
    var args = Array.prototype.slice.call(arguments);
    if (args.length === 0) return new RealDate(shifted.getTime());
    return new (Function.prototype.bind.apply(RealDate, [null].concat(args)))();
  }
  FakeDate.prototype = RealDate.prototype;
  FakeDate.now = function () { return shifted.getTime(); };
  FakeDate.parse = RealDate.parse;
  FakeDate.UTC = RealDate.UTC;
  global.Date = FakeDate;
}

async function main() {
  process.env.OIL_ALLOW_NO_DATABASE = '1';
  process.env.OIL_TOKEN_SECRET = 'contract-test-secret-0123456789abcdef';

  // 固定时钟：夹具里的日期全是写死的，不钉住「今天」的话断言会随日期漂移
  installFixedClock(FIXED_TODAY);

  // ===== 后端：真库、真服务、真请求 =====
  var db = newDb();
  var adapter = db.adapters.createPg();
  var dbModule = require(path.join(SERVER, 'src', 'db.js'));
  var pgPool = new adapter.Pool();
  dbModule.pool.query = function (text, params) { return pgPool.query(text, params); };
  await db.public.query(fs.readFileSync(path.join(SERVER, 'schema.sql'), 'utf8'));

  var fixtures = require(path.join(SERVER, 'scripts', 'test-fixtures.js'));
  await fixtures.seed();

  var dao = require(path.join(SERVER, 'src', 'dao', 'index.js'));
  var shared = require(path.join(SERVER, 'src', 'shared', 'shared.js'));
  var sources = require(path.join(SERVER, 'src', 'services', 'sources.js'));
  var collector = require(path.join(SERVER, 'src', 'services', 'collector.js'));
  var ndrcSource = sources.SOURCES.filter(function (s) { return s.id === 'ndrc-notice'; })[0];

  var createApp = require(path.join(SERVER, 'src', 'app.js')).createApp;
  var server = createApp().listen(0);
  await new Promise(function (r) { server.on('listening', r); });
  var port = server.address().port;
  transport.port = port;

  // 只在本测试里存在的公告源：把公告正文吐出来。
  //
  // ⚠️ 采集链路整条都是真的（真发 HTTP → 真解析 → 真入库 → 真判可信度），
  // 只是把「发改委站点」换成本机 —— 不打真实站点，也不会被限流。
  // 单独起一个服务，不塞进业务 app：那个 app 的 404 兜底是注册在最前面的
  // use 中间件，塞进去的路由根本轮不到。
  var noticeServer = http.createServer(function (req, res) {
    var key = '';
    var m = String(req.url || '').match(/[?&]text=([^&]*)/);
    if (m) key = decodeURIComponent(m[1]);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    if (String(req.url || '').indexOf('/ndrc-detail.html') >= 0) {
      res.end(noticeDetailHtml(key));
      return;
    }
    res.end(noticeListHtml(key));
  });
  await new Promise(function (r) { noticeServer.listen(0, '127.0.0.1', r); });
  var noticePort = noticeServer.address().port;

  try {
    /* ===== 一、通知由采集链路产出（复审 R0-2） ===== */
    console.log('\n--- 公告解析与机器判定 ---');
    var parsedApproved = sources.PARSERS.ndrcNotice(noticeDetailHtml('approved'));
    var parsedAmbiguous = sources.PARSERS.ndrcNotice(noticeDetailHtml('ambiguous'));
    var parsedPartial = sources.PARSERS.ndrcNotice(noticeDetailHtml('partial'));

    check('方向明确 + 日期明确 + 吨价齐全的公告判为 approved',
      parsedApproved.reviewStatus === 'approved', parsedApproved.reviewStatus);
    check('官方吨价解析出来了（汽/柴油，元/吨）',
      parsedApproved.tonChanges.gasoline === -645 && parsedApproved.tonChanges.diesel === -625,
      JSON.stringify(parsedApproved.tonChanges));
    check('执行日期解析出来了',
      parsedApproved.executeAt === '2026-11-24', parsedApproved.executeAt);
    check('公告的每升四油品幅度留空（公告不给这一项）',
      Object.keys(parsedApproved.deltas).length === 0, JSON.stringify(parsedApproved.deltas));
    check('方向看不出来的公告判为 pending（不能猜方向）',
      parsedAmbiguous.reviewStatus === 'pending', parsedAmbiguous.reviewStatus);
    check('只有机制理论值的公告判为 pending（理论值不是执行值）',
      parsedPartial.reviewStatus === 'pending', parsedPartial.reviewStatus);


    console.log('\n--- 采集链路：正文 → 抓取 → 解析 → 入库 → 可信度 ---');
    /**
     * 造一个指向本机公告源的 source。
     *
     * ⚠️ 走的是真的 collectFromSource —— 真发 HTTP、真解析、真入库、真判可信度。
     * 复审点名的「最该补的一条测试」就是这条：
     * 夹具正文 → 采集链路 → 入库 review_status → 对外可见性。
     */
    function noticeSource(text) {
      return Object.assign({}, ndrcSource, {
        enabled: true,
        url: 'http://127.0.0.1:' + noticePort + '/ndrc-list.html?text=' + text,
        listUrl: 'http://127.0.0.1:' + noticePort + '/ndrc-list.html?text=' + text,
        listParser: 'ndrcNoticeList',
        itemTitleKeywords: ['成品油价格'],
        maxItems: 3
      });
    }

    var collectApproved = await collector.collectFromSource(noticeSource('approved'), {});
    check('可信公告采集结果是 ok',
      collectApproved.status === 'ok', JSON.stringify(collectApproved));
    var collectAmbiguous = await collector.collectFromSource(noticeSource('ambiguous'), {});
    check('存疑公告进人工核对队列（status=needsReview）',
      collectAmbiguous.status === 'needsReview', JSON.stringify(collectAmbiguous));
    check('存疑公告的原因是 NOTICE_PENDING（不是抓取或解析失败）',
      collectAmbiguous.reason === 'NOTICE_PENDING', collectAmbiguous.reason);
    var collectPartial = await collector.collectFromSource(noticeSource('partial'), {});
    check('只有理论值的公告同样进人工核对队列',
      collectPartial.status === 'needsReview', JSON.stringify(collectPartial));

    var approvedKey = shared.dedupKey(ndrcSource.id, parsedApproved.title, parsedApproved.executeAt);
    var approvedRow = await dao.notices.findByDedupKey(approvedKey);
    check('可信公告入库 review_status=approved',
      !!approvedRow && approvedRow.reviewStatus === 'approved',
      approvedRow ? approvedRow.reviewStatus : '没找到这条');
    check('可信公告的摘要写明是吨价',
      !!approvedRow && approvedRow.summary.indexOf('元/吨') >= 0,
      approvedRow ? approvedRow.summary : '');
    check('可信公告的摘要不出现每升幅度（公告没给这一项）',
      !!approvedRow && approvedRow.summary.indexOf('元/升') < 0,
      approvedRow ? approvedRow.summary : '');

    var pendingKey = shared.dedupKey(ndrcSource.id, parsedPartial.title, parsedPartial.executeAt);
    var pendingRow = await dao.notices.findByDedupKey(pendingKey);
    check('存疑公告落在库里，但 review_status 是 pending',
      !!pendingRow && pendingRow.reviewStatus === 'pending',
      pendingRow ? pendingRow.reviewStatus : '没找到这条');
    check('存疑公告的摘要不谎称每升幅度',
      !!pendingRow && pendingRow.summary.indexOf('元/升') < 0,
      pendingRow ? pendingRow.summary : '');

    console.log('\n--- 挂牌价测算：每升四油品幅度 ---');
    // 灌一段挂牌价快照：生效日之前是旧价，生效日之后是新价。
    // 发改委公告只给吨价，每升幅度得靠这些快照算出来。
    // ⚠️ 快照降幅必须与官方吨价对得上（645 元/吨 ≈ 0.47~0.63 元/升）：
    // 测算值要跟官方吨价核对量级，对不上的一律不采信 —— 这条夹具就是钉这个。
    var histRows = [];
    shared.REGIONS.forEach(function (r) {
      shared.FUELS.forEach(function (fuel) {
        histRows.push({ regionCode: r.code, fuelId: fuel.id, date: '2026-11-23', price: 8.99, source: 'qiyoujiage' });
        histRows.push({ regionCode: r.code, fuelId: fuel.id, date: '2026-11-24', price: 8.99, source: 'qiyoujiage' });
        histRows.push({ regionCode: r.code, fuelId: fuel.id, date: '2026-11-25', price: 8.47, source: 'qiyoujiage' });
      });
    });
    await dao.history.upsertMany(histRows);

    console.log('\n--- 采集运行记录：存疑要进 needsReview 队列 ---');
    // 临时把采集源换成只跑本机的 ndrc —— 别去真打 qiyoujiage。
    var qyjSource = sources.SOURCES.filter(function (s) { return s.id === 'qiyoujiage'; })[0];
    var qyjEnabled = qyjSource.enabled;
    var ndrcIndex = sources.SOURCES.indexOf(ndrcSource);
    qyjSource.enabled = false;
    sources.SOURCES[ndrcIndex] = noticeSource('ambiguous');
    var runDoc = await collector.run({});
    sources.SOURCES[ndrcIndex] = ndrcSource;
    qyjSource.enabled = qyjEnabled;

    check('采集运行记录里有需要人工核对的条目',
      runDoc.needsReview.length > 0, JSON.stringify(runDoc.needsReview));
    check('运行状态不是「同步正常」', runDoc.status !== 'ok', runDoc.status);
    check('needsReview 里说明了是公告存疑',
      runDoc.needsReview.some(function (n) { return n.reason === 'NOTICE_PENDING'; }),
      JSON.stringify(runDoc.needsReview));

    /* ===== 二、后端接口自身 ===== */
    console.log('\n--- 后端真实响应 ---');
    var homeRes = await request(port, 'GET', '/api/home?regionCode=440000');
    var trendRes = await request(port, 'GET', '/api/trend?regionCode=440000&fuelId=92&period=3m');
    var noticesRes = await request(port, 'GET', '/api/notices?regionCode=440000&filter=official');
    var marketRes = await request(port, 'GET', '/api/market?symbol=brent&period=1d');
    var badRegionRes = await request(port, 'GET', '/api/home?regionCode=999999');
    check('/api/home 返回 200', homeRes.status === 200);
    check('/api/trend 返回 200', trendRes.status === 200);
    check('/api/notices 返回 200', noticesRes.status === 200);
    check('/api/market 返回 200', marketRes.status === 200);
    check('非法地区返回 4xx（错误不能再一律 200）',
      badRegionRes.status >= 400 && badRegionRes.status < 500, String(badRegionRes.status));
    check('错误响应保留 { ok, message, code } 外壳',
      badRegionRes.body && badRegionRes.body.ok === false &&
      typeof badRegionRes.body.message === 'string' &&
      typeof badRegionRes.body.code === 'string',
      JSON.stringify(badRegionRes.body));

    var home = homeRes.body.data;
    var trend = trendRes.body.data;
    var noticeList = noticesRes.body.data;
    var market = marketRes.body.data;

    check('home 同时给 notice 与 latestNotice（字段不漂移）',
      !!home.latestNotice && !!home.notice &&
      home.latestNotice.title === home.notice.title);
    check('home 的通知带官方吨价（发改委公告只给这个）',
      !!home.notice.tonChanges && home.notice.tonChanges.gasoline === -645 &&
      home.notice.tonChanges.diesel === -625, JSON.stringify(home.notice.tonChanges));
    check('home 的通知带官方方向',
      home.notice.direction === 'down', home.notice.direction);
    check('home 的通知带挂牌价测算出的每升幅度',
      !!home.notice.measuredChanges && home.notice.measuredChanges['92'] === -0.52 &&
      home.notice.measuredChanges['0'] === -0.52, JSON.stringify(home.notice.measuredChanges));
    check('home 的通知标明每升幅度是测算值',
      home.notice.changesMeasured === true, String(home.notice.changesMeasured));
    check('公告的官方每升幅度仍然是空的（不把测算值混进官方字段）',
      !home.notice.changes || Object.keys(home.notice.changes).length === 0,
      JSON.stringify(home.notice.changes));
    check('home 带 updatedAt', typeof home.updatedAt === 'string');
    check('home 的窗口带 forecastDirection',
      typeof home.window.forecastDirection === 'string');
    check('home 的 forecast 是区间结构（不是按油品 id 的字典）',
      home.window.forecast && typeof home.window.forecast === 'object' &&
      !Array.isArray(home.window.forecast) &&
      (home.window.forecast.estimated === true || home.window.forecast.direction !== undefined));
    check('市场行情带 code', typeof market.code === 'string' && market.code.length > 0);
    check('市场行情带 delayMinutes 字段', 'delayMinutes' in market);
    check('市场行情 direction 是三态',
      ['up', 'down', 'flat'].indexOf(market.direction) >= 0);
    // ⚠️ axis 必须是**数组**（首/中/尾三档）：给字符串的话小程序
    //    wx:for 会把字符一个个渲染出来，图下面会出现一排乱码。
    check('市场行情的 axis 是三档数组',
      Array.isArray(market.axis) && market.axis.length === 3, JSON.stringify(market.axis));
    check('市场行情带品种口径说明',
      typeof market.basis === 'string' && market.basis.length > 0, market.basis);
    check('市场行情的延时分钟数在合理范围',
      market.delayMinutes === null ||
      (typeof market.delayMinutes === 'number' && market.delayMinutes >= 0 &&
        market.delayMinutes <= 60 * 24 * 30), String(market.delayMinutes));

    console.log('\n--- 对外可见性：存疑公告不发布 ---');
    // ⚠️ 按执行日期区分，不能按标题：标题是从正文正则匹配的，
    // 措辞一样的两条公告标题当然会撞 —— 拿标题当主键会误判。
    var publicDates = (noticeList.notices || []).map(function (n) {
      return String(n.executeAt || '').slice(0, 10);
    });
    check('可信公告出现在对外列表里',
      publicDates.indexOf(parsedApproved.executeAt) >= 0, JSON.stringify(publicDates));
    check('存疑公告没有出现在对外列表里',
      publicDates.indexOf(parsedPartial.executeAt) < 0, JSON.stringify(publicDates));

    /* ===== 三、前端走真实取数链路 ===== */
    console.log('\n--- 前端消费后端响应（走真实 api 层） ---');
    // 让 utils/cloud.js 认定后端已配置 —— 之后 api.js 才会真走后端
    var cloud = require(path.join(ROOT, 'utils', 'cloud.js'));
    cloud.initCloud({});

    var indexPage = makeInstance(loadPageDef('pages/index/index.js'));
    await indexPage.load('440000');

    check('首页拿到价格', indexPage.data.prices.length === 4,
      '实际：' + indexPage.data.prices.length);
    check('首页通知标题非空', !!indexPage.data.notice.title,
      '实际：' + JSON.stringify(indexPage.data.notice.title));
    check('首页通知标题就是采集链路产出的那条',
      indexPage.data.notice.title === parsedApproved.title,
      indexPage.data.notice.title);
    check('首页通知幅度不是 0.00（真数据不该冒充持平）',
      indexPage.data.notice.value !== '0.00', '实际：' + indexPage.data.notice.value);
    check('首页通知不是空态（有正式公告）', indexPage.data.notice.empty === false);
    check('首页通知写明了官方吨价',
      !!indexPage.data.notice.officialText &&
      indexPage.data.notice.officialText.indexOf('元/吨') >= 0,
      indexPage.data.notice.officialText);
    check('首页通知的每升幅度就是本地区挂牌价实测出来的 0.52',
      indexPage.data.notice.value === '0.52', '实际：' + indexPage.data.notice.value);
    check('首页通知标明每升幅度不是官方公布值',
      !!indexPage.data.notice.deltaNote, indexPage.data.notice.deltaNote);
    check('首页通知写明了每升幅度的口径',
      indexPage.data.notice.deltaNote.indexOf('挂牌价') >= 0,
      indexPage.data.notice.deltaNote);
    check('首页通知给了四个油品的调价前后价',
      indexPage.data.notice.priceRows.length === 4,
      '实际：' + indexPage.data.notice.priceRows.length);
    check('价格表里「调后价 − 调前价」就等于每升幅度',
      indexPage.data.notice.priceRows.every(function (row) {
        var before = Number(row.beforeText);
        var after = Number(row.afterText);
        var delta = Number(String(row.deltaText).replace(' 元/升', ''));
        return isFinite(before) && isFinite(after) && isFinite(delta) &&
          Math.abs((after - before) - delta) < 0.001;
      }),
      JSON.stringify(indexPage.data.notice.priceRows));
    check('价格表下面写了口径说明',
      !!indexPage.data.notice.priceNote, indexPage.data.notice.priceNote);
    // 2026-12-09 起首页不再显示来源条（主价格卡有更新时间、设置里有数据来源说明）。
    check('首页不再有来源条', indexPage.data.sourceText === undefined);
    // ⚠️ 这条是「api 层真的跑过」的证据：
    // 后端给的 mode 是 'server'，只有 stampSource 归一成 'live'，
    // 「当前数据源」才会是『服务端采集数据』；页面直接吃后端原始响应时是『待确认』。
    check('来源被归一成 live（说明 fetchBackend/stampSource 真跑了）',
      indexPage.data.sourceName === '服务端采集数据', indexPage.data.sourceName);
    check('首页状态条说明来自服务端采集',
      indexPage.data.cloudStatus === '本次数据来自服务端采集', indexPage.data.cloudStatus);
    check('首页更新时间不漏出 undefined', hasBadToken(indexPage.data.updatedLabel) === false,
      '实际：' + indexPage.data.updatedLabel);
    check('首页预测文案不漏出 undefined/NaN',
      hasBadToken(indexPage.data.forecast.text) === false, '实际：' + indexPage.data.forecast.text);
    check('首页预测不把未知说成持平',
      indexPage.data.forecast.text.indexOf('持平') < 0, '实际：' + indexPage.data.forecast.text);
    check('首页渲染里没有 undefined', hasBadToken(allText(indexPage.data)) === false);

    // 没有基线可比时（首次真实采集），涨跌额 0 是「未知」不是「持平」
    var noBaselineHome = JSON.parse(JSON.stringify(home));
    (noBaselineHome.prices || []).forEach(function (p) {
      p.changeAmount = 0;
      p.changeAt = '';
    });
    indexPage.applyHome(noBaselineHome);
    check('没有基线时不把未知显示成持平',
      indexPage.data.hero.changeText.indexOf('持平') < 0 &&
      indexPage.data.hero.changeText.indexOf('暂无') >= 0,
      '实际：' + indexPage.data.hero.changeText);
    check('没有基线时其余油品也不冒充持平',
      indexPage.data.prices.every(function (p) { return p.changeText.indexOf('持平') < 0; }),
      indexPage.data.prices.map(function (p) { return p.changeText; }).join(' / '));

    // 真实窗口下的展示（下面的过期夹具会覆盖它，先存下来给调价页对账用）
    var homeWindowTitle = indexPage.data.window.titleText;
    var homeWindowNote = indexPage.data.window.dateNote;
    var homeWindowNotice = indexPage.data.window.noticeText;

    /* ===== 推算：来源还没公布下一轮时，界面要给出预计时间并标明非官方 ===== */
    check('后端给了推算的下一轮调价日',
      !!(home.window && home.window.estimate && home.window.estimate.nextAdjustDate),
      JSON.stringify(home.window && home.window.estimate));
    check('推算值带口径说明与推算依据',
      !!(home.window.estimate && home.window.estimate.note &&
        home.window.estimate.note.indexOf('非官方') >= 0 && home.window.estimate.basedOn),
      JSON.stringify(home.window.estimate));
    check('下次公告发布日与下一轮调价日同一天（实测 35 条公告均在调价当天发布）',
      home.window.estimate.nextNoticeDate === home.window.estimate.nextAdjustDate,
      home.window.estimate.nextNoticeDate + ' vs ' + home.window.estimate.nextAdjustDate);
    // ⚠️ 期望值从夹具数据推导，不写死日期：
    //   以前这里钉死 2026-11-12 / 2026-11-26，而夹具里最近一次调价是 11-02，
    //   基准（执行日）自然是 11-01、下一轮自然是 11-13 ——
    //   断言与夹具对不上，测的是「硬编码的日期过期了」，不是代码对不对。
    //
    //   基准的口径：官方公告的执行日 / 历史推导节点的**生效日减一天**
    //   （新价从次日 00:00 才开始挂牌），且都不得晚于今天
    //   （来源可能已经预告了下一轮，那不算「已发生」）。
    var expectedBase = '';
    (await dao.notices.listPublic('official', 60, 0)).forEach(function (n) {
      var d = String(n.executeAt || '').slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d <= FIXED_TODAY && d > expectedBase) expectedBase = d;
    });
    (await dao.events.listAll()).forEach(function (e) {
      var exec = shiftDay(String(e.date || '').slice(0, 10), -1);
      if (/^\d{4}-\d{2}-\d{2}$/.test(exec) && exec <= FIXED_TODAY && exec > expectedBase) expectedBase = exec;
    });
    check('推算基准是最近一次实际调价的执行日',
      home.window.estimate.basedOn === expectedBase,
      '基准=' + home.window.estimate.basedOn + ' / 期望=' + expectedBase);
    var expectedNext = shared.ADJUST_CYCLE.estimateNextAdjustDate(expectedBase);
    check('推算的下一轮调价日是 10 个工作日之后',
      home.window.estimate.nextAdjustDate === expectedNext,
      home.window.estimate.nextAdjustDate + ' / 期望=' + expectedNext);

    // 窗口已经过去（来源还没公布下一轮）：不能再写「下一次…距窗口 -1 天」
    //
    // ⚠️ 这里要分两种情况，原来只测了一种：
    //   A. 推算值**有效**（基准新、推出来的下一轮在未来）→ 用推算值当主日期；
    //   B. 推算值**自己也过期了**（基准太久没更新，推出来的「下一轮」在过去）→
    //      拿它当「预计下次调价窗口」会写出「已过 5 天 · 等待下一轮公布」，
    //      这种时候只能退回来源那一轮，标题写「上一轮调价窗口」。
    var freshEstimate = JSON.parse(JSON.stringify(home.window.estimate));
    freshEstimate.nextAdjustDate = '2026-11-28';
    freshEstimate.nextNoticeDate = '2026-11-28';
    freshEstimate.daysLeft = 10;
    var expiredHome = JSON.parse(JSON.stringify(home));
    expiredHome.window = Object.assign({}, expiredHome.window || {}, { daysLeft: -1, estimate: freshEstimate });
    indexPage.applyHome(expiredHome);
    check('窗口过期但推算值有效时，标题是预计下次调价窗口',
      indexPage.data.window.titleText === '预计下次调价窗口', indexPage.data.window.titleText);
    check('窗口过期但推算值有效时，主日期换成推算值',
      indexPage.data.window.dateText.indexOf('11月28日') >= 0,
      indexPage.data.window.dateText + ' / 推算 ' + freshEstimate.nextAdjustDate);
    check('窗口过期但推算值有效时，明确标了推算 · 非官方',
      indexPage.data.window.dateNote.indexOf('推算') >= 0 &&
      indexPage.data.window.dateNote.indexOf('非官方') >= 0,
      indexPage.data.window.dateNote);
    check('窗口过期但推算值有效时，倒计时用推算的剩余天数，不是负数',
      indexPage.data.window.daysLeft > 0 &&
      indexPage.data.window.daysLeft === freshEstimate.daysLeft,
      String(indexPage.data.window.daysLeft));
    check('窗口过期但推算值有效时，不挂失效的预测',
      indexPage.data.forecast.text.indexOf('预计') < 0, indexPage.data.forecast.text);

    // 推算值自己也过期了（推算基准太久没更新，推出来的「下一轮」落在过去）
    //
    // ⚠️ 这里**显式**把推算值改成过期：夹具的时间线现在是自洽的
    //    （调价节点、历史价、窗口都按同一个锚点平移，推算日落在未来），
    //    「推算也过期」是另一种状态，得自己造出来测 ——
    //    以前它是靠夹具里「调价节点日期没跟着平移」意外造成的。
    var staleHome = JSON.parse(JSON.stringify(home));
    var staleEstimate = JSON.parse(JSON.stringify(home.window.estimate || {}));
    staleEstimate.nextAdjustDate = '2026-11-13';
    staleEstimate.nextNoticeDate = '2026-11-13';
    staleEstimate.daysLeft = -5;
    staleHome.window = Object.assign({}, staleHome.window || {}, {
      daysLeft: -1,
      estimate: staleEstimate
    });
    indexPage.applyHome(staleHome);
    check('推算值也过期时退回「上一轮调价窗口」',
      indexPage.data.window.titleText === '上一轮调价窗口', indexPage.data.window.titleText);
    check('推算值也过期时倒计时不是负数',
      indexPage.data.window.daysLeft === -1 && indexPage.data.window.passedDays === 1,
      String(indexPage.data.window.daysLeft));
    check('推算值也过期时不挂失效的预测',
      indexPage.data.forecast.text.indexOf('预计') < 0, indexPage.data.forecast.text);
    check('推算值也过期时不显示「预计下次通知」',
      !indexPage.data.window.noticeText, indexPage.data.window.noticeText);
    // 回到真实窗口状态：后面的用例按正常展示来断言
    indexPage.applyHome(home);

    // 「下次通知」= 下一轮调价公告的发布日
    check('首页给出下次通知时间',
      indexPage.data.window.noticeText.indexOf('预计') >= 0 &&
      indexPage.data.window.noticeText.indexOf('发布公告') >= 0,
      indexPage.data.window.noticeText);
    check('首页的下次通知与窗口日期同一天',
      indexPage.data.window.noticeText.indexOf(
        home.window.date.slice(5).replace('-', '月') + '日') >= 0,
      indexPage.data.window.noticeText);
    check('首页写明了公告发布时间口径',
      indexPage.data.window.noticeNote.indexOf('当天') >= 0, indexPage.data.window.noticeNote);

    // 没有任何推算依据时（库里一条调价节点都没有）：只能退回「上一轮调价窗口」
    var noEstimateHome = JSON.parse(JSON.stringify(home));
    noEstimateHome.window = Object.assign({}, noEstimateHome.window || {}, { daysLeft: -1 });
    delete noEstimateHome.window.estimate;
    indexPage.applyHome(noEstimateHome);
    check('没有推算依据时窗口退回上一轮',
      indexPage.data.window.titleText === '上一轮调价窗口', indexPage.data.window.titleText);
    check('没有推算依据时不显示负数倒计时',
      indexPage.data.window.daysLeft === -1 && indexPage.data.window.passedDays === 1,
      String(indexPage.data.window.daysLeft));
    check('没有推算依据时不给「下次通知」（下一轮是哪天根本不知道）',
      !indexPage.data.window.noticeText, indexPage.data.window.noticeText);

    // 调价页
    var noticePage = makeInstance(loadPageDef('pages/notice/notice.js'));
    await noticePage.load();
    check('调价页拿到通知', noticePage.data.notices.length > 0);
    check('调价页通知标题非空', !!noticePage.data.notices[0].title);
    check('调价页通知写明了官方吨价',
      !!noticePage.data.notices[0].officialText &&
      noticePage.data.notices[0].officialText.indexOf('元/吨') >= 0,
      noticePage.data.notices[0].officialText);
    check('调价页通知标明每升幅度不是官方公布值',
      !!noticePage.data.notices[0].deltaNote,
      noticePage.data.notices[0].deltaNote);
    check('调价页通知写明了每升幅度的口径',
      noticePage.data.notices[0].deltaNote.indexOf('挂牌价') >= 0,
      noticePage.data.notices[0].deltaNote);
    // 两个弹层必须同一口径：同一轮通知的调价前后价表要一模一样
    noticePage.onOpenNotice({
      currentTarget: { dataset: { id: noticePage.data.notices[0].id, kind: 'official' } }
    });
    check('首页与调价页的调价前后价表完全一致',
      JSON.stringify(noticePage.data.detail.prices) === JSON.stringify(indexPage.data.notice.priceRows),
      JSON.stringify(noticePage.data.detail.prices) + ' vs ' + JSON.stringify(indexPage.data.notice.priceRows));
    // 原始通知在页面实例上（notice.js 的 _rawNotices），列表项只留展示字段
    var shownRaw = noticePage._rawNotices || [];
    check('调价页只显示可信公告',
      shownRaw.every(function (n) {
        return String(n.executeAt || '').slice(0, 10) !== parsedPartial.executeAt;
      }),
      shownRaw.map(function (n) {
        return String(n.executeAt || '').slice(0, 10);
      }).join(' / '));
    // 调价页的来源条已删（2026-12-09）：同步状态行已经在写「检查更新」的时间。
    check('调价页不再有来源条', noticePage.data.sourceText === undefined);
    check('调价页同步状态行带检查时间',
      /\d{2}-\d{2} \d{2}:\d{2} 检查更新/.test(noticePage.data.sync.checkedText),
      noticePage.data.sync.checkedText);
    check('采集有存疑条目时同步状态显示「等待人工核对」',
      noticePage.data.sync.statusText === '等待人工核对', noticePage.data.sync.statusText);
    check('调价页渲染里没有 undefined', hasBadToken(allText(noticePage.data)) === false);
    check('调价页给出下次通知时间',
      noticePage.data.window.noticeText.indexOf('发布公告') >= 0,
      noticePage.data.window.noticeText);
    // 两页的窗口卡是同一套规则（utils/format.windowMeta），展示必须一模一样
    check('调价页与首页的下次通知同一口径',
      noticePage.data.window.noticeText === homeWindowNotice,
      noticePage.data.window.noticeText + ' vs ' + homeWindowNotice);
    check('调价页与首页的窗口标题同一口径',
      noticePage.data.window.titleText === homeWindowTitle,
      noticePage.data.window.titleText + ' vs ' + homeWindowTitle);
    check('调价页与首页的窗口口径说明同一口径',
      noticePage.data.window.dateNote === homeWindowNote,
      noticePage.data.window.dateNote + ' vs ' + homeWindowNote);

    // 来源健康：主源被拒、备源接管时要说一句（数据是新的，但来源变了）
    check('同步状态带来源健康列表',
      Array.isArray(noticeList.sync.sources) && noticeList.sync.sources.length > 0,
      JSON.stringify(noticeList.sync.sources));
    var degradedPayload = JSON.parse(JSON.stringify(noticeList));
    degradedPayload.sync.sources = [
      { id: 'xmgcn', name: '油价网', status: 'degraded', blocked: true, internal: false, takenOver: 31 }
    ];
    noticePage.applyNotices(degradedPayload);
    check('主源不可用时调价页说明白',
      noticePage.data.sync.hintText.indexOf('油价网') >= 0 &&
      noticePage.data.sync.hintText.indexOf('备源') >= 0, noticePage.data.sync.hintText);
    // 「这个源没抓到」不等于「备源接住了」：全都失败时不能这么说
    var noBackupPayload = JSON.parse(JSON.stringify(noticeList));
    noBackupPayload.sync.sources = [
      { id: 'xmgcn', name: '油价网', status: 'degraded', blocked: true, internal: false, takenOver: 0 }
    ];
    noticePage.applyNotices(noBackupPayload);
    check('没有备源接住时不谎称「已由备源供数」',
      noticePage.data.sync.hintText.indexOf('备源') < 0, noticePage.data.sync.hintText);
    var internalPayload = JSON.parse(JSON.stringify(noticeList));
    internalPayload.sync.sources = [
      { id: 'xmgcn-timeline', name: '油价网·官方调价时间表', status: 'degraded', blocked: true, internal: true, takenOver: 0 }
    ];
    noticePage.applyNotices(internalPayload);
    check('内部源（口径互校）出问题不提示给用户',
      noticePage.data.sync.hintText === '', noticePage.data.sync.hintText);
    // 回到真实响应，后面的用例按真实数据断言
    noticePage.applyNotices(noticeList);
    // 来源已公布下一轮时：标题是「下一次调价窗口」，不标推算
    check('来源已公布下一轮时标题是下一次调价窗口',
      homeWindowTitle === '下一次调价窗口', homeWindowTitle);
    check('来源已公布下一轮时不标推算',
      homeWindowNote.indexOf('推算') < 0, homeWindowNote);

    // 调价页：来源过期、推算值有效时，进度条要按新周期算
    //
    // ⚠️ 进度必须落在 0~100：推算值的剩余天数为负时（推算日已过去），
    // 「已过去的天数」会超过整个周期，算出来是 142% —— 满格还要再显示天数，
    // 自相矛盾。所以推算值过期时不按新周期算，改用来源那一轮的进度。
    var expiredNoticePayload = JSON.parse(JSON.stringify(noticeList));
    expiredNoticePayload.window.daysLeft = -1;
    expiredNoticePayload.window.estimate = freshEstimate;
    noticePage.applyNotices(expiredNoticePayload);
    var expTotal = dayDiffOf(freshEstimate.basedOn, freshEstimate.nextAdjustDate);
    var expProgress = expTotal > 0
      ? Math.round((expTotal - freshEstimate.daysLeft) / expTotal * 100)
      : -1;
    check('调价页推算态下进度条按新周期算',
      expProgress >= 0 && expProgress <= 100 && noticePage.data.window.progress === expProgress,
      '实际 ' + noticePage.data.window.progress + ' / 期望 ' + expProgress);
    check('调价页推算态下标题是预计下次调价窗口',
      noticePage.data.window.titleText === '预计下次调价窗口',
      noticePage.data.window.titleText);

    // 推算值自己也过期时：退回上一轮，不能再写「预计下次调价窗口」
    // ⚠️ 同样显式把推算值改成过期（理由见首页那处）
    var staleNoticePayload = JSON.parse(JSON.stringify(noticeList));
    staleNoticePayload.window.daysLeft = -1;
    staleNoticePayload.window.estimate = JSON.parse(
      JSON.stringify(noticeList.window.estimate || {})
    );
    staleNoticePayload.window.estimate.nextAdjustDate = '2026-11-13';
    staleNoticePayload.window.estimate.nextNoticeDate = '2026-11-13';
    staleNoticePayload.window.estimate.daysLeft = -5;
    noticePage.applyNotices(staleNoticePayload);
    check('调价页推算值也过期时退回上一轮窗口',
      noticePage.data.window.titleText === '上一轮调价窗口',
      noticePage.data.window.titleText);
    check('调价页推算值也过期时进度条不超过 100',
      noticePage.data.window.progress >= 0 && noticePage.data.window.progress <= 100,
      String(noticePage.data.window.progress));

    // 详情弹层：幅度未知的油品要显示 '--'，不能显示 0.00（那是「持平」，不是「不知道」）
    noticePage._rawNotices = [{
      id: 'probe', kind: 'official', title: '幅度未知的油品',
      publishedAt: '2026-11-16T03:30:00.000Z',
      source: { name: '探针', url: '' },
      prices: {
        '92': { before: 8.91, after: 8.39, delta: -0.52, basis: 'local' },
        '95': { before: 9.65, after: 9.28, delta: -0.37, basis: 'ton' },
        '98': { before: null, after: 11.09, delta: null }
      }
    }];
    noticePage.data.notices = [{ id: 'probe', kind: 'official', title: '幅度未知的油品' }];
    noticePage.onOpenNotice({ currentTarget: { dataset: { id: 'probe', kind: 'official' } } });
    check('详情里幅度未知的油品显示 -- 而不是 0.00',
      noticePage.data.detail.prices.every(function (p) { return p.deltaText !== '0.00'; }) &&
      noticePage.data.detail.prices.some(function (p) { return p.deltaText === '--'; }),
      JSON.stringify(noticePage.data.detail.prices));
    check('详情里折算出来的调后价挂着「折算」标签',
      noticePage.data.detail.prices.some(function (p) { return p.basisTag === '折算'; }),
      JSON.stringify(noticePage.data.detail.prices));
    check('折算出来的调后价要标清是非官方',
      noticePage.data.detail.priceNote.indexOf('非官方') >= 0,
      noticePage.data.detail.priceNote);

    // 走势页
    var trendPage = makeInstance(loadPageDef('pages/trend/trend.js'));
    await trendPage.load();
    check('走势页价格不是 --（后端有数据）', trendPage.data.priceText !== '--',
      '实际：' + trendPage.data.priceText);
    check('走势页顶条显示数据更新时间',
      /^数据更新于 \d{2}-\d{2} \d{2}:\d{2}$/.test(trendPage.data.updatedLabel),
      '实际：' + trendPage.data.updatedLabel);
    check('走势页来源正常时不报警', trendPage.data.sourceWarn === false);
    var fmtSource = require(path.join(ROOT, 'utils', 'format.js'));
    check('来源不是 live 时来源条会报警（顶条才会变黄）',
      fmtSource.sourceLine({ mode: 'demo' }).warn === true &&
      fmtSource.sourceLine({ mode: 'live' }).warn === false);

    // 时间口径：后端的 TIMESTAMPTZ 序列化成 UTC 串，界面必须显示北京时间（UTC+8）
    check('带 Z 的时间串按北京时间显示（不直接截 UTC）',
      fmtSource.dateTime('2026-12-09T09:30:18.616Z') === '12-09 17:30' &&
      fmtSource.dateTime('2026-12-09T15:00:01.160Z') === '12-09 23:00',
      fmtSource.dateTime('2026-12-09T09:30:18.616Z'));
    check('带偏移的时间串换算成北京时间',
      fmtSource.dateTime('2026-11-02T18:00:00+08:00') === '11-02 18:00' &&
      fmtSource.dateTime('2026-11-02T18:00:00+09:00') === '11-02 17:00' &&
      fmtSource.dateTime('2026-11-02T18:00:00-05:00') === '11-03 07:00');
    check('不带时区的串原样截取（国际行情报价时刻、走势图气泡日期）',
      fmtSource.dateTime('2026-11-17 22:45:00') === '11-17 22:45' &&
      fmtSource.dateTime('2026-11-02T18:00:00') === '11-02 18:00');
    check('顶条的「数据更新于」用的是北京时间',
      fmtSource.updatedLine('2026-12-09T09:30:18.616Z') === '数据更新于 12-09 17:30',
      fmtSource.updatedLine('2026-12-09T09:30:18.616Z'));
    check('走势页事件带 date（wx:key 指向的字段真实存在）',
      trendPage.data.events.every(function (e) { return !!e.date; }));
    check('走势页事件 direction 是三态',
      trendPage.data.events.every(function (e) {
        return ['up', 'down', 'flat'].indexOf(e.direction) >= 0;
      }));
    check('走势页保留每升幅度的挂牌价测算标记',
      trendPage.data.events.some(function (e) { return e.measured === true; }),
      JSON.stringify(trendPage.data.events));
    // 节点列表最新在上：后端按日期升序给（曲线要左旧右新），页面负责倒过来
    check('走势页真实响应的调价节点最新在上（按日期降序）',
      trendPage.data.events.every(function (e, i, arr) {
        return i === 0 || arr[i - 1].date >= e.date;
      }),
      JSON.stringify(trendPage.data.events.map(function (e) { return e.date; })));
    check('走势页渲染里没有 undefined', hasBadToken(allText(trendPage.data)) === false);

    // 幅度未知的调价节点要显示 '--'，不能显示 0.00（那是「持平」，不是「不知道」）
    trendPage.applyTrend({
      region: { code: '440000', fullName: '广东 · 广州' },
      fuel: { id: '92', name: '92# 汽油' },
      points: [{ date: '2026-11-01', value: 8.9 }, { date: '2026-11-02', value: 8.9 }],
      axis: ['11/01', '11/01', '11/02'],
      events: [{
        date: '2026-11-02', title: '幅度未知的调价',
        amount: null, amountKnown: false, direction: 'down', priceAfter: 8.9
      }],
      price: 8.9, deltaPercent: 0, direction: 'flat', rangeLabel: '近 3 个月',
      low: 8.9, high: 8.9, count: 1,
      source: { mode: 'live', name: '服务端定时采集' }
    });
    check('走势页幅度未知的节点显示 -- 而不是 0.00',
      trendPage.data.events.length === 1 && trendPage.data.events[0].deltaText === '--',
      JSON.stringify(trendPage.data.events));

    // 调价节点列表最新在上：喂升序节点，页面必须倒成降序（不依赖后端顺序）
    trendPage.applyTrend({
      region: { code: '440000', fullName: '广东 · 广州' },
      fuel: { id: '92', name: '92# 汽油' },
      points: [{ date: '2026-10-01', value: 9.1 }, { date: '2026-11-13', value: 8.39 }],
      axis: ['10/01', '10/31', '11/13'],
      events: [
        { date: '2026-10-15', title: '较早一轮', amount: 0.1, amountKnown: true, direction: 'up', priceAfter: 9.1 },
        { date: '2026-10-29', title: '中间一轮', amount: -0.2, amountKnown: true, direction: 'down', priceAfter: 8.9 },
        { date: '2026-11-13', title: '最近一轮', amount: -0.52, amountKnown: true, direction: 'down', priceAfter: 8.39 }
      ],
      price: 8.39, deltaPercent: -7.8, direction: 'down', rangeLabel: '近 3 个月',
      low: 8.39, high: 9.1, count: 3,
      source: { mode: 'live', name: '服务端定时采集' }
    });
    check('走势页把升序节点倒成最新在上',
      trendPage.data.events.map(function (e) { return e.date; }).join(',') === '2026-11-13,2026-10-29,2026-10-15',
      JSON.stringify(trendPage.data.events.map(function (e) { return e.date; })));

    // 国际页
    var globalPage = makeInstance(loadPageDef('pages/global/global.js'));
    await globalPage.load();
    check('国际页价格不是 --', globalPage.data.market.priceText !== '--',
      '实际：' + globalPage.data.market.priceText);
    check('国际页延时文案不漏出 undefined',
      hasBadToken(globalPage.data.delayText) === false, '实际：' + globalPage.data.delayText);
    check('国际页品种代码非空', !!globalPage.data.market.code);
    // 国际页的来源条已删（2026-12-09）：行情卡上本来就写着报价时间。
    check('国际页不再有来源条', globalPage.data.sourceText === undefined);
    check('国际页行情卡带报价时间', !!globalPage.data.market.quoteTime,
      globalPage.data.market.quoteTime);
    check('国际页 axis 是数组不是字符串',
      Array.isArray(globalPage.data.market.axis) && globalPage.data.market.axis.length === 3,
      JSON.stringify(globalPage.data.market.axis));
    check('国际页显示品种口径（用户要能对得上新闻里的数）',
      typeof globalPage.data.market.basis === 'string' && globalPage.data.market.basis.length > 0,
      globalPage.data.market.basis);
    check('国际页渲染里没有 undefined', hasBadToken(allText(globalPage.data)) === false);

    // 国际页空态：服务端说「还没采到行情」时，
    // 既不能显示「真实数据」，也不能拿演示曲线顶上（国际行情的演示数据已删）
    await dao.markets.removeBySource('market-brent');
    await dao.markets.removeBySource('market-wti');
    await globalPage.load();
    check('国际页空态：标记为空态', globalPage.data.dataEmpty === true,
      JSON.stringify(globalPage.data.market));
    check('国际页空态：价格显示 -- 而不是假价格',
      globalPage.data.market.priceText === '--', globalPage.data.market.priceText);
    check('国际页空态：整页不声称「真实数据」',
      allText(globalPage.data).indexOf('真实数据') < 0, allText(globalPage.data).slice(0, 200));
    check('国际页空态：脚注说清楚还没采到',
      globalPage.data.sourceNote.indexOf('还没有采集到') >= 0, globalPage.data.sourceNote);
    check('国际页空态：渲染里没有 undefined', hasBadToken(allText(globalPage.data)) === false);

    // 提醒页
    var alertPage = makeInstance(loadPageDef('pages/alert/alert.js'));
    await alertPage.load();
    check('提醒页顶条显示数据更新时间',
      /^数据更新于 \d{2}-\d{2} \d{2}:\d{2}$/.test(alertPage.data.updatedLabel),
      '实际：' + alertPage.data.updatedLabel);
    check('提醒页来源正常时不报警', alertPage.data.sourceWarn === false);
    check('提醒页当前价不是 --', alertPage.data.currentPriceText !== '--',
      '实际：' + alertPage.data.currentPriceText);
    check('提醒页渲染里没有 undefined', hasBadToken(allText(alertPage.data)) === false);

    var failedLog = await dao.logs.reserve({
      userId: TEST_OPENID, dedupKey: 'contract::failed-history', payload: { title: '测试失败提醒', price: 8.39 }
    });
    await dao.logs.markResult(failedLog.id, false, '网络超时');
    await alertPage.load();
    check('后端失败记录在提醒历史中显示为失败',
      alertPage.data.history.some(function (h) { return h.sent === false && h.channel.indexOf('发送失败') >= 0; }),
      JSON.stringify(alertPage.data.history));

    alertPage._pendingGrant = true;
    var permissionOpened = 0;
    var pendingRetried = 0;
    alertPage.onOpenPermission = function () { permissionOpened++; };
    alertPage.onRetrySave = function () { pendingRetried++; };
    alertPage.onSubscriptionAction();
    check('授权已取得但未同步时只重试保存', pendingRetried === 1 && permissionOpened === 0);
    alertPage._pendingGrant = false;

    // 首次 wx.login 失败不能把并发 Promise 永久卡住：下一次必须重新登录。
    var loginCloudPath = require.resolve(path.join(ROOT, 'utils', 'cloud.js'));
    delete require.cache[loginCloudPath];
    var loginCloud = require(loginCloudPath);
    var originalLogin = wx.login;
    var loginCalls = 0;
    try {
      wx.login = function (opts) {
        loginCalls++;
        if (loginCalls === 1) {
          setTimeout(function () {
            if (opts.fail) opts.fail({ errMsg: 'login:fail' });
          }, 0);
        } else if (opts.success) {
          opts.success({ code: 'contract-retry-code' });
        }
      };
      loginCloud.initCloud({});
      var firstLogin = await loginCloud.loginReady();
      var secondLogin = await loginCloud.loginReady();
      check('wx.login 第一次失败后第二次可重试', firstLogin === null && !!secondLogin && loginCalls === 2,
        JSON.stringify({ firstLogin: firstLogin, secondLogin: !!secondLogin, loginCalls: loginCalls }));
    } finally {
      wx.login = originalLogin;
    }

    // 开关关掉时，摘要必须如实写「已停用」
    // ⚠️ 以前两段摘要写死「向我发送微信订阅消息」，开关关了也在说这句话。
    alertPage.setData({
      rule: Object.assign({}, alertPage.data.rule, { officialDrop: false, targetEnabled: false })
    });
    alertPage.applyRule();
    check('官方降价开关关掉时摘要写「已停用」',
      alertPage.data.officialSummary.indexOf('已停用') >= 0, alertPage.data.officialSummary);
    check('目标价开关关掉时摘要写「已停用」',
      alertPage.data.targetSummary.indexOf('已停用') >= 0, alertPage.data.targetSummary);

    // 没有当前价时不能说「再降 0.00 元时提醒」（那是把「不知道」当成「差 0 元」）
    alertPage._price = null;
    alertPage.applyRule();
    check('没有当前价时目标价差额写「暂无当前价」',
      alertPage.data.targetCaption.indexOf('暂无当前价') >= 0 &&
      alertPage.data.targetCaption.indexOf('0.00') < 0,
      alertPage.data.targetCaption);

    /* ===== 四、空值不许冒充 0.00 ===== */
    console.log('\n--- 空值不许冒充 0.00 ---');
    var fmt = require(path.join(ROOT, 'utils', 'format.js'));
    check('fmt.price(null) 是 --', fmt.price(null) === '--');
    check('fmt.price(undefined) 是 --', fmt.price(undefined) === '--');
    check("fmt.price('') 是 --", fmt.price('') === '--');
    check('fmt.price(0) 仍然是 0.00（0 是真实价格）', fmt.price(0) === '0.00');
    check('fmt.priceValue(null) 是 null（区别于 0）', fmt.priceValue(null) === null);
    check('fmt.priceValue(0) 是 0', fmt.priceValue(0) === 0);

    /* ===== 五、后端「合法为空」不该当成失败 ===== */
    console.log('\n--- 合法为空：显示空态，不当成失败 ---');
    // 模拟「这个地区还没采到挂牌价」：把该地区的当前价删掉
    await dbModule.pool.query('DELETE FROM oil_prices WHERE region_code = $1', ['440000']);
    var emptyPage = makeInstance(loadPageDef('pages/index/index.js'));
    await emptyPage.load('440000');
    check('没采到价时首页进入空态', emptyPage.data.dataEmpty === true);
    check('没采到价时不显示 0.00 的假价格',
      allText(emptyPage.data).indexOf('0.00') < 0, allText(emptyPage.data).slice(0, 200));
    check('没采到价时「当前数据源」仍写服务端采集（不是兜底数据）',
      emptyPage.data.sourceName === '服务端采集数据', emptyPage.data.sourceName);
    check('没采到价时首页没有来源条', emptyPage.data.sourceText === undefined);
    // 还原价格，后面的用例还要用
    await fixtures.seed();

    /* ===== 六、后端不可达：如实失败，不给假数据 ===== */
    console.log('\n--- 后端不可达：如实失败 ---');
    await new Promise(function (r) {
      server.close(r);
      if (server.closeAllConnections) server.closeAllConnections();
    });

    // ⚠️ 以前这里是「回落演示源」：后端一挂就显示内置演示数据，
    //    用户看到的是一份看起来很正常的价格，根本不知道服务已经挂了。
    //    演示数据已删除，现在的行为是如实失败（失败态 + 重试按钮）——
    //    宁可告诉用户读不到，也不给一份假价格。
    var downIndex = makeInstance(loadPageDef('pages/index/index.js'));
    await downIndex.load('440000');
    check('后端挂了首页显示失败态', !!downIndex.data.loadError, downIndex.data.loadError);
    check('后端挂了首页不显示任何价格',
      !downIndex.data.prices || downIndex.data.prices.length === 0,
      '实际：' + (downIndex.data.prices ? downIndex.data.prices.length : '无'));
    check('后端挂了不出现「演示数据」字样',
      allText(downIndex.data).indexOf('演示数据') < 0, allText(downIndex.data).slice(0, 160));
    check('后端挂了不谎称真实数据',
      allText(downIndex.data).indexOf('真实数据') < 0, allText(downIndex.data).slice(0, 160));
    check('后端挂了渲染里没有 undefined', hasBadToken(allText(downIndex.data)) === false);

    // 走势、调价、提醒、国际行情四页同样要如实失败，不能各说各话
    var downPages = [
      ['pages/trend/trend.js', '走势'],
      ['pages/notice/notice.js', '调价'],
      ['pages/alert/alert.js', '提醒'],
      ['pages/global/global.js', '国际行情']
    ];
    for (var di = 0; di < downPages.length; di++) {
      var downLabel = downPages[di][1];
      var downPage = makeInstance(loadPageDef(downPages[di][0]));
      await downPage.load();
      check(downLabel + '页在后端不可达时显示失败态',
        !!downPage.data.loadError, downPage.data.loadError);
      check(downLabel + '页在后端不可达时不谎称真实数据',
        allText(downPage.data).indexOf('真实数据') < 0,
        allText(downPage.data).slice(0, 160));
      check(downLabel + '页在后端不可达时渲染里没有 undefined',
        hasBadToken(allText(downPage.data)) === false);
    }

    // 提醒规则保存：后端不可达时必须如实报失败
    // ⚠️ 以前 utils/api.js 的 saveAlertRules 吞掉后端错误，页面紧接着弹「订阅已开启」——
    // 用户以为规则生效了，服务端一条都没写。
    var savePage = makeInstance(loadPageDef('pages/alert/alert.js'));
    savePage.setData({
      rule: {
        regionCode: '440000', fuelId: '92',
        officialDrop: true, targetEnabled: true, targetPrice: 7.11
      }
    });
    await savePage.saveAndReport(savePage.data.rule);
    check('后端不可达时提醒规则保存报失败',
      savePage.data.saveState === 'failed', savePage.data.saveState);
    check('保存失败时写明没有存到服务器',
      savePage.data.saveText.indexOf('未保存') >= 0, savePage.data.saveText);
    // 重新起服务，后面的用例还要用
    await new Promise(function (r) { server.listen(port, r); });

    /* ===== 七、竞态：先发后到的旧请求不能盖掉新结果 ===== */
    console.log('\n--- 竞态保护 ---');
    var racePage = makeInstance(loadPageDef('pages/index/index.js'));
    transport.delayRegion = '440000';
    transport.delayMs = 150;
    var slow = racePage.load('440000');
    var fast = racePage.load('510000');
    await Promise.all([slow, fast]);
    transport.delayRegion = '';
    transport.delayMs = 0;
    check('慢的旧请求后到也不能盖掉新结果',
      racePage.data.region && racePage.data.region.code === '510000',
      racePage.data.region ? racePage.data.region.code : JSON.stringify(racePage.data.region));

    /* ===== 八、生命周期：切走时复位弹层 ===== */
    console.log('\n--- 生命周期 ---');
    var sheetPage = makeInstance(loadPageDef('pages/index/index.js'));
    sheetPage.setData({ sheetType: 'notice' });
    var seqBefore = sheetPage._reqSeq;
    sheetPage.onHide();
    check('切走时弹层状态复位', sheetPage.data.sheetType === '');
    check('切走时不清请求序号（否则切回来会重复取数）',
      sheetPage._reqSeq === seqBefore, String(sheetPage._reqSeq));

    var noticeSheetPage = makeInstance(loadPageDef('pages/notice/notice.js'));
    noticeSheetPage.setData({ sheetVisible: true });
    noticeSheetPage.onHide();
    check('调价页切走时也复位弹层', noticeSheetPage.data.sheetVisible === false);

    var store = require(path.join(ROOT, 'utils', 'store.js'));
    store.setRegion('510000', 'manual');
    var keepPage = makeInstance(loadPageDef('pages/index/index.js'));
    keepPage.setData({ sheetType: 'city' });
    keepPage.onHide();
    check('切走时不清用户已选的地区',
      store.getPrefs().regionCode === '510000', store.getPrefs().regionCode);

    [
      ['pages/index/index.js', '首页'],
      ['pages/trend/trend.js', '走势页'],
      ['pages/notice/notice.js', '调价页'],
      ['pages/alert/alert.js', '提醒页']
    ].forEach(function (entry) {
      var ttlPage = makeInstance(loadPageDef(entry[0]));
      var ttlLoads = 0;
      ttlPage.load = function () { ttlLoads++; return Promise.resolve(); };
      ttlPage._prefsKey = store.prefsKey(store.getPrefs());
      ttlPage._loadedAt = Date.now();
      ttlPage.onShow();
      check(entry[1] + ' 60 秒内 onShow 不重复取数', ttlLoads === 0, String(ttlLoads));
      ttlPage._loadedAt = Date.now() - 61000;
      ttlPage.onShow();
      check(entry[1] + ' 停留超过 60 秒 onShow 会刷新', ttlLoads === 1, String(ttlLoads));
    });

    /* ===== 九、切换油品：大卡推入 + 小卡补位 + 走势页滑块 ===== */
    console.log('\n--- 切换油品动效 ---');
    var switchStore = require(path.join(ROOT, 'utils', 'store.js'));
    var savedFuelId = switchStore.getPrefs().fuelId;
    var toastCount = 0;
    var origToast = wx.showToast;
    wx.showToast = function () { toastCount++; };
    try {
      var swapPage = makeInstance(loadPageDef('pages/index/index.js'));
      await swapPage.load('440000');
      var keysBefore = swapPage.data.prices.map(function (p) { return p.key; }).join(',');
      var price92 = swapPage.data.prices.filter(function (p) { return p.id === '92'; })[0].priceText;
      var gen0 = swapPage.data.heroList[0].gen;

      swapPage.onSelectFuel({ currentTarget: { dataset: { fuel: '95' } } });
      check('往后切：大卡换成 95#', swapPage.data.hero.id === '95' && swapPage.data.fuelId === '95',
        swapPage.data.hero.id);
      check('往后切：方向是 fwd（新内容从右进）', swapPage.data.swapDir === 'fwd', swapPage.data.swapDir);
      check('退场层留着上一油品的内容', swapPage.data.heroOutList.length === 1 &&
        swapPage.data.heroOutList[0].id === '92' && swapPage.data.heroOutList[0].priceText === price92,
        JSON.stringify(swapPage.data.heroOutList));
      check('切换后代数递增（同方向连切也会重播动画）', swapPage.data.heroList[0].gen > gen0,
        String(swapPage.data.heroList[0].gen));
      check('小卡的 key 换了（节点重建才会播入场动画）',
        swapPage.data.prices.map(function (p) { return p.key; }).join(',') !== keysBefore);
      check('补位的小卡跟着从右滑入，被选中的那张不播',
        swapPage.data.prices.every(function (p) {
          return p.id === '95' ? p.enter === '' : p.enter === 'in-right';
        }),
        swapPage.data.prices.map(function (p) { return p.id + ':' + p.enter; }).join(' '));
      check('切换不再弹 toast', toastCount === 0, String(toastCount));

      swapPage.onSelectFuel({ currentTarget: { dataset: { fuel: '92' } } });
      check('往前切：方向是 back，退场层换成 95#',
        swapPage.data.swapDir === 'back' && swapPage.data.heroOutList[0].id === '95',
        swapPage.data.swapDir + ' / ' + swapPage.data.heroOutList[0].id);

      swapPage.onSelectFuel({ currentTarget: { dataset: { fuel: '98' } } });
      swapPage.onSelectFuel({ currentTarget: { dataset: { fuel: '0' } } });
      check('连着切：退场层始终是上一个油品', swapPage.data.hero.id === '0' &&
        swapPage.data.heroOutList.length === 1 && swapPage.data.heroOutList[0].id === '98',
        JSON.stringify(swapPage.data.heroOutList.map(function (h) { return h.id; })));

      swapPage.onSelectFuel({ currentTarget: { dataset: { fuel: '0' } } });
      check('点当前油品不触发切换', swapPage.data.heroOutList[0].id === '98');
      swapPage.onHide();
      check('切走时退场层直接摘掉', swapPage.data.heroOutList.length === 0);

      // 走势页：滑块序号跟着油品走，入场动画等数据到了才播
      var swapTrend = makeInstance(loadPageDef('pages/trend/trend.js'));
      await swapTrend.load();
      swapTrend.onSelectFuel({ currentTarget: { dataset: { fuel: '98' } } });
      check('走势页切油品：滑块序号与油品一致', swapTrend.data.fuelId === '98' && swapTrend.data.fuelIndex === 2,
        swapTrend.data.fuelId + ' / ' + swapTrend.data.fuelIndex);
      check('数据没到之前不播入场动画', swapTrend.data.contentAnim === '', swapTrend.data.contentAnim);
      var waited = 0;
      while (swapTrend.data.contentAnim === '' && waited < 3000) {
        await new Promise(function (r) { setTimeout(r, 25); });
        waited += 25;
      }
      var firstAnim = swapTrend.data.contentAnim;
      check('数据到达后才播入场动画', /^swap-in-[ab]$/.test(firstAnim), firstAnim);
      check('走势页换成了 98# 的数据', swapTrend.data.fuelName.indexOf('98') >= 0, swapTrend.data.fuelName);
      swapTrend.onSelectFuel({ currentTarget: { dataset: { fuel: '0' } } });
      waited = 0;
      while (swapTrend.data.contentAnim === '' && waited < 3000) {
        await new Promise(function (r) { setTimeout(r, 25); });
        waited += 25;
      }
      check('连切两次用的不是同一个动画名（原地换同名不会重播）',
        /^swap-in-[ab]$/.test(swapTrend.data.contentAnim) && swapTrend.data.contentAnim !== firstAnim,
        firstAnim + ' → ' + swapTrend.data.contentAnim);
    } finally {
      wx.showToast = origToast;
      switchStore.setPrefs({ fuelId: savedFuelId });
    }

    console.log('\n--- 汇总 ---');
    console.log('检查 ' + checks + ' 项，失败 ' + failures.length + ' 项');
    if (failures.length) {
      failures.forEach(function (f) { console.log('  ✗ ' + f); });
      process.exitCode = 1;
    } else {
      console.log('全部通过。');
    }
  } finally {
    await new Promise(function (r) {
      server.close(r);
      if (server.closeAllConnections) server.closeAllConnections();
    });
    if (noticeServer) {
      await new Promise(function (r) { noticeServer.close(r); });
    }
  }
}

main().catch(function (err) {
  console.error('\n契约自检异常：', err && err.stack ? err.stack : err);
  process.exit(1);
});
