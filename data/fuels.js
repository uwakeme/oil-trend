/**
 * 油品定义
 * 顺序即展示顺序：首页小卡、走势分段控件、提醒条件全部按这个顺序，
 * 切换大卡时其余油品不会重排。
 */
const FUELS = [
  { id: '92', name: '92# 汽油', short: '92#', unit: '元/升' },
  { id: '95', name: '95# 汽油', short: '95#', unit: '元/升' },
  { id: '98', name: '98# 汽油', short: '98#', unit: '元/升' },
  { id: '0',  name: '0# 柴油',  short: '0#',  unit: '元/升' }
];

const FUEL_MAP = FUELS.reduce(function (acc, fuel) {
  acc[fuel.id] = fuel;
  return acc;
}, {});

function getFuel(id) {
  return FUEL_MAP[id] || FUELS[0];
}

/**
 * 油品在展示顺序里的序号（不认识返回 -1）。
 * 切换动效按它判断方向：序号变大算「往后切」，新内容从右进。
 */
function indexOfFuel(id) {
  for (var i = 0; i < FUELS.length; i++) {
    if (FUELS[i].id === id) return i;
  }
  return -1;
}

module.exports = { FUELS, FUEL_MAP, getFuel, indexOfFuel };
