/**
 * 底部弹层
 *
 * 用法：
 *   <bottom-sheet visible="{{sheetVisible}}" title="选择油价地区" scroll-height="84vh" bind:close="onSheetClose">
 *     ...内容...
 *   </bottom-sheet>
 */
/** 退场动画时长（毫秒），与 index.wxss 里的 sheetDown / maskOut 一致 */
var EXIT_MS = 200;

Component({
  properties: {
    visible: { type: Boolean, value: false },
    title: { type: String, value: '' },
    maskClosable: { type: Boolean, value: true },
    /**
     * 内容区（滚动区）的确定高度。
     *
     * ⚠️ scroll-view 必须有确定高度，真机上才滚得动
     * （max-height 对 scroll-view 不生效）。
     * 面板拿到这个高度后，内部的 flex 布局把剩余空间分给滚动区。
     *
     * 长列表（31 个省）用 84vh；
     * 短内容弹层给个小一点的值（40~50vh），别撑成一大块空白。
     */
    scrollHeight: { type: String, value: '84vh' }
  },

  data: {
    // 面板是否还挂在 DOM 上：visible 变 false 后先播退场动画，播完才摘掉
    mounted: false,
    // 正在播退场动画
    leaving: false
  },

  observers: {
    visible(next) {
      if (next) {
        if (this._closeTimer) {
          clearTimeout(this._closeTimer);
          this._closeTimer = null;
        }
        // 退场动画没播完就又打开：直接切回入场
        if (!this.data.mounted || this.data.leaving) {
          this.setData({ mounted: true, leaving: false });
        }
        return;
      }
      if (!this.data.mounted || this.data.leaving) return;
      // ⚠️ 以前是 wx:if="{{visible}}" 直接摘掉：只有入场动画，关闭时面板瞬间消失。
      //    这里先挂上 leaving 播完退场，再摘。
      this.setData({ leaving: true });
      var self = this;
      this._closeTimer = setTimeout(function () {
        self._closeTimer = null;
        self.setData({ mounted: false, leaving: false });
      }, EXIT_MS);
    }
  },

  lifetimes: {
    detached() {
      if (this._closeTimer) {
        clearTimeout(this._closeTimer);
        this._closeTimer = null;
      }
    }
  },

  methods: {
    // 阻止弹层内容滚动时背景跟着滚
    noop() {},
    onClose() {
      this.triggerEvent('close');
    },
    onMaskTap() {
      if (this.data.maskClosable) this.triggerEvent('close');
    }
  }
});
