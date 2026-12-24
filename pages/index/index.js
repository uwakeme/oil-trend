const api = require('../../utils/api');
const store = require('../../utils/store');
const fmt = require('../../utils/format');
const config = require('../../config/index');
const location = require('../../utils/location');
const { indexOfFuel } = require('../../data/fuels');

/**
 * 定位入口的提示文案。
 * key 与 utils/location.js、utils/api.js 返回的 error 码一一对应。
 */
var LOCATE_DESC = {
  idle: '打开定位，识别所在省份并切换',
  locating: '正在获取位置…',
  denied: '未获得位置权限，点此去设置开启',
  privacy: '需要同意隐私协议才能定位',
  unavailable: '定位失败，请检查定位服务后重试',
  'no-match': '没识别出所在省份，请手动选择',
  'no-backend': '服务暂时不可用，请手动选择'
};

/**
 * 下一轮调价窗口的预测文案。
 *
 * 新口径：window.forecast = { direction, literMin, literMax, estimated }，
 * 方向优先取 window.forecastDirection（后端单独存的方向字段）。
 *
 * ⚠️ 幅度没解析出来时只能说「幅度待公布」，
 * 不能把未知写成「与上次持平」—— 那等于替来源猜了一个幅度。
 */
function forecastMeta(windowData) {
  var win = windowData || {};
  var forecast = win.forecast || {};
  var dir = win.forecastDirection || forecast.direction || '';

  // 有区间：方向 + 数字区间
  if (forecast.estimated === true &&
    typeof forecast.literMin === 'number' && typeof forecast.literMax === 'number') {
    var min = forecast.literMin.toFixed(2);
    var max = forecast.literMax.toFixed(2);
    if (dir === 'down') return { text: '预计下调 ' + min + '–' + max, direction: 'down', caption: '元/升 · 非官方估算' };
    if (dir === 'up') return { text: '预计上调 ' + min + '–' + max, direction: 'up', caption: '元/升 · 非官方估算' };
    return { text: '预计搁浅', direction: 'flat', caption: '非官方' };
  }

  // 只有方向，没有幅度
  if (dir === 'up') return { text: '预计上调', direction: 'up', caption: '幅度待公布 · 非官方' };
  if (dir === 'down') return { text: '预计下调', direction: 'down', caption: '幅度待公布 · 非官方' };
  return { text: '待公布', direction: 'flat', caption: '方向未定 · 非官方' };
}

/**
 * 把调价幅度转成展示文案。
 *
 * hasBaseline 表示有可比基线 —— 后端给了 changeAt，也就是知道上次调价日。
 * 没有基线时涨跌额是 0，那是「还不知道」不是「持平」：
 * 首次真实采集就是这样，写成「与上次持平」等于替来源猜了一个结论。
 */
function changeMeta(amount, hasBaseline) {
  var value = Number(amount) || 0;
  if (!hasBaseline) {
    return { text: '暂无调价对比', direction: 'flat', verb: '待公布', value: '--' };
  }
  if (!value) {
    return { text: '与上次持平', direction: 'flat', verb: '持平', value: '0.00' };
  }
  var down = value < 0;
  return {
    text: (down ? '↓ ' : '↑ ') + Math.abs(value).toFixed(2) + ' 较上次调价',
    direction: down ? 'down' : 'up',
    verb: down ? '下调' : '上调',
    value: Math.abs(value).toFixed(2)
  };
}

Page({
  data: {
    loading: true,
    loadError: '',
    // 刷新中（已经有内容时）：整页内容留着，只在来源条上标一句「更新中」
    refreshing: false,
    // 已经渲染过内容：用来区分首屏（整页 loading）与刷新（保留旧数据）
    hasContent: false,
    region: { code: '', fullName: '' },
    regions: [],
    allRegions: [],
    regionKeyword: '',
    prices: [],
    fuelId: '92',
    // —— 切换油品的动效 ——
    // 当前层与退场层都按代数（gen）做 wx:key：代数变了节点才重建，动画才会重播
    heroList: [],
    heroOutList: [],
    // 'fwd' = 往后切（新内容从右进），'back' = 往前切
    swapDir: '',
    // 后端明确标记「合法为空」（还没采到价格）时显示空态
    dataEmpty: false,
    hero: {},
    window: {},
    forecast: {},
    trend: { points: [], labels: [], direction: 'flat' },
    notice: {},
    updatedLabel: '',
    sourceName: '',
    sourceNote: '',
    cloudStatus: '',
    aboutNote: '',
    filingNumber: config.filingNumber || '',
    filingQueryUrl: config.filingQueryUrl || '',
    sheetType: '',
    // 弹层是否可见：与 sheetType 分开，是为了退场动画期间还能知道该保留哪张图
    sheetVisible: false,
    locateHint: '',
    locateAction: '',
    locateCode: '',
    locating: false,
    locateCurrentDesc: LOCATE_DESC.idle,
    locateCurrentAction: ''
  },

  onLoad() {
    var prefs = store.getPrefs();
    // 快照在 onLoad 就记下：首屏 onShow 比对相同，不会重复发一轮请求
    this._prefsKey = store.prefsKey(prefs);
    this.setData({ fuelId: prefs.fuelId || '92' });
    this.load(prefs.regionCode);
    this.detectLocation();
  },

  onShow() {
    // 地区或油品可能在别的页面改过，对比快照决定要不要重取
    var prefs = store.getPrefs();
    var key = store.prefsKey(prefs);
    if (this._prefsKey && key !== this._prefsKey) {
      this._prefsKey = key;
      this.setData({ fuelId: prefs.fuelId || '92' });
      this.load(prefs.regionCode);
    } else if (!this._loadedAt || Date.now() - this._loadedAt > 60000) {
      this.load(prefs.regionCode);
    }
  },

  /**
   * 切走时把弹层收掉。
   *
   * 不复位的话，从别的 tab 切回来会看到上次没关掉的浮层盖在首页上。
   * 只复位弹层状态 —— _reqSeq、已选地区和油品都留着，
   * 否则切回来会重复取数、丢掉用户的选择。
   */
  onHide() {
    // 页面已经不可见：不用播退场动画，直接摘掉
    if (this._sheetTimer) {
      clearTimeout(this._sheetTimer);
      this._sheetTimer = null;
    }
    if (this.data.sheetType || this.data.sheetVisible) {
      this.setData({ sheetType: '', sheetVisible: false });
    }
    // 切换动效的退场层：切走时直接摘掉，别让定时器在后台改状态
    if (this._heroOutTimer) {
      clearTimeout(this._heroOutTimer);
      this._heroOutTimer = null;
    }
    if (this.data.heroOutList.length) this.setData({ heroOutList: [] });
  },

  onPullDownRefresh() {
    var prefs = store.getPrefs();
    // 成功失败都要停掉下拉菊花，否则会一直转
    var stop = function () { wx.stopPullDownRefresh(); };
    this.load(prefs.regionCode).then(stop, stop);
  },

  load(regionCode) {
    var self = this;
    // 请求序号：定位切换地区会连发两轮请求，
    // 先发的那轮可能后到，不能让它把新地区的结果盖回去。
    this._reqSeq = (this._reqSeq || 0) + 1;
    var seq = this._reqSeq;
    // 发请求前记时间：首屏 onShow 不会重复取数，停留超过 60 秒再刷新。
    this._loadedAt = Date.now();
    // 首屏才整页 loading；已经有内容时旧数据留在屏幕上，只标「更新中」。
    // ⚠️ 以前无条件 loading:true —— 下拉刷新、切回 tab、切油品/周期都会把整页
    //    换成「正在获取…」，内容先消失再回来；刷新失败还会把正确的旧数据换成错误态。
    var first = !this.data.hasContent;
    this.setData(first ? { loading: true, loadError: '' } : { refreshing: true });
    return api.getHome(regionCode, this.data.fuelId).then(function (payload) {
      if (seq !== self._reqSeq) return;
      self._raw = payload;
      self.applyHome(payload);
    }).catch(function () {
      if (seq !== self._reqSeq) return;
      if (!first) {
        // 刷新失败：屏幕上的旧数据还在，只提示一句，别整页换成错误态
        self.setData({ refreshing: false });
        wx.showToast({ title: '刷新失败，显示的是上次的数据', icon: 'none' });
        return;
      }
      // 后端读不到数据 —— 如实报失败
      // （没有本地兜底，不拿假数据顶上）
      self.setData({ loading: false, loadError: '油价数据读取失败，请稍后重试' });
    });
  },

  /**
   * 自动定位所在省份。
   *
   * 规则：
   *   - 用户没手动选过地区 → 直接切到定位到的省并重新取数
   *   - 用户手动选过       → 不动用户的选择，只提示「检测到你在 XX，点此切换」
   *   - 定位失败或被拒绝   → 保持原地区，给一个「开启定位」的入口
   *
   * 定位是锦上添花，任何一步失败都不该影响首页取数。
   */
  detectLocation() {
    var self = this;
    return location.detectRegion().then(function (hit) {
      if (!hit) return;
      if (hit.error) {
        // 只有「用户拒绝过权限」才值得给入口，其余情况静默降级
        if (hit.error === 'denied') {
          self.setData({
            locateHint: '开启定位，自动识别所在省份',
            locateAction: 'openSetting'
          });
        }
        return;
      }
      var prefs = store.getPrefs();
      if (prefs.regionCode === hit.regionCode) {
        self.setData({ locateHint: '', locateAction: '' });
        return;
      }
      if (store.getRegionSource() === 'manual') {
        self.setData({
          locateHint: '检测到你现在在' + hit.regionName + '，点此切换',
          locateAction: 'switch',
          locateCode: hit.regionCode
        });
        return;
      }
      store.setRegion(hit.regionCode, 'auto');
      self._prefsKey = store.prefsKey(store.getPrefs());
      self.setData({ locateHint: '', locateAction: '' });
      self.load(hit.regionCode);
    }).catch(function () {
      // 定位失败就算了，不打扰用户
    });
  },

  /**
   * 定位并切到当前所在省。
   *
   * 不管用户之前手动选过什么 —— 他明确点了「当前位置」，就该以位置为准。
   *
   * 返回 { switched, same, regionName } 或 { error }
   */
  locateAndSwitch() {
    var self = this;
    return location.detectRegion().then(function (hit) {
      if (!hit) return { error: 'unavailable' };
      if (hit.error) return hit;
      if (store.getPrefs().regionCode === hit.regionCode) {
        return { same: true, regionName: hit.regionName };
      }
      store.setRegion(hit.regionCode, 'auto');
      self._prefsKey = store.prefsKey(store.getPrefs());
      self.setData({ locateHint: '', locateAction: '', locateCode: '' });
      self.closeSheet();
      self.load(hit.regionCode);
      return { switched: true, regionName: hit.regionName };
    });
  },

  /**
   * 地区弹层里的「当前位置」：手动再定位一次。
   *
   * 失败时把原因直接写在条目上，别只弹个 toast 让人一头雾水；
   * 用户拒绝过权限的话，下一次点击直接拉起系统设置页。
   */
  onLocateCurrent() {
    var self = this;
    if (this.data.locating) return;

    // 上次点开过「去设置开启」，这次直接去设置
    if (this.data.locateCurrentAction === 'openSetting') {
      this.setData({ locating: true, locateCurrentDesc: '正在打开设置…' });
      return location.openSetting().then(function (granted) {
        self.setData({ locating: false });
        if (!granted) {
          self.setData({ locateCurrentDesc: LOCATE_DESC.denied });
          return;
        }
        self.setData({ locateCurrentDesc: LOCATE_DESC.idle, locateCurrentAction: '' });
        self.onLocateCurrent();
      });
    }

    this.setData({ locating: true, locateCurrentDesc: LOCATE_DESC.locating });
    return this.locateAndSwitch().then(function (result) {
      self.setData({ locating: false });
      if (result.error) {
        self.setData({
          locateCurrentDesc: LOCATE_DESC[result.error] || LOCATE_DESC.unavailable,
          locateCurrentAction: result.error === 'denied' ? 'openSetting' : ''
        });
        return;
      }
      if (result.same) {
        self.setData({ locateCurrentDesc: '你当前就在' + result.regionName });
        wx.showToast({ title: '当前已在' + result.regionName, icon: 'none' });
        return;
      }
      self.setData({ locateCurrentDesc: LOCATE_DESC.idle });
      wx.showToast({ title: '已切换到' + result.regionName, icon: 'none' });
    });
  },

  onLocateHintTap() {
    var self = this;
    var action = this.data.locateAction;
    if (action === 'switch') {
      var code = this.data.locateCode;
      if (!code) return;
      store.setRegion(code, 'auto');
      this._prefsKey = store.prefsKey(store.getPrefs());
      this.setData({ locateHint: '', locateAction: '', locateCode: '' });
      this.load(code);
      return;
    }
    if (action === 'openSetting') {
      location.openSetting().then(function (granted) {
        if (!granted) return;
        self.setData({ locateHint: '', locateAction: '' });
        self.detectLocation();
      });
    }
  },

  applyHome(payload) {
    if (!payload) {
      this.setData({ loading: false, refreshing: false, loadError: '没有拿到油价数据' });
      return;
    }
    // 后端可能明确标记「合法为空」（还没采到该地区的挂牌价）：
    // 这是真的没数据，显示空态 —— 不能当加载失败，也不能拿别的东西顶上。
    // 顺带把「一个价格都没有」也当空态：那样首页只剩一张空白大卡。
    var dataEmpty = payload.empty === true;
    var prices = (dataEmpty ? [] : (payload.prices || [])).map(function (p) {
      // changeAt 为空 = 没有基线可比（首次采集），0 是未知不是持平
      var meta = changeMeta(p.changeAmount, !!p.changeAt);
      return Object.assign({}, p, {
        priceText: fmt.price(p.price),
        changeText: meta.text,
        direction: meta.direction
      });
    });

    if (!prices.length) dataEmpty = true;

    var fuelId = this.data.fuelId;
    var hero = null;
    for (var i = 0; i < prices.length; i++) {
      if (prices[i].id === fuelId) { hero = prices[i]; break; }
    }
    if (!hero) hero = prices[0];
    if (hero) fuelId = hero.id;

    // 小卡的 key 带代数：只有切油品那一帧代数才变（节点重建、补位的小卡滑入）；
    // 普通的刷新代数不变，节点原地更新，不会莫名其妙再动一次
    var rowGen = this._rowGen || 0;
    var rowEnter = this._rowEnter || '';
    this._rowEnter = '';
    var heroIndex = prices.indexOf(hero);
    var slot = 0;
    prices = prices.map(function (p, i) {
      var item = Object.assign({}, p, { key: p.id + '-' + rowGen });
      if (i === heroIndex) {
        item.enter = '';
        item.delay = 0;
      } else {
        item.enter = rowEnter;
        item.delay = slot * 45;
        slot += 1;
      }
      return item;
    });
    // 大卡当前层也带代数：同方向连切两次时节点照样重建，滑入动画才会重播
    var heroView = hero ? Object.assign({}, hero, { gen: this._heroGen || 0 }) : null;

    // 调价窗口与价格无关：即使这个地区还没采到价，窗口也照常显示
    var windowData = payload.window || {};
    // 预测统一走 forecastMeta：区间对象 + 方向字段，幅度缺失时只说「待公布」
    var fc = forecastMeta(windowData);

    // 窗口可能已经过去 —— 来源还没公布下一轮时，库里留着的就是上一轮。
    // 这时不能还写「下一次调价窗口 · 距窗口 -1 天」，
    // 也不能把已经失效的预测挂在「下一次」下面。
    //
    // 展示规则与调价页共用一套（utils/format.windowMeta）：
    // 来源过期时主日期改用**推算值**并标「推算 · 非官方」，
    // 顺带给出「下次通知」= 下一轮调价公告的发布日。
    var win = fmt.windowMeta(windowData);
    var daysLeft = win.daysLeft;
    var windowExpired = win.expired;

    var trendRaw = dataEmpty ? { points: [], labels: [] } : ((payload.trend30 || {})[fuelId] || { points: [], labels: [] });
    var points = trendRaw.points || [];
    var trendDirection = 'flat';
    if (points.length >= 2) {
      var diff = points[points.length - 1].value - points[0].value;
      trendDirection = diff > 0 ? 'up' : (diff < 0 ? 'down' : 'flat');
    }

    // 后端同时给 notice 与 latestNotice —— 两个字段名都认
    var latest = payload.latestNotice || payload.notice || {};
    // 没有 id 也没有标题 = 压根没有正式通知（不是「有通知但内容缺了」）。
    // 这种时候不能再拼「--」日期和「调价幅度待公布」那种半吊子文案。
    var noticeEmpty = !latest.id && !latest.title;
    // 每升四油品幅度取哪一份：后端已按「官方公布 → 本地区实测 → 各省中位数 →
    // 官方吨价折算」的顺序取好，这里只管用，并把来源标出来。
    var noticeDeltaSource = fmt.noticeDeltas(latest);
    var noticeChanges = noticeDeltaSource.deltas;
    var noticeSources = noticeDeltaSource.sources;
    // 官方公告给的吨价与方向（发改委公告只给这个，不给每升幅度）
    var noticeOfficial = noticeEmpty ? '' : fmt.noticeOfficialText(latest);
    // 幅度缺失时不能拿 0 顶上：那是替来源猜了一个幅度
    var noticeDelta = noticeChanges[fuelId];
    var noticeKnown = typeof noticeDelta === 'number' && isFinite(noticeDelta);
    // 搁浅轮次是「本轮不作调整」，不是「幅度待公布」
    var noticeFlat = latest.direction === 'flat';
    // 通知自己的幅度是公告里写明的，基线一定存在
    var noticeMeta = noticeKnown
      ? changeMeta(noticeDelta, true)
      : (noticeFlat
        ? { text: '本轮不作调整', direction: 'flat', verb: '不作调整', value: '--' }
        : { text: '幅度待公布', direction: 'flat', verb: '待公布', value: '--' });
    // 当前油品的幅度是哪一份 —— 界面上要标出来，不能让人当官方值看
    var noticeBasis = noticeSources[fuelId] || '';
    // 调价前后价：首页与调价页共用同一份装配（utils/format.noticePriceRows）
    var noticeRows = fmt.noticePriceRows(latest, noticeSources);
    // 卡片上那行文案：每升降多少 / 不作调整 / 待公布
    var noticeAmountText = noticeKnown
      ? ((hero ? hero.name + '每升' : '每升') + noticeMeta.verb + ' ' + noticeMeta.value + ' 元')
      : (noticeFlat ? '本轮不作调整' : ((hero ? hero.name + ' ' : '') + '调价幅度待公布'));

    var executeDate = String(latest.executeAt || '');
    var dayParts = executeDate.slice(0, 10).split('-');
    // 执行时刻：公告只给日期时按「24 时起执行」写，
    // 别留一个空的时刻（那会显示成「2026 年 11 月 26 日  时执行」）
    var executeTime = executeDate.slice(11, 16) || '24:00';

    var source = payload.source || {};
    // 通知的来源名用通知自己的：整体来源和通知来源不是一回事
    // 通知的来源名用通知自己的：整体来源和通知来源不是一回事。
    // 通知没带来源名时退回整体来源的公开说法，不暴露内部来源名。
    var noticeSourceName = (latest.source && latest.source.name) || fmt.sourceName(source);

    // 公告发布日用 announcedAt（真实的公告发布日）——
    // publishedAt 是**采集入库时刻**，写成「发布于 2026-11-16 20:03」是误导：
    // 公告其实是 11-12 上午发的。
    var announceDate = latest.announcedAt ? fmt.dateOnly(latest.announcedAt) : '';

    this.setData({
      loading: false,
      loadError: '',
      refreshing: false,
      hasContent: true,
      dataEmpty: dataEmpty,
      region: payload.region || {},
      prices: prices,
      fuelId: fuelId,
      hero: heroView,
      heroList: heroView ? [heroView] : [],
      window: {
        // 有没有真实的窗口日期：没有就别渲染窗口卡（否则倒计时会写成「就是今天」）
        hasWindow: win.hasDate,
        dateText: win.dateText,
        // 日期下面那行小字：用推算值时写「推算 · 非官方」
        dateNote: win.dateNote,
        daysLeft: daysLeft,
        passedDays: win.passedDays,
        expired: windowExpired,
        // 主日期是不是推算值
        estimated: win.estimated,
        // 标题规则与调价页共用一套（utils/format.windowMeta）
        titleText: win.titleText,
        countdownText: win.countdownText,
        // 下次通知时间：下一轮调价公告的发布日
        noticeText: win.noticeText,
        noticeNote: win.noticeNote
      },
      forecast: windowExpired
        // 窗口已经过去，挂在下面的预测早就失效了，不展示
        ? { text: '本轮窗口已过', direction: 'flat', caption: '新一轮窗口公布后显示预测' }
        : {
          text: fc.text,
          direction: fc.direction,
          // 幅度未知时单位不该写「元/升」，改成说明文案
          caption: fc.caption
        },
      trend: {
        points: points,
        labels: trendRaw.labels || [],
        direction: trendDirection,
        // 点少于 2 个画不出曲线：这时不渲染图表组件，改显示空态文案
        hasChart: points.length >= 2
      },
      notice: {
        // 空态标记：WXML 据此换成「暂无正式调价通知」，
        // 不再渲染日期块，也不再给出可点的详情入口
        empty: noticeEmpty,
        id: latest.id || '',
        title: latest.title || '',
        day: (noticeEmpty || dayParts.length !== 3) ? '' : dayParts[2],
        month: (noticeEmpty || dayParts.length !== 3) ? '' : Number(dayParts[1]) + '月',
        fuelName: hero ? hero.name : '',
        verb: noticeEmpty ? '' : noticeMeta.verb,
        value: noticeEmpty ? '' : noticeMeta.value,
        changeDirection: noticeEmpty ? 'flat' : noticeMeta.direction,
        // 卡片上那行：每升降多少 / 不作调整 / 待公布
        amountText: noticeEmpty ? '' : noticeAmountText,
        executeText: noticeEmpty ? '' : (executeDate
          ? (fmt.fullDate(executeDate.slice(0, 10)) + ' ' + executeTime + ' 起执行')
          : '执行日期待公布'),
        // 官方口径（方向 + 汽/柴油吨价）优先，没有才退回后端给的摘要
        summaryText: noticeEmpty ? '' : (noticeOfficial || latest.summary || '以下为本地各油品调整后的零售价格。'),
        // 卡片上单独一行说官方给了什么
        officialText: noticeOfficial,
        // 每升幅度的来源标签（非官方才标）与口径说明
        deltaTag: noticeEmpty ? '' : fmt.basisTagOf(noticeBasis),
        deltaNote: noticeEmpty ? '' : fmt.deltaNoteOf(noticeBasis),
        // 调价前后价表：调价前 → 调价后 + 每升幅度
        priceRows: noticeEmpty ? [] : noticeRows,
        // 价格表的口径说明（实测还是折算推的，得说清楚）
        priceNote: noticeEmpty ? '' : fmt.priceTableNote(noticeRows),
        sourceName: noticeEmpty ? '' : noticeSourceName,
        // 公告可能没有发布日（后端没给），缺了就不写，别留个空壳
        publishedText: noticeEmpty ? '' : announceDate,
        sourceLine: noticeEmpty ? '' : (noticeSourceName +
          (announceDate ? (' · 公告发布于 ' + announceDate) : ''))
      },
      // 后端没给更新时间就不写，别显示成「 更新」
      updatedLabel: payload.updatedAt ? (fmt.dateTime(payload.updatedAt) + ' 更新') : '',
      // 数据源那几行也走 mode 白名单，不把内部来源名铺给用户
      sourceName: fmt.sourceName(source),
      sourceNote: source.note || '',
      cloudStatus: source.mode === 'live'
        ? '本次数据来自服务端采集'
        : '数据来源待确认',
      aboutNote: '国内成品油价格按调价节点展示，不代表实时成交价。国际原油仅作市场参考，与国内零售价之间存在税费与定价周期差异。'
    });
  },

  onRetry() {
    var prefs = store.getPrefs();
    this.load(prefs.regionCode);
  },

  /* ---------- 交互 ---------- */

  /**
   * 切换油品：大卡内容按油品顺序的方向推入 —— 往后切（92→95→98→0）
   * 新内容从右进、旧的往左出；往前切反过来。
   *
   * 动画靠两层同位叠加：退场层（heroOutList）是上一油品的内容，
   * 留 340ms 播完滑出再摘掉；当前层（heroList）由 applyHome 按新油品重算。
   * 不再弹「已切换到 X#」的 toast：动效本身就是反馈，toast 只会盖住它。
   */
  onSelectFuel(e) {
    var fuelId = e.currentTarget.dataset.fuel;
    if (!fuelId || fuelId === this.data.fuelId) return;
    var prev = this.data.hero || {};
    var dir = indexOfFuel(fuelId) >= indexOfFuel(prev.id) ? 'fwd' : 'back';
    store.setPrefs({ fuelId: fuelId });
    // 快照要跟着更新：否则 onShow 会以为「偏好变了」，重新取一遍数（数据其实就在 _raw 里）
    this._prefsKey = store.prefsKey(store.getPrefs());
    // 代数 +1：两层与小卡的 wx:key 都跟着变，动画才会重播（原地改文字不会重播）
    this._heroGen = (this._heroGen || 0) + 1;
    this._rowGen = (this._rowGen || 0) + 1;
    this._rowEnter = dir === 'fwd' ? 'in-right' : 'in-left';
    var out = Object.assign({}, prev, { gen: this._heroGen });
    // ⚠️ fuelId 必须先写进去：applyHome 是按 this.data.fuelId 挑大卡内容的
    this.setData({ fuelId: fuelId, heroOutList: [out], swapDir: dir });
    this.applyHome(this._raw);
    if (this._heroOutTimer) clearTimeout(this._heroOutTimer);
    var self = this;
    this._heroOutTimer = setTimeout(function () {
      self._heroOutTimer = null;
      self.setData({ heroOutList: [] });
    }, 340);
  },

  /* ---------- 地区搜索 ---------- */

  /**
   * 地区列表有 31 个省，滚动翻找太慢 —— 加个搜索框。
   * 省份名、城市名、拼音首字母都能匹配。
   */
  onRegionSearch(e) {
    var keyword = String((e && e.detail && e.detail.value) || '').trim();
    var all = this.data.allRegions || [];
    var filtered = all;
    if (keyword) {
      var kw = keyword.toLowerCase();
      filtered = all.filter(function (r) {
        return r.name.indexOf(keyword) >= 0 ||
          r.city.indexOf(keyword) >= 0 ||
          (r.pinyin && r.pinyin.indexOf(kw) >= 0);
      });
    }
    this.setData({ regionKeyword: keyword, regions: filtered });
  },

  onClearRegionSearch() {
    var all = this.data.allRegions || [];
    this.setData({ regionKeyword: '', regions: all });
  },

  onPickRegion() {
    var self = this;
    // 弹层里的「当前位置」入口要按当前授权状态给提示
    location.currentAuthState().then(function (state) {
      if (state === 'denied') {
        self.setData({ locateCurrentDesc: LOCATE_DESC.denied, locateCurrentAction: 'openSetting' });
      } else {
        self.setData({ locateCurrentDesc: LOCATE_DESC.idle, locateCurrentAction: '' });
      }
    });
    api.getRegions().then(function (regions) {
      var list = (regions || []).map(function (r) {
        return Object.assign({}, r, { priceText: fmt.price(r.price92) });
      });
      self.setData({
        allRegions: list,
        regions: list,
        regionKeyword: ''
      });
      self.openSheet('city');
    }).catch(function () {
      wx.showToast({ title: '地区列表获取失败', icon: 'none' });
    });
  },

  onSelectRegion(e) {
    var code = e.currentTarget.dataset.code;
    if (!code) return;
    // 手动选的地区要记成 'manual'：之后自动定位只提示，不再覆盖用户的选择
    store.setRegion(code, 'manual');
    this.setData({ locateHint: '', locateAction: '', locateCode: '' });
    this.closeSheet();
    this._prefsKey = store.prefsKey(store.getPrefs());
    this.load(code);
  },

  onOpenNotice() {
    // 没有正式通知时没有详情可看，别打开一个空白弹层
    if (this.data.notice && this.data.notice.empty) return;
    this.openSheet('notice');
  },

  onOpenAbout() {
    this.openSheet('about');
  },

  /** 开弹层：先作废上一个「延迟清 sheetType」的定时器 */
  openSheet(type) {
    if (this._sheetTimer) {
      clearTimeout(this._sheetTimer);
      this._sheetTimer = null;
    }
    this.setData({ sheetType: type, sheetVisible: true });
  },

  /**
   * 关弹层：先让面板播退场动画，sheetType 稍后再清。
   *
   * ⚠️ sheetType 不能立刻清：迷你走势图的 canvas 是独立原生层，
   * 它靠 visible="{{!sheetVisible && !sheetType}}" 从 DOM 里摘掉才盖不住弹层；
   * 退场动画那 200ms 里画布要是先回来，就会浮在正在下落的弹层上面。
   */
  closeSheet() {
    if (!this.data.sheetVisible) return;
    this.setData({ sheetVisible: false });
    if (this._sheetTimer) clearTimeout(this._sheetTimer);
    var self = this;
    this._sheetTimer = setTimeout(function () {
      self._sheetTimer = null;
      // 期间又开了别的弹层：sheetType 已经是新的，别把它清掉
      if (self.data.sheetVisible) return;
      self.setData({ sheetType: '' });
    }, 220);
  },

  /**
   * 复制备案号 / 备案查询链接。
   *
   * 小程序的 navigator 只能跳站内页，打不开外部网页，
   * 所以把内容复制到剪贴板，用户自己去浏览器打开（与通知页「复制原文链接」同一套路）。
   */
  onCopyFiling(e) {
    var dataset = (e && e.currentTarget && e.currentTarget.dataset) || {};
    var text = dataset.text || this.data.filingNumber;
    if (!text) return;
    wx.setClipboardData({
      data: text,
      success: function () {
        wx.showToast({ title: '已复制，去浏览器查看', icon: 'none' });
      },
      fail: function () {
        wx.showToast({ title: '复制失败，请重试', icon: 'none' });
      }
    });
  },

  /**
   * 打开微信官方的隐私保护指引。
   *
   * 审核要求小程序内提供查看隐私指引的入口。直接调平台接口打开后台配置的那一份，
   * 不用自己再维护一份文本 —— 两份各写各的迟早对不上。
   * ⚠️ 基础库 2.32.3 以下没有这个接口，会直接 fail，要给个兜底提示。
   */
  onOpenPrivacy() {
    if (typeof wx.openPrivacyContract !== 'function') {
      wx.showToast({ title: '当前微信版本暂不支持，请升级后再试', icon: 'none' });
      return;
    }
    wx.openPrivacyContract({
      fail: function () {
        wx.showToast({ title: '打开失败，请稍后重试', icon: 'none' });
      }
    });
  },

  onSheetClose() {
    this.closeSheet();
  },

  goTrend() {
    wx.switchTab({ url: '/pages/trend/trend' });
  },

  goNotice() {
    wx.switchTab({ url: '/pages/notice/notice' });
  }
});
