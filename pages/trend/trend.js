const api = require('../../utils/api');
const store = require('../../utils/store');
const fmt = require('../../utils/format');
const { FUELS, indexOfFuel } = require('../../data/fuels');

/** 油品在分段控件里的序号（滑块按它平移）；不认识的油品按第一格算 */
function fuelIndexOf(id) {
  var i = indexOfFuel(id);
  return i < 0 ? 0 : i;
}

Page({
  data: {
    loading: true,
    loadError: '',
    // 刷新中（已经有内容时）：整页内容留着，只在来源条上标一句「更新中」
    refreshing: false,
    // 已经渲染过内容：用来区分首屏（整页 loading）与刷新（保留旧数据）
    hasContent: false,
    fuels: FUELS,
    fuelId: '92',
    fuelIndex: 0,
    fuelName: '92# 汽油',
    // 切油品 / 切周期后，内容块的入场动画类名（两个名字轮流用，连切也会重播）
    contentAnim: '',
    region: {},
    period: '3m',
    periods: [
      { key: '3m', label: '近 3 月' },
      { key: '6m', label: '近 6 月' },
      { key: '1y', label: '近 1 年' }
    ],
    points: [],
    axis: [],
    // 点少于 2 个画不出曲线：不渲染图表组件，改显示空态文案
    hasChart: false,
    // 后端明确标记「合法为空」时的空态文案
    dataEmpty: false,
    chartEmptyText: '',
    chartEmptyHint: '',
    events: [],
    priceText: '--',
    deltaText: '--',
    direction: 'flat',
    rangeLabel: '',
    lowText: '--',
    highText: '--',
    countText: '--',
    sourceNote: '',
    updatedLabel: '',
    sourceText: '',
    sourceWarn: false
  },

  onLoad() {
    var prefs = store.getPrefs();
    this._prefsKey = store.prefsKey(prefs);
    this.setData({ fuelId: prefs.fuelId || '92', fuelIndex: fuelIndexOf(prefs.fuelId || '92') });
    this.load();
  },

  onShow() {
    // 换地区也会影响走势，之前只比油品，地区变了不刷新
    var prefs = store.getPrefs();
    var key = store.prefsKey(prefs);
    if (this._prefsKey && key !== this._prefsKey) {
      this._prefsKey = key;
      this.setData({ fuelId: prefs.fuelId || '92', fuelIndex: fuelIndexOf(prefs.fuelId || '92') });
      this.load();
    } else if (!this._loadedAt || Date.now() - this._loadedAt > 60000) {
      this.load();
    }
  },

  onPullDownRefresh() {
    // 无论成功失败都要停掉下拉刷新动画：
    // 只在 then 里停的话，请求被后来的请求顶掉时会一直转圈。
    var stop = function () { wx.stopPullDownRefresh(); };
    this.load().then(stop, stop);
  },

  load() {
    var self = this;
    var prefs = store.getPrefs();
    // 请求序号：切油品 / 切周期会连发请求，先发的那轮可能后到，
    // 不能让它把新条件的结果盖回去。
    this._reqSeq = (this._reqSeq || 0) + 1;
    var seq = this._reqSeq;
    // 发请求前记时间：首屏 onShow 不会重复取数，停留超过 60 秒再刷新。
    this._loadedAt = Date.now();
    // 首屏才整页 loading；已经有内容时旧数据留在屏幕上，只标「更新中」。
    // ⚠️ 以前无条件 loading:true —— 下拉刷新、切回 tab、切油品/周期都会把整页
    //    换成「正在获取…」，内容先消失再回来；刷新失败还会把正确的旧数据换成错误态。
    var first = !this.data.hasContent;
    this.setData(first ? { loading: true, loadError: '' } : { refreshing: true });
    return api.getTrend(prefs.regionCode, this.data.fuelId, this.data.period)
      .then(function (payload) {
        if (seq !== self._reqSeq) return;
        self.applyTrend(payload);
      })
      .catch(function () {
        if (seq !== self._reqSeq) return;
      if (!first) {
        // 刷新失败：屏幕上的旧数据还在，只提示一句，别整页换成错误态
        self._swapPending = false;
        self.setData({ refreshing: false });
        wx.showToast({ title: '刷新失败，显示的是上次的数据', icon: 'none' });
        return;
      }
        // 后端读不到数据 —— 如实报失败（没有本地兜底，不拿假数据顶上）
        self._swapPending = false;
        self.setData({ loading: false, loadError: '走势数据读取失败，请稍后重试' });
      });
  },

  applyTrend(payload) {
    if (!payload) {
      this._swapPending = false;
      this.setData({ loading: false, refreshing: false, loadError: '没有拿到走势数据' });
      return;
    }
    // 切出来的这一轮：内容块淡入；普通刷新不播
    var contentAnim = this._swapPending ? (this._swapTick ? 'swap-in-a' : 'swap-in-b') : '';
    this._swapPending = false;
    var fuelName = (payload.fuel && payload.fuel.name) || '92# 汽油';
    var srcLine = fmt.sourceLine(payload.source);
    // 后端明确说「合法为空」（该地区还没有历史价）：显示空态，不当加载失败
    var dataEmpty = payload.empty === true;
    var points = dataEmpty ? [] : (payload.points || []);
    // 只有一个点画不出曲线（canvas 只会画出一个孤点）
    var hasChart = points.length >= 2;
    var chartEmptyText = dataEmpty ? '该地区暂无历史价格数据' : '暂无走势数据';
    var chartEmptyHint = dataEmpty
      ? '采集到该地区历史挂牌价后会自动显示'
      : '历史价格正在积累中';
    this.setData({
      loading: false,
      loadError: '',
      refreshing: false,
      hasContent: true,
      contentAnim: contentAnim,
      updatedLabel: fmt.updatedLine(payload.updatedAt),
      sourceText: srcLine.text,
      sourceWarn: srcLine.warn,
      region: payload.region || {},
      fuelName: fuelName,
      points: points,
      axis: dataEmpty ? [] : (payload.axis || []),
      hasChart: hasChart,
      dataEmpty: dataEmpty,
      chartEmptyText: chartEmptyText,
      chartEmptyHint: chartEmptyHint,
      priceText: fmt.price(payload.price),
      deltaText: fmt.percent(payload.deltaPercent),
      direction: payload.direction || 'flat',
      rangeLabel: payload.rangeLabel || '',
      lowText: fmt.price(payload.low),
      highText: fmt.price(payload.high),
      countText: (payload.count || 0) + ' 次',
      sourceNote: (payload.source && payload.source.note) || '',
      // 调价节点列表最新在上：后端按日期升序给（走势曲线要左旧右新，不能动），
      // 但列表第一行必须是最近一次调价 —— 用户习惯把第一行当最新。
      // 显式按日期降序排，不靠 .reverse() 赌后端顺序：后端顺序变了也不会悄悄倒回去。
      events: (payload.events || []).slice().sort(function (a, b) {
        var da = String(a.date || '');
        var db = String(b.date || '');
        return da < db ? 1 : (da > db ? -1 : 0);
      }).map(function (e) {
        return {
          // WXML 的 wx:key 指向 date，字段不能少
          date: e.date,
          dateText: fmt.shortDate(e.date),
          title: e.title,
          // 推导节点的幅度来自挂牌价前后差，不能与官方公布值混为一谈。
          measured: e.measured === true,
          priceText: fmt.price(e.priceAfter),
          // 幅度未知就写 '--'：Number(null) 是 0，
          // 直接 toFixed 会显示成「0.00」—— 那是「持平」，不是「不知道」。
          deltaText: (e.amountKnown === false ||
            typeof e.amount !== 'number' || !isFinite(e.amount))
            ? '--'
            : ((e.amount > 0 ? '+' : '') + e.amount.toFixed(2)),
          direction: e.direction
        };
      })
    });
  },

  onRetry() {
    this.load();
  },

  onSelectFuel(e) {
    var fuelId = e.currentTarget.dataset.fuel;
    if (!fuelId || fuelId === this.data.fuelId) return;
    store.setPrefs({ fuelId: fuelId });
    // 快照跟着更新：不然切走再回来会误判成「偏好变了」再取一轮
    this._prefsKey = store.prefsKey(store.getPrefs());
    this.markSwap();
    this.setData({ fuelId: fuelId, fuelIndex: fuelIndexOf(fuelId) });
    this.load();
  },

  onSelectPeriod(e) {
    var period = e.currentTarget.dataset.period;
    if (!period || period === this.data.period) return;
    this.markSwap();
    this.setData({ period: period });
    this.load();
  },

  /**
   * 记下「这次取数是用户切出来的」：数据到了才播入场动画（见 applyTrend）。
   *
   * ⚠️ 不能在点击时直接挂动画类：走势页切完要走网络，新数据还没到，
   *    那一刻播动画只是把旧内容淡了一遍。动画名两个轮流用 —— 原地改 class
   *    换成同一个名字不会重播，连着切两次就必须是两个不同的名字。
   */
  markSwap() {
    this._swapTick = !this._swapTick;
    this._swapPending = true;
    this.setData({ contentAnim: '' });
  },
});
