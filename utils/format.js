/** 通用格式化工具 */

function pad2(n) {
  return n < 10 ? '0' + n : '' + n;
}

/**
 * 空值判定。
 *
 * ⚠️ 不能靠 `Number(value)` 判断：Number(null) === 0、Number('') === 0，
 * 于是「后端没给价格」会被当成「价格是 0.00」显示出去 ——
 * 0.00 元/升 是真实价格，'--' 才是没有数据，两者不能混。
 */
function isBlank(value) {
  return value === null || value === undefined || value === '';
}

/** 价格：两位小数。没有数据统一显示 '--'，不冒充 0.00 */
function price(value) {
  if (isBlank(value)) return '--';
  var num = Number(value);
  if (!isFinite(num)) return '--';
  return num.toFixed(2);
}

/**
 * 价格数值：空值返回 null（区别于 0）。
 *
 * 给「还要继续算数」的调用点用 —— 拿 '--' 去 Number() 会得到 NaN，
 * 拿 0 去比较又会误判成「价格是 0」。这里把两种情况分开。
 */
function priceValue(value) {
  if (isBlank(value)) return null;
  var num = Number(value);
  return isFinite(num) ? num : null;
}

/** 带符号的金额：+0.06 / -0.08 / 0.00 */
function signed(value, digits) {
  if (isBlank(value)) return '--';
  var num = Number(value);
  if (!isFinite(num)) return '--';
  var text = num.toFixed(digits === undefined ? 2 : digits);
  if (num > 0) return '+' + text;
  return text;
}

/** 百分比：-2.13% */
function percent(value) {
  if (isBlank(value)) return '--';
  var num = Number(value);
  if (!isFinite(num)) return '--';
  return (num > 0 ? '+' : '') + num.toFixed(2) + '%';
}

/** 2026-11-02 → 11/02 */
function shortDate(dateStr) {
  if (!dateStr) return '';
  var parts = String(dateStr).slice(0, 10).split('-');
  if (parts.length !== 3) return dateStr;
  return parts[1] + '/' + parts[2];
}

/** 2026-11-02 → 11月02日 */
function cnDate(dateStr) {
  if (!dateStr) return '';
  var parts = String(dateStr).slice(0, 10).split('-');
  if (parts.length !== 3) return dateStr;
  return parts[1] + '月' + parts[2] + '日';
}

/** 2026-11-02T18:00:00+08:00 → 2026-11-02 */
function dateOnly(value) {
  return value ? String(value).slice(0, 10) : '';
}

/**
 * 2026-11-02T18:00:00+08:00 → 11-02 18:00
 *
 * ⚠️ 2026-12-09：带时区标记的串（Z 或 ±HH:MM）先换算成北京时间再取字段。
 * 后端的 TIMESTAMPTZ（oil_prices.updated_at、collector_runs 的时间列）经 pg
 * 读出来是 Date，JSON 序列化后是 UTC 串（如 `2026-12-09T09:30:18.616Z`），
 * 直接截字符串会把北京 17:30 的采集显示成 09:30（线上实测）。
 * 不带时区的串（'2026-11-17 22:45:00'、'2026-11-02T18:00:00'）按原样截取：
 * 那些本来就是北京时间（国际行情的报价时刻、走势图气泡的日期）。
 */
function dateTime(value) {
  if (!value) return '';
  var s = String(value);
  var zoned = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})$/.exec(s);
  if (zoned) {
    var utc = Date.UTC(Number(zoned[1]), Number(zoned[2]) - 1, Number(zoned[3]),
      Number(zoned[4]), Number(zoned[5]), Number(zoned[6] || 0));
    var offset = 0;
    if (zoned[7] !== 'Z') {
      var sign = zoned[7].charAt(0) === '-' ? -1 : 1;
      var digits = zoned[7].slice(1).replace(':', '');
      offset = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2)));
    }
    // 用 UTC getter 取换算后的字段，不依赖运行环境的本地时区
    var bj = new Date(utc - offset * 60000 + 8 * 3600000);
    return pad2(bj.getUTCMonth() + 1) + '-' + pad2(bj.getUTCDate()) + ' ' +
      pad2(bj.getUTCHours()) + ':' + pad2(bj.getUTCMinutes());
  }
  var d = s.slice(0, 10).split('-');
  var t = s.slice(11, 16);
  if (d.length !== 3) return s;
  return d[1] + '-' + d[2] + ' ' + t;
}

/** 2026-11-02 → 2026 年 11 月 2 日 */
function fullDate(dateStr) {
  if (!dateStr) return '';
  var parts = String(dateStr).slice(0, 10).split('-');
  if (parts.length !== 3) return dateStr;
  return parts[0] + ' 年 ' + Number(parts[1]) + ' 月 ' + Number(parts[2]) + ' 日';
}

/**
 * 采集同步状态 → 展示文案与样式。
 *
 * 单一真源：后端会新增状态，这里漏了映射，
 * 前端就会掉进「其他」分支显示成「同步异常」。
 *
 * ⚠️ 没有「演示数据」这一档：演示数据已删除，后端也不会给这个状态 ——
 *    真出现了，说明还有地方在造假数据。
 */
var SYNC_STATUS_META = {
  ok:      { text: '自动同步正常',       style: '' },
  idle:    { text: '真实数据源尚未接入', style: 'muted' },
  pending: { text: '等待人工核对',       style: 'warn' },
  partial: { text: '部分来源采集失败',   style: 'warn' },
  error:   { text: '采集出错',           style: 'error' }
};

/**
 * 来源健康提示：主源不可用、备源接管时说一句。
 *
 * ⚠️ 为什么要说：价格改由备源供数时，数据照样是新的，
 *    但「数据来自哪里」变了。项目铁律是**如实展示当前来源**，
 *    不说的话用户会以为一切正常 —— 2026-11-24 主源被站点拒绝时就是这样：
 *    31 个省全在用备源的价，界面一个字都没提。
 *
 * ⚠️ 内部源（口径互校之类）的问题不进界面：它的数据根本不展示给用户，
 *    报出来只会让人以为自己的价有问题。
 *
 * @param {Array} sources 后端给的来源健康列表
 * @returns {string} 空串 = 没有需要提示的
 */
function syncSourceHint(sources) {
  if (!sources || !sources.length) return '';
  var bad = sources.filter(function (s) {
    if (s.internal) return false;
    return s.blocked || s.status === 'degraded' || s.status === 'failed';
  });
  if (!bad.length) return '';
  var names = bad.map(function (s) { return s.name || s.id; });
  var text = names.join('、') + '暂不可用';
  // ⚠️ 只有「确实被备源接住了」才说「已由备源供数」——
  //    「这个源没抓到」不等于「备源接住了」（全都失败时不能这么说）
  var takenOver = 0;
  bad.forEach(function (s) {
    if (typeof s.takenOver === 'number') takenOver += s.takenOver;
  });
  if (takenOver) text += '，已由备源供数';
  return text;
}

/**
 * 同步状态的展示信息；未知状态给中性文案，不要报异常。
 *
 * @param {string} status 后端给的同步状态（payload.sync.status）
 * @returns {{text: string, style: string}}
 */
function syncStatus(status) {
  var meta = SYNC_STATUS_META[status] || null;
  return meta || { text: '同步状态未知', style: 'muted' };
}

/**
 * 调价窗口是否已过期。
 *
 * daysLeft < 0 = 来源还没公布下一轮，库里留着的是上一轮。
 * 这时不能写「下一次调价窗口」，也不该把失效的预测挂在下面。
 */
function windowExpired(daysLeft) {
  var n = Number(daysLeft);
  return isFinite(n) && n < 0;
}

/**
 * 调价窗口标题（首页与调价页共用一套规则，别各写一遍）。
 */
function windowTitle(daysLeft) {
  return windowExpired(daysLeft) ? '上一轮调价窗口' : '下一次调价窗口';
}

/** 倒计时文案 */
function countdown(daysLeft) {
  var n = Number(daysLeft);
  if (!isFinite(n)) return '--';
  if (n > 0) return '还有 ' + n + ' 天';
  if (n === 0) return '就是今天';
  return '已过 ' + Math.abs(n) + ' 天';
}

/**
 * 两个日期之间差几天（按 UTC 日历日算）。
 */
function dayDiff(fromDate, toDate) {
  var a = Date.parse(String(fromDate || '').slice(0, 10) + 'T00:00:00Z');
  var b = Date.parse(String(toDate || '').slice(0, 10) + 'T00:00:00Z');
  if (!isFinite(a) || !isFinite(b)) return 0;
  return Math.round((b - a) / 86400000);
}

/**
 * 调价窗口卡的展示文案（首页与调价页共用一套规则，别各写一遍）。
 *
 * ⚠️ 三条规则，缺一条界面就会自相矛盾：
 *   1. 来源已公布下一轮 → 主日期用来源日期，副说明写「预计时间 · 以官方公告为准」；
 *   2. 来源还没公布（库里留着上一轮，daysLeft < 0）→ 主日期改用**推算值**，
 *      并且必须标「推算 · 非官方」—— 绝不把猜测值当官方结果摆出去；
 *   3. 「下次通知」= 下一轮调价公告的发布日。
 *      实测 35 条发改委公告，发布日与调价执行日**全部是同一天**，
 *      所以它与下一轮调价日同一天，差别只在时刻：
 *      公告上午发，油价当晚 24:00 才变。
 *
 * @param {object} win 后端给的窗口对象
 * @returns {object} 页面直接可用的展示字段
 */
function windowMeta(win) {
  var w = win || {};
  var est = w.estimate || null;
  var hasEstimate = !!(est && est.nextAdjustDate);
  var srcDaysLeft = Number(w.daysLeft);
  if (!isFinite(srcDaysLeft)) srcDaysLeft = 0;
  var expired = windowExpired(srcDaysLeft);
  // 来源根本没给窗口（库里一条窗口记录都没有）时，主日期也只能来自推算值 ——
  // 标「推算 · 非官方」，不能装作是来源公布的。
  var noSource = !w.date;
  // ⚠️ 推算值**自己**也可能已经过期：推算基准（最近一次实际调价日）太久没更新时，
  // 推算出来的「下一轮」落在过去 —— 那不是「预计下次调价窗口」，
  // 是一个早就过去的日期。继续用它，界面上就会出现
  // 「预计下次调价窗口 · 已过 5 天」这种自相矛盾的话。
  // 这种时候宁可退回来源那一轮（标「上一轮」），也不拿过期推算冒充下一轮。
  var estDaysLeft = hasEstimate ? Number(est.daysLeft) : NaN;
  var estimateExpired = hasEstimate && isFinite(estDaysLeft) && estDaysLeft < 0;
  // 来源过期（或压根没有）且有**没过期的**推算 → 用推算值当主日期；
  // 否则一律用来源日期（来源优先）
  var useEstimate = hasEstimate && !estimateExpired && (expired || noSource);
  // 既没有来源窗口、推算也过期了：既没有日期，也没有可信的下一轮时间。
  // 这种组合不能显示「下一次调价窗口 / 就是今天」——
  // 那是在没有日期的情况下说「就是今天」，看着像有结论。
  var noSourceStale = noSource && estimateExpired;

  var dateStr = useEstimate ? est.nextAdjustDate : (w.date || '');
  var daysLeft = useEstimate ? (Number(est.daysLeft) || 0) : srcDaysLeft;
  // 「下次通知」只在能确定「下一轮」时才给：
  //   来源已公布下一轮 → 就是那一轮（公告在调价当天发布）；
  //   来源过期且有推算 → 推算出来的那一轮；
  //   来源过期又没有推算依据 → 下一轮是哪天根本不知道，宁可不给，
  //   拿过期窗口的日期冒充「下次通知」是错的。
  var noticeDate = '';
  if (useEstimate) noticeDate = est.nextNoticeDate || dateStr;
  else if (!expired) noticeDate = dateStr;
  var time = w.time || '24:00';

  // 周期进度：
  //   主日期是来源窗口时，用来源自己的 cycleStart；
  //   主日期换成推算值时，进度必须按「上一轮调价日 → 推算的下一轮」重算 ——
  //   否则进度条还是上一轮的，跟卡片上的日期对不上（一条满格，
  //   底下写着「还有 6 天」）。
  var progress = w.progress === undefined ? 0 : w.progress;
  var cycleStarted = !!w.cycleStarted;
  if (useEstimate && est.basedOn && est.nextAdjustDate) {
    var total = dayDiff(est.basedOn, est.nextAdjustDate);
    if (total > 0) {
      var elapsed = total - (Number(est.daysLeft) || 0);
      progress = Math.min(100, Math.max(0, Math.round(elapsed / total * 100)));
      cycleStarted = elapsed > 0;
    }
  }

  return {
    hasDate: !!dateStr,
    dateStr: dateStr,
    // 首页用带时刻的写法，调价页把时刻拆开单列
    dateText: dateStr ? (cnDate(dateStr) + ' ' + time) : '',
    dateOnlyText: cnDate(dateStr),
    time: time,
    daysLeft: daysLeft,
    passedDays: Math.abs(daysLeft),
    expired: expired,
    // 推算值本身已经过期（不能拿它当「下一轮」用）
    estimateExpired: estimateExpired,
    // 主日期是不是推算值 —— 界面上要标出来，不能让人当官方值看
    estimated: useEstimate,
    titleText: noSourceStale ? '调价窗口待确认'
      : (useEstimate ? '预计下次调价窗口' : windowTitle(srcDaysLeft)),
    // 日期下面那行小字
    dateNote: noSourceStale ? '暂无可靠的下一轮日期 · 数据来源恢复后自动更新'
      : (useEstimate ? (est.note || '')
        : (expired ? '本轮已过 · 下一轮窗口待公布' : '预计时间 · 以官方公告为准')),
    countdownText: noSourceStale ? '等待数据来源恢复'
      : ((expired && !useEstimate)
        ? ('已过 ' + Math.abs(srcDaysLeft) + ' 天 · 等待下一轮公布')
        : countdown(daysLeft)),
    // 「下次通知」那一行
    noticeText: noticeDate ? ('预计 ' + cnDate(noticeDate) + ' 发布公告') : '',
    noticeNote: (est && est.noticeNote) ? est.noticeNote : '',
    progress: progress,
    cycleStarted: cycleStarted
  };
}

/**
 * 来源 mode 白名单 → 固定文案。
 *
 * 只认 'live'（真实数据）；其余 mode 一律走中性文案「数据来源待确认」。
 *
 * ⚠️ 没有「演示数据」这一档：演示数据已全部删除，
 *    页面上不该再出现这句话 —— 真出现的话说明后端在返回假数据。
 *
 * ⚠️ 不要把 source.name 铺到用户面前：那是内部来源名。
 * 五页都用它当主文案会出现同一句话重复，而且可能互相矛盾
 * （首页说「来自服务端」，调价页说「来自采集器」）。
 */
var SOURCE_MODE_TEXT = {
  live: '真实数据 · 服务端定时采集'
};

/**
 * 来源提示条文案。
 *
 * ⚠️ 统一由 source 驱动，不要在 WXML 里硬写「数据由服务端定时采集」——
 * 后端没给成时，那句话会变成骗人的话。
 *
 * ⚠️ 2026-12-09 起这句话只在**来源异常**时出现（顶条平时显示数据更新时间，
 * 见 updatedLine）；warn 就是「要不要显示、要不要变黄」的开关。
 *
 * @param {object} source 后端给的 source 对象
 * @param {string} extra  页面自己的补充说明（如「目标价以此为基准」）
 * @returns {{text:string, warn:boolean}}
 */
function sourceLine(source, extra) {
  var src = source || {};
  var known = !!SOURCE_MODE_TEXT[src.mode];
  var text = known ? SOURCE_MODE_TEXT[src.mode] : '数据来源待确认';
  if (extra) text = text + ' · ' + extra;
  // ⚠️ 以前这里写死 warn: false，异常态永远不会变黄 —— 那条黄样式是死代码。
  return { text: text, warn: !known };
}

/**
 * 顶条的「数据更新时间」文案。
 *
 * 走势 / 提醒两页的顶条平时显示这个；后端没给时间就返回空串，
 * 页面据此整条不显示 —— 别留一个「数据更新于 」的空壳。
 *
 * @param {string} value 后端给的 updatedAt
 * @returns {string} 空串 = 不显示
 */
function updatedLine(value) {
  return value ? ('数据更新于 ' + dateTime(value)) : '';
}

/**
 * 「当前数据源」那一行用：按 mode 给一句人话，不暴露内部来源名。
 */
function sourceName(source) {
  var src = source || {};
  if (src.mode === 'live') return '服务端采集数据';
  return '待确认';
}


/**
 * 调价方向的中文说法。
 */
function directionText(direction) {
  if (direction === 'up') return '上调';
  if (direction === 'down') return '下调';
  if (direction === 'flat') return '不作调整';
  return '';
}

/**
 * 官方公告给出的信息（方向 + 汽/柴油吨价）。
 *
 * 发改委公告只给吨价、只分汽/柴油两类，不给四油品每升幅度 ——
 * 所以这里只说官方真说过的话，不掺任何测算值。
 *
 * 「官方公告：下调 · 汽油 645 元/吨、柴油 625 元/吨」
 */
function noticeOfficialText(notice) {
  if (!notice) return '';
  var dir = directionText(notice.direction || '');
  if (!dir) return '';
  if (notice.direction === 'flat') return '官方公告：本轮不作调整';
  var ton = notice.tonChanges || {};
  var parts = [];
  if (typeof ton.gasoline === 'number') parts.push('汽油 ' + Math.abs(ton.gasoline) + ' 元/吨');
  if (typeof ton.diesel === 'number') parts.push('柴油 ' + Math.abs(ton.diesel) + ' 元/吨');
  if (!parts.length) return '';
  return '官方公告：' + dir + ' · ' + parts.join('、');
}

/**
 * 测算值的口径说明（每升幅度取各省中位数，全国口径）。
 *
 * 官方给的是「标准品（89 号汽油 / 0 号车用柴油）最高零售价」，单位元/吨；
 * 每升幅度是拿各地挂牌价的前后快照差值算出来的 —— 两者口径不同，
 * 摆在一起必须说清楚，否则用户会以为官方值和测算值对不上。
 */
var MEASURED_NOTE = '官方为标准品最高零售价（元/吨）；每升幅度取各省挂牌价前后快照差值的中位数';

/**
 * 本地区实测幅度的口径说明。
 *
 * 每升幅度取的是**本地区**挂牌价调价前后的差值 —— 比各省中位数更贴近
 * 用户所在的那个价，但同样不是官方公布值。
 */
var LOCAL_AMOUNT_NOTE = '每升幅度取本地区挂牌价调价前后的差值；官方口径为标准品最高零售价（元/吨）';

/**
 * 吨价折算出来的幅度的口径说明。
 *
 * 官方公告只给吨价时，各地挂牌价通常次日才更新，公告当天算不出实测幅度，
 * 这时按历史实测比值折算出每升幅度 —— 不是官方公布值。
 */
var CONVERTED_NOTE = '每升幅度按官方吨价折算（系数取历史实测比值中位数）· 非官方';

/**
 * 通知详情里那张「调价前后价」表的口径说明。
 *
 * ⚠️ 与 MEASURED_NOTE 不是一回事，别混用：
 *   MEASURED_NOTE 说的是**每升幅度**（各省中位数，全国口径）；
 *   这张表里的价与差值是**本地区**口径 —— 调价前最后一次挂牌价、
 *   调价后第一次挂牌价。
 * 两句话混在一处会让人以为表里的差值也是中位数。
 */
var LOCAL_PRICE_NOTE = '该地区挂牌价快照：调价前最后一次与调价后第一次的挂牌价';

/**
 * 调后价里有一部分是折算出来的（本轮调价还没反映到全部油品的挂牌价上）。
 */
var CONVERTED_PRICE_NOTE = '该地区部分油品尚未挂出新挂牌价；折算得出的调后价为非官方数值，源站更新后自动替换为实测值';

/**
 * 调后价是按各省实测中位数推算出来的。
 */
var MEDIAN_PRICE_NOTE = '该地区尚未挂出新挂牌价；调后价按各省实测中位数幅度推算（非官方）';

/**
 * 预测通知的调后价：按当前挂牌价与预测幅度推的，随时可能变。
 */
var FORECAST_NOTE = '市场预测值 · 非官方，随国际行情与计价周期变化';
var FORECAST_PRICE_NOTE = '按当前挂牌价与预测幅度推算的调后价（非官方预测，可能变化）';

/** 四个油品的展示顺序（与 data/fuels.js 一致） */
var FUEL_ORDER = ['92', '95', '98', '0'];

/** 油品显示名（与 data/fuels.js 一致） */
var FUEL_NAMES = { '92': '92# 汽油', '95': '95# 汽油', '98': '98# 汽油', '0': '0# 柴油' };

/**
 * 给一组幅度打上统一的来源标记（兜底路径用）。
 */
function sourcesOf(deltas, source) {
  var out = {};
  Object.keys(deltas || {}).forEach(function (fuelId) { out[fuelId] = source; });
  return out;
}

/**
 * 每升四油品幅度取哪一份。
 *
 * 后端已经按可信度取好了（deltas + deltaSource）：官方公布 → 本地区实测 →
 * 各省中位数 → 官方吨价折算。
 *
 * ⚠️ 小程序版本可能比服务端先发布，所以这里留一条兜底：
 *   老后端没有 deltas/deltaSource 时，按同样的顺序自己取一遍，
 *   界面上照样能显示每升幅度（只是没有精确的来源标记）。
 *
 * @returns {{deltas: object, sources: object}} sources 是每个油品的来源
 */
function noticeDeltas(notice) {
  if (!notice) return { deltas: {}, sources: {} };
  var deltas = notice.deltas || {};
  if (Object.keys(deltas).length) {
    return { deltas: deltas, sources: notice.deltaSource || {} };
  }
  var official = notice.changes || {};
  if (Object.keys(official).length) {
    return { deltas: official, sources: sourcesOf(official, 'official') };
  }
  var measured = notice.measuredChanges || {};
  if (Object.keys(measured).length) {
    return { deltas: measured, sources: sourcesOf(measured, 'median') };
  }
  var converted = notice.convertedChanges || {};
  if (Object.keys(converted).length) {
    return { deltas: converted, sources: sourcesOf(converted, 'ton') };
  }
  return { deltas: {}, sources: {} };
}

/**
 * 每升幅度的来源 → 口径说明文案。
 *
 * @param {string} source 'official' | 'local' | 'median' | 'ton'
 */
function deltaNoteOf(source) {
  if (source === 'local') return LOCAL_AMOUNT_NOTE;
  if (source === 'median') return MEASURED_NOTE;
  if (source === 'ton') return CONVERTED_NOTE;
  if (source === 'forecast') return FORECAST_NOTE;
  return '';
}

/**
 * 每升幅度的来源 → 界面上的小标签。
 *
 * 本地区实测（local）不标 —— 它本来就是最贴近用户的那份；
 * 其余都要标清楚，不能让人把推算值当实测值看。
 */
function basisTagOf(source) {
  if (source === 'ton') return '折算';
  if (source === 'median') return '各省中位数';
  if (source === 'forecast') return '预测';
  return '';
}

/**
 * 通知详情的价格表：调价前 → 调价后 + 每升幅度。
 *
 * ⚠️ 首页与调价页的弹层共用这一份装配 —— 两处各写一遍必然对不上账。
 *
 * @param {object} notice  通知载荷
 * @param {object} sources 每个油品的幅度来源
 * @returns {Array} 四个油品的行
 */
function noticePriceRows(notice, sources) {
  var prices = (notice && notice.prices) || {};
  var src = sources || {};
  var rows = [];
  FUEL_ORDER.forEach(function (fuelId) {
    var row = prices[fuelId];
    if (!row) return;
    var delta = (typeof row.delta === 'number' && isFinite(row.delta)) ? row.delta : null;
    var basis = row.basis || src[fuelId] || '';
    rows.push({
      id: fuelId,
      name: FUEL_NAMES[fuelId] || (fuelId + '#'),
      // 调价前价格：没有就是 '--'，不能拿 0.00 冒充
      beforeText: price(row.before),
      // 调价后价格
      afterText: price(row.after),
      // 每升幅度：算不出来是 '--'，不是 0.00（那是「持平」，不是「不知道」）
      deltaText: delta === null ? '--'
        : ((delta > 0 ? '+' : delta < 0 ? '-' : '') + Math.abs(delta).toFixed(2) + ' 元/升'),
      direction: delta === null ? 'flat' : (delta < 0 ? 'down' : (delta > 0 ? 'up' : 'flat')),
      basis: basis,
      basisTag: basisTagOf(basis)
    });
  });
  return rows;
}

/**
 * 价格表下面那行口径说明。
 *
 * 表里的调后价有两种来路，说的必须是同一件事：
 *   全是本地区挂牌价快照 → 实测；
 *   有折算/中位数推出来的 → 非官方，必须说清楚。
 */
function priceTableNote(rows) {
  var list = rows || [];
  if (!list.length) return '';
  var bases = list.map(function (r) { return r.basis; });
  if (bases.indexOf('ton') >= 0) return CONVERTED_PRICE_NOTE;
  if (bases.indexOf('median') >= 0) return MEDIAN_PRICE_NOTE;
  if (bases.indexOf('forecast') >= 0) return FORECAST_PRICE_NOTE;
  return LOCAL_PRICE_NOTE;
}

module.exports = {
  pad2: pad2,
  price: price,
  priceValue: priceValue,
  isBlank: isBlank,
  signed: signed,
  percent: percent,
  shortDate: shortDate,
  cnDate: cnDate,
  dateOnly: dateOnly,
  dateTime: dateTime,
  fullDate: fullDate,
  countdown: countdown,
  dayDiff: dayDiff,
  windowExpired: windowExpired,
  windowTitle: windowTitle,
  windowMeta: windowMeta,
  syncStatus: syncStatus,
  syncSourceHint: syncSourceHint,
  sourceLine: sourceLine,
  sourceName: sourceName,
  updatedLine: updatedLine,
  directionText: directionText,
  noticeOfficialText: noticeOfficialText,
  noticeDeltas: noticeDeltas,
  deltaNoteOf: deltaNoteOf,
  basisTagOf: basisTagOf,
  noticePriceRows: noticePriceRows,
  priceTableNote: priceTableNote,
  MEASURED_NOTE: MEASURED_NOTE,
  LOCAL_AMOUNT_NOTE: LOCAL_AMOUNT_NOTE,
  CONVERTED_NOTE: CONVERTED_NOTE,
  FORECAST_NOTE: FORECAST_NOTE,
  FORECAST_PRICE_NOTE: FORECAST_PRICE_NOTE,
  LOCAL_PRICE_NOTE: LOCAL_PRICE_NOTE,
  CONVERTED_PRICE_NOTE: CONVERTED_PRICE_NOTE,
  MEDIAN_PRICE_NOTE: MEDIAN_PRICE_NOTE,
  FUEL_ORDER: FUEL_ORDER,
  FUEL_NAMES: FUEL_NAMES,
  SOURCE_MODE_TEXT: SOURCE_MODE_TEXT,
  SYNC_STATUS_META: SYNC_STATUS_META
};
