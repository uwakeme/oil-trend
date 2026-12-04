/**
 * 本地存储：地区 / 油品 / 提醒规则 / 提醒记录
 *
 * 提醒规则同时保存在后端（跨设备生效），这里的本地副本用于
 * 离线可读与「后端未配置」时的降级展示。
 */
const { REGIONS, DEFAULT_REGION_CODE } = require('../data/regions');

const PREF_KEY = 'oil_trend_prefs';
const RULE_KEY = 'oil_trend_alert_rules';
const HISTORY_KEY = 'oil_trend_alert_history';

function read(key, fallback) {
  try {
    var value = wx.getStorageSync(key);
    if (value === '' || value === undefined || value === null) return fallback;
    return value;
  } catch (e) {
    return fallback;
  }
}

function write(key, value) {
  try {
    wx.setStorageSync(key, value);
    return true;
  } catch (e) {
    return false;
  }
}

/**
 * 地区代码合法性兜底。
 *
 * ⚠️ 服务端收到非法 regionCode 会明确报错（INVALID_REGION），
 * 但客户端这边也要先挡一道：老版本缓存里的脏代码不能直接把整页搞挂，
 * 也不能让「显示的地区」和「查到的数据」对不上。
 */
function isValidRegion(code) {
  for (var i = 0; i < REGIONS.length; i++) {
    if (REGIONS[i].code === code) return true;
  }
  return false;
}

/** 把一份偏好补齐成合法值（不读存储） */
function normalizePrefs(prefs) {
  var out = prefs || {};
  if (!out.regionCode || !isValidRegion(out.regionCode)) out.regionCode = DEFAULT_REGION_CODE;
  if (!out.fuelId) out.fuelId = '92';
  return out;
}

function getPrefs() {
  return normalizePrefs(read(PREF_KEY, {}));
}

function setPrefs(patch) {
  // 补丁要和已有偏好合并，不能整体替换：
  // 只改油品不该把地区打回默认，只改地区也不该把油品打回 92#。
  // ⚠️ 以前这里要读 4 次存储（getPrefs → 写 → 再 getPrefs），
  //    切油品 / 切地区都走它；现在读一次、合并、写一次。
  var next = {};
  var prefs = read(PREF_KEY, {});
  for (var key in prefs) {
    if (Object.prototype.hasOwnProperty.call(prefs, key)) next[key] = prefs[key];
  }
  for (var patchKey in patch) {
    if (Object.prototype.hasOwnProperty.call(patch, patchKey)) next[patchKey] = patch[patchKey];
  }
  next = normalizePrefs(next);
  write(PREF_KEY, next);
  return next;
}

function seedRegionIfNeeded() {
  // 定位是可选增强，不是强制的：
  // 用户拒绝授权、接口权限还没批、后端不可用 —— 都保持默认地区，
  // 不影响首页取数和其他功能。
  return getPrefs();
}

/**
 * 当前地区是怎么来的：
 *   'manual' —— 用户自己手动选的，自动定位不再覆盖它
 *   'auto'   —— 自动定位得到的
 *   ''       —— 还没定，首次启动时的默认值
 */
function getRegionSource() {
  return getPrefs().regionSource || '';
}

/** 记录地区，并标明来源（手动 / 自动） */
function setRegion(code, source) {
  if (!isValidRegion(code)) return getPrefs();
  return setPrefs({ regionCode: code, regionSource: source || '' });
}

function getRules() {
  var rules = read(RULE_KEY, []);
  return Array.isArray(rules) ? rules : [];
}

function saveRules(rules) {
  write(RULE_KEY, rules || []);
  return rules;
}

function getHistory() {
  var history = read(HISTORY_KEY, []);
  return Array.isArray(history) ? history : [];
}

/**
 * 写本机提醒记录。
 *
 * ⚠️ 目前**没有调用方** —— 提醒记录只从后端取，
 *    这里留着是为将来「本机留一份离线记录」用。
 */
function saveHistory(history) {
  write(HISTORY_KEY, history || []);
  return history;
}

/**
 * 偏好快照键：地区 + 油品。
 * 页面在 onShow 时比对，变了才重新取数 —— 用来避免首屏重复请求，
 * 也用来在别的页面改了地区/油品后自动对齐。
 */
function prefsKey(prefs) {
  var p = prefs || getPrefs();
  return (p.regionCode || '') + '/' + (p.fuelId || '');
}

module.exports = {
  getPrefs: getPrefs,
  isValidRegion: isValidRegion,
  prefsKey: prefsKey,
  setPrefs: setPrefs,
  seedRegionIfNeeded: seedRegionIfNeeded,
  getRegionSource: getRegionSource,
  setRegion: setRegion,
  getRules: getRules,
  saveRules: saveRules,
  getHistory: getHistory,
  saveHistory: saveHistory
};
