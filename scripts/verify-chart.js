/**
 * 走势图自检：node scripts/verify-chart.js
 *
 * 验四件事：
 *   1. 绘图几何（横坐标、取值范围）
 *   2. 「手指横坐标 → 最近的点」的选点算法
 *   3. 组件的触摸链路（用假的 Canvas 上下文真跑一遍 onTouchStart）
 *   4. 切油品时的曲线交叉淡化（只在切换标记变了之后的那次点集更新里播）
 *
 * 为什么要有这个：十字光标「点哪儿高亮哪儿」全靠坐标算。
 * 静态检查（WXML 绑定、模块加载）看不出算错了，
 * 用户只有在图上乱点才发现「高亮的不是那个点」—— 那时候已经上线了。
 */
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const chart = require(path.join(ROOT, 'utils', 'chart.js'));

let failures = 0;
function check(name, ok, detail) {
  if (ok) {
    console.log('  OK   ' + name);
  } else {
    console.log('  FAIL ' + name + (detail ? (' —— ' + detail) : ''));
    failures++;
  }
}

/* ---------- 造一段确定的序列 ---------- */
const POINTS = [];
for (let i = 0; i < 30; i++) {
  const d = new Date(Date.UTC(2025, 10, 1 + i * 15));
  POINTS.push({
    date: d.toISOString().slice(0, 10),
    value: Math.round((7 + Math.sin(i / 3) * 0.6 + i * 0.03) * 100) / 100
  });
}
const WIDTH = 331;
const HEIGHT = 176;
const OPTIONS = { points: POINTS, mode: 'step', gridLines: 4, showYAxis: true, endDot: true };

console.log('\n--- 绘图几何 ---');
const layout = chart.computeLayout(POINTS, OPTIONS, WIDTH, HEIGHT);
let mono = true;
let inside = true;
for (let i = 0; i < layout.xs.length; i++) {
  if (i > 0 && layout.xs[i] <= layout.xs[i - 1]) mono = false;
  if (layout.xs[i] < layout.padLeft - 0.01 || layout.xs[i] > layout.padLeft + layout.plotW + 0.01) inside = false;
}
check('横坐标单调递增', mono);
check('横坐标都落在绘图区内', inside, 'left=' + layout.padLeft + ' plotW=' + layout.plotW);
check('首点贴着左边、末点贴着右边',
  Math.abs(layout.xs[0] - layout.padLeft) < 0.01 &&
  Math.abs(layout.xs[layout.xs.length - 1] - (layout.padLeft + layout.plotW)) < 0.01);
const vals = POINTS.map(function (p) { return p.value; });
const vmin = Math.min.apply(null, vals);
const vmax = Math.max.apply(null, vals);
check('取值范围把上下留了余量', layout.min < vmin && layout.max > vmax,
  '范围 ' + layout.min.toFixed(2) + '~' + layout.max.toFixed(2) + ' 数据 ' + vmin + '~' + vmax);

console.log('\n--- 分钟级曲线：同一日期内不同时刻要分开 ---');
// ⚠️ 回归：国际行情的「1 日」视图是 5 分钟级的，两百多个点只跨两个日期。
//    横坐标的时间戳以前只取到日期 → 同一天的点全部叠在同一个 x 上，
//    曲线画成「一根竖线 + 一条水平线」。
// 数据要**跨天且间隔不均**：
//   真实场景是「1 日」视图 —— 昨天 200 根分钟线 + 今天几根休市平值，
//   跨越两个日期、且时间间隔不均等。
//   全放同一天的话，日期截断后 span=0 会退化成序号均分，
//   而等间隔数据上「均分」与「按时刻」恰好一样，测不出差别。
const MINUTE_POINTS = [];
for (let i = 0; i < 100; i++) {
  const t = new Date(Date.UTC(2026, 10, 27, 9, i * 5));
  MINUTE_POINTS.push({
    date: t.toISOString().slice(0, 19).replace('T', ' '),
    value: 90 + Math.sin(i / 8) * 0.5
  });
}
// 隔 6 小时后又是 20 根（休市平值），再跨到第二天
for (let i = 0; i < 20; i++) {
  const t = new Date(Date.UTC(2026, 10, 28, 6, i * 5));
  MINUTE_POINTS.push({
    date: t.toISOString().slice(0, 19).replace('T', ' '),
    value: 90.79
  });
}
const minuteLayout = chart.computeLayout(
  MINUTE_POINTS, { points: MINUTE_POINTS, mode: 'line', gridLines: 4, showYAxis: false }, WIDTH, HEIGHT);
let minuteDistinct = new Set(minuteLayout.xs.map(function (x) { return Math.round(x); })).size;
check('分钟级曲线的横坐标不重叠（同一日期内也分开）',
  minuteDistinct === MINUTE_POINTS.length,
  MINUTE_POINTS.length + ' 个点只落到 ' + minuteDistinct + ' 个不同横坐标上');
// ⚠️ 这条才是关键：横坐标必须**按时刻比例**排，不能退化成序号均分。
//    序号均分看着「不重叠」，但同一小时内的点会被拉得很开 ——
//    真实时间间隔在图上失真，休市那段也会被画成一段假走势。
//    取两个相隔 20 分钟的点，看横坐标差是否接近 20/总跨度的比例。
const t0 = new Date(Date.UTC(2026, 10, 27, 9, 0)).getTime();
const tEnd = new Date(Date.UTC(2026, 10, 28, 6, 95)).getTime();
const msTotal = tEnd - t0;
const first = new Date(Date.UTC(2026, 10, 27, 9, 0)).getTime();
const twentieth = new Date(Date.UTC(2026, 10, 27, 9, 100)).getTime();
const expectedGap = minuteLayout.plotW * (twentieth - first) / msTotal;
const actualGap = minuteLayout.xs[20] - minuteLayout.xs[0];
check('分钟级曲线的横坐标按时刻比例分配（不是序号均分）',
  Math.abs(actualGap - expectedGap) < 0.5,
  '期望间距 ' + expectedGap.toFixed(2) + ' 实际 ' + actualGap.toFixed(2));
// 序号均分会把这个间距画成 20/(n-1) 的比例，明显偏小
const evenGap = minuteLayout.plotW * 20 / (MINUTE_POINTS.length - 1);
check('序号均分会被这条断言抓住',
  Math.abs(actualGap - evenGap) > 0.5,
  '实际间距 ' + actualGap.toFixed(2) + ' 与序号均分的 ' + evenGap.toFixed(2) + ' 几乎一样，说明退化成了均分');
let minuteMono = true;
for (let i = 1; i < minuteLayout.xs.length; i++) {
  if (minuteLayout.xs[i] <= minuteLayout.xs[i - 1]) minuteMono = false;
}
check('分钟级曲线的横坐标单调递增', minuteMono);

console.log('\n--- 选点：手指横坐标 → 最近的点 ---');
let miss = 0;
for (let i = 0; i < layout.xs.length; i++) {
  if (chart.nearestIndex(layout.xs, layout.xs[i]) !== i) miss++;
}
check('按在点上就选中该点', miss === 0, '错 ' + miss + ' 个');
let midMiss = 0;
for (let i = 0; i < layout.xs.length - 1; i++) {
  const xm = (layout.xs[i] + layout.xs[i + 1]) / 2;
  const idx = chart.nearestIndex(layout.xs, xm);
  if (idx !== i && idx !== i + 1) midMiss++;
}
check('两点中间取到相邻的一个', midMiss === 0, '错 ' + midMiss + ' 个');
check('越界取到两端',
  chart.nearestIndex(layout.xs, -100) === 0 &&
  chart.nearestIndex(layout.xs, 99999) === layout.xs.length - 1);
check('没有点时给 -1', chart.nearestIndex([], 100) === -1);

console.log('\n--- 组件触摸链路（假的 Canvas 上下文） ---');
// 组件里的 Component() 与 wx.getWindowInfo 在 node 里没有，先补上
let componentDef = null;
global.Component = function (def) { componentDef = def; };
global.wx = { getWindowInfo: function () { return { pixelRatio: 2 }; } };
require(path.join(ROOT, 'components', 'trend-chart', 'index.js'));
delete global.Component;
// wx 要留到组件跑完：它在 render 时才读 wx.getWindowInfo
check('组件能被加载', !!componentDef);

function fakeCtx() {
  const state = {};
  return new Proxy(state, {
    get(target, prop) {
      if (prop === 'measureText') return function (t) { return { width: String(t).length * 6 }; };
      if (prop in target) return target[prop];
      return function () {};
    },
    set(target, prop, value) { target[prop] = value; return true; }
  });
}

const captured = [];
const origDraw = chart.drawSeries;
chart.drawSeries = function (ctx, size, options) { captured.push(options); };

const inst = Object.assign({}, componentDef.methods);
inst.data = {
  points: POINTS,
  mode: 'step',
  height: 176,
  showYAxis: true,
  direction: 'flat',
  lineColor: '',
  areaFrom: '',
  areaTo: '',
  dotColor: '',
  gridLines: 4,
  endDot: true,
  visible: true,
  interactive: true,
  unit: '元/升'
};
inst.createSelectorQuery = function () {
  return {
    select: function () {
      return {
        fields: function () {
          return {
            exec: function (cb) {
              cb([{
                node: {
                  width: 0,
                  height: 0,
                  getContext: function () { return fakeCtx(); },
                  requestAnimationFrame: function (fn) { fn(); return 1; },
                  cancelAnimationFrame: function () {}
                },
                width: WIDTH,
                height: HEIGHT,
                left: 0,
                top: 0
              }]);
            }
          };
        }
      };
    }
  };
};

inst.render();
check('首帧画出来了', captured.length === 1, '抓到 ' + captured.length + ' 帧');
check('没选中时没有十字光标', !captured[0].crosshair);

const x15 = inst._layout.xs[15];
inst.onTouchStart({ touches: [{ x: x15, y: 90 }] });
const after = captured[captured.length - 1];
check('点一下就选中了最近的那个点', inst._active === 15, '_active=' + inst._active);
check('十字光标画在选中点上',
  !!after.crosshair && Math.abs(after.crosshair.x - x15) < 0.01 &&
  Math.abs(after.crosshair.y - inst._layout.yOf(POINTS[15].value)) < 0.01,
  JSON.stringify(after.crosshair));
check('读数带着日期与价格',
  !!after.crosshair && after.crosshair.valueText.indexOf(POINTS[15].value.toFixed(2)) >= 0 &&
  !!after.crosshair.dateText, JSON.stringify(after.crosshair));

// 再点同一个点 = 收起读数
inst.onTouchStart({ touches: [{ x: x15, y: 90 }] });
check('再点同一个点收起读数', inst._active === null, '_active=' + inst._active);
check('收起后不再画十字光标', !captured[captured.length - 1].crosshair);

// 拖动 = 跟着手指走
inst.onTouchStart({ touches: [{ x: inst._layout.xs[3], y: 90 }] });
inst.onTouchMove({ touches: [{ x: inst._layout.xs[9], y: 90 }] });
check('拖动时跟着手指换点', inst._active === 9, '_active=' + inst._active);

// 关掉交互时不应该有反应
inst.data.interactive = false;
inst._active = null;
inst.onTouchStart({ touches: [{ x: x15, y: 90 }] });
check('interactive=false 时点了没反应', inst._active === null);

console.log('\n--- 读数日期文案 ---');
// 国际行情的点日期是 'YYYY-MM-DD HH:mm:ss'，油品历史是 'YYYY-MM-DD'。
// 两种都带 'YYYY-MM-DD' 开头，早先只按日期匹配，国际行情就只剩 '11/17'，
// 日内那 15 分钟一个点根本分不清是几点。
check('油品历史只显示月日',
  inst._dateText({ date: '2026-11-13' }) === '11/13',
  inst._dateText({ date: '2026-11-13' }));
check('国际行情显示到分钟',
  inst._dateText({ date: '2026-11-17 22:45:00' }) === '11-17 22:45',
  inst._dateText({ date: '2026-11-17 22:45:00' }));

console.log('\n--- 切换油品：曲线交叉淡化 ---');
// 组件的 observers 是父组件改属性时的入口；测试里按属性名把它取出来直接调
const observe = componentDef.observers[Object.keys(componentDef.observers)[0]];
const NEW_POINTS = POINTS.map(function (p, i) {
  return { date: p.date, value: Math.round((p.value + 0.4 + (i % 5) * 0.02) * 100) / 100 };
});
const fadeCaptured = [];
chart.drawSeries = function (ctx, size, options) { fadeCaptured.push(options); };

/** rAF 会排队（不立刻执行）的实例：这样才能停在「淡化进行到一半」 */
function makeQueuedInstance() {
  const queue = [];
  const inst = Object.assign({}, componentDef.methods);
  inst.data = {
    points: POINTS,
    mode: 'step',
    height: 176,
    showYAxis: true,
    direction: 'flat',
    lineColor: '',
    areaFrom: '',
    areaTo: '',
    dotColor: '',
    gridLines: 4,
    endDot: true,
    visible: true,
    interactive: true,
    unit: '元/升',
    fadeKey: '92'
  };
  inst.createSelectorQuery = function () {
    return {
      select: function () {
        return {
          fields: function () {
            return {
              exec: function (cb) {
                cb([{
                  node: {
                    width: 0,
                    height: 0,
                    getContext: function () { return fakeCtx(); },
                    requestAnimationFrame: function (fn) { queue.push(fn); return queue.length; },
                    cancelAnimationFrame: function (id) { queue[id - 1] = null; }
                  },
                  width: WIDTH,
                  height: HEIGHT,
                  left: 0,
                  top: 0
                }]);
              }
            };
          }
        };
      }
    };
  };
  /** 执行下一帧（被取消的帧是 null，跳过） */
  inst._runFrame = function () {
    let fn = queue.shift();
    while (fn === null) fn = queue.shift();
    if (fn) fn();
  };
  return inst;
}

const fadeInst = makeQueuedInstance();
fadeInst.render();
fadeInst._runFrame();
check('首帧没有旧曲线可淡出（只画一次）', fadeCaptured.length === 1 && !fadeCaptured[0].skipClear,
  '抓到 ' + fadeCaptured.length + ' 次');

// 只换点集（普通刷新）：不淡化
fadeInst.data.points = NEW_POINTS.slice();
observe.call(fadeInst);
fadeInst._runFrame();
check('只换点集（刷新）不淡化', fadeCaptured.length === 2 && !fadeCaptured[1].skipClear,
  '抓到 ' + fadeCaptured.length + ' 次');

// 只换切换标记（走势页：数据还在路上）：先记着，不淡化
fadeInst.data.fadeKey = '95';
observe.call(fadeInst);
fadeInst._runFrame();
check('切换标记先到、点集没换：不淡化', fadeCaptured.length === 3 && !fadeInst._fade,
  '抓到 ' + fadeCaptured.length + ' 次');

// 标记 + 点集都换了：交叉淡化
fadeInst.data.points = POINTS.slice();
observe.call(fadeInst);
check('标记变了之后点集才换：排上淡化', !!fadeInst._fade);
fadeInst._runFrame();
const midNew = fadeCaptured[fadeCaptured.length - 2];
const midOld = fadeCaptured[fadeCaptured.length - 1];
check('淡化帧画两层：新曲线 + 叠在上面淡出的旧曲线',
  fadeCaptured.length === 5 && !midNew.skipClear && midOld.skipClear === true &&
  midOld.points !== midNew.points,
  '抓到 ' + fadeCaptured.length + ' 次');
let fadeFrames = 0;
while (fadeInst._fade && fadeFrames < 60) { fadeInst._runFrame(); fadeFrames++; }
check('淡化有帧数上限，不会一直循环', !fadeInst._fade && fadeFrames < 60, '跑了 ' + fadeFrames + ' 帧');
const fadeLast = fadeCaptured[fadeCaptured.length - 1];
check('淡化结束后只画新曲线', !fadeLast.skipClear && fadeLast.points === fadeInst.data.points);

// 淡化进行中手指点上来：旧的待绘帧被取消，读数画在新曲线上
fadeInst.data.fadeKey = '98';
fadeInst.data.points = NEW_POINTS.slice();
observe.call(fadeInst);
fadeInst.onTouchStart({ touches: [{ x: fadeInst._layout.xs[5], y: 90 }] });
fadeInst._runFrame();
const fadeTail = fadeCaptured.slice(-2);
check('淡化中途触摸：读数画在新曲线上',
  fadeInst._active === 5 &&
  fadeTail.some(function (o) { return !!o.crosshair && o.points === fadeInst.data.points; }),
  JSON.stringify(fadeTail.map(function (o) { return { skipClear: !!o.skipClear, crosshair: !!o.crosshair }; })));

chart.drawSeries = origDraw;
delete global.wx;

console.log('\n--- 汇总 ---');
if (failures) {
  console.log('失败 ' + failures + ' 项');
  process.exit(1);
}
console.log('全部通过。');
