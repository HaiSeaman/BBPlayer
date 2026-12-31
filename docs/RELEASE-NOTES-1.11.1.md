# BBPlayer 1.11.1

> English version: [RELEASE-NOTES-1.11.1-EN.md](./RELEASE-NOTES-1.11.1-EN.md)

**一句话**：这是一个针对 GitHub Issue [#1](https://github.com/HaiSeaman/BBPlayer/issues/1) 的**高 DPI 拖窗越变越大专项修复与窗口边界稳定性加固**版本——查明真凶是 Electron `v44.7.0` 中 `win.setPosition()` 内部实际调用 `SetBounds(pos, GetSize())`，在 Windows 125% / 150% / 175% 等非整数缩放下往返触发 Chromium 向上取整导致尺寸滚雪球增长；本版移除全部 `win.setPosition()` 调用，改用主进程维护的基准逻辑尺寸配合 `win.setBounds()`，并顺带修复审查发现的 3 处边界问题。

---

## 🐞 缺陷修复

- **修复非整数 DPI 缩放下拖动无边框窗口逐渐变大（Issue #1）**（`main.js`）：
  - **根因说明**：与 Issue 初步推测略有不同——渲染进程 `bindWindowDrag` 仅在 `pointerdown` 读取一次 `window.screenX / screenY`，并未逐帧重读累加；真正的放大源是 Electron `v44.7.0` 的 `NativeWindow::SetPosition(pos)` 内部执行 `SetBounds(gfx::Rect(pos, GetSize()))`，在 125% / 150% / 175% 缩放下经 Chromium `ScaleToEnclosingRect` 往返取整（常规误差 0–2px）且与是否锁定 `setAspectRatio` 无关。
  - **核心修复**：新增 `windowLogicalSizes`（基准逻辑宽高）、`userResizingWindows`（手动拖边框标记）、`inProgrammaticMove`（拖窗同步 `setBounds` 标记）与 `DPI_JITTER_TOLERANCE = 3` 过滤假抖动；拖动 `window-move` 不再每帧重读 `win.getBounds()`，而是以固定基准宽高调用 `win.setBounds()`，同时拦截最小化状态拖动，彻底切断尺寸累积增长循环。
- **合并换片自适应尺寸与贴边挪回，并防重启膨胀**（`main.js`）：
  - `resize-window-to-video` 将原本的 `win.setSize()` + `win.setPosition()` 两步合并为单次 `win.setBounds()`，减少一次 DPI 往返舍入与微闪；
  - 新窗口弹窗级联偏移改用基准宽高调用 `win.setBounds()`（主进程代码已无任何 `win.setPosition()` 调用）；
  - `writeWindowState` 在常规态保存位置时，宽高优先取 `windowLogicalSizes`（最大化 / 最小化仍走 `getNormalBounds()`），避免每次重开软件因 `getBounds()` 往返误差再大 1–2px（对应 Electron `#55245`）。
- **全窗口同步基准尺寸与手动微调保留**（`main.js`）：
  - `resize` / `resized` 监听与 `maximize` / `unmaximize` / 全屏切换标记清理移至主窗口与弹窗共用；`Win + 方向键` 分屏等明显变化立即更新，用户手动拖边框松手 `resized` 时即使只改 1px 也会精确更新。
- **全量审查顺带修复的 3 处边界问题**：
  1. 最小化期间收到 `resize-window-to-video`（`main.js`）：补上 `win.isMinimized()` 拦截，避免用 Windows 最小化占位坐标（`-32000`）调 `setBounds` 或污染基准尺寸，仅保留视频比例锁。
  2. 弹窗（`!isMain`）最大化/还原时未清理残留 `userResizingWindows` / `programmaticResizeTargets`（`main.js`）：已移至全窗口共用监听，多窗口行为一致。
  3. 拖拽松手/失焦（`Alt+Tab`）未取消挂起的动画帧（`renderer.js`）：`bindWindowDrag` 补齐 `rafId` 管理——正常松手前取消 `rAF` 并同步补发末尾位移，失焦/中断直接取消 `rAF`，杜绝松手或切窗后异步多挪一下。

---

## 🧪 测试与验证

- **静态防回退契约**（`verify-wiring.js`）：锁定 `main.js` 禁止回退调用 `.setPosition(`，并必须保留 `windowLogicalSizes`、`userResizingWindows`、`inProgrammaticMove`、`getStableWindowSize` 及 `window-move` 使用 `setBounds`（不重读 `getBounds`）的约束。
- **语法检查**：`main.js`、`renderer.js` 均通过 `node --check`。
- **无界面行为回归验证**：使用 Node `vm` 真实执行 `main.js` 源码并模拟 32 位浮点 `ScaleToEnclosingRect`：
  - 16 项断言全部通过（覆盖 1.0 / 1.25 / 1.5 / 1.75 / 2.0 连续拖动 60 帧、正反对照旧 `setPosition` 30 帧膨胀至 `1046×703`、边界夹紧与非法/特殊状态拦截、同步 +4px / 异步 +3px 假 `resize` 过滤、手动缩放含微调 1px 与 `Esc` 取消、分屏同步、换片单次 `setBounds` 无残留、最小化期只锁比例、弹窗级联与标记清理、关窗防重启膨胀）；
  - 另通过 `renderer.js` `bindWindowDrag` 的 `onUp` 同步补发与 `blur/onCancel` 取消 `rAF` 验证。
- **`npm run verify` 全绿**：扩展名对账 **25 项**、转换层 **39 项**（真实样本对账因未设 `BB_SAMPLES` 跳过）、渲染层 **68 项**、端到端接线对账全部通过。
- 转换缓存上限维持 **20GB** 不变，无存储格式变化。

---

## 📥 安装与升级

- **BBPlayer Setup 1.11.1.exe** —— Windows 标准安装版（含文件关联、桌面快捷方式）
- **BBPlayer 1.11.1.exe** —— 单文件便携版（免安装，双击即用）

从 1.11.0 及更早版本升级**直接覆盖安装**即可，设置、播放列表与观看历史完整保留。

## ⚠️ 如实说明

- 安装包仍未购买数字签名，Windows SmartScreen 首次运行可能提示风险，点击「仍要运行」即可。
- 按项目规范仅执行了无界面自检与代码模拟验证，未启动可见 GUI 窗口在真实 125%/150%/175% 显示器与双屏混合 DPI 环境下做人工目视验收；如你在跨屏拖动或锁定比例拖窗时仍遇到异常跳动或变大，欢迎在 Issues 反馈。
