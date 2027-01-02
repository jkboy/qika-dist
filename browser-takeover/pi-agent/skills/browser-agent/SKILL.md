---
name: browser-agent
description: 驱动本机浏览器（浏览器接管）。用户要求操作真实浏览器、网页自动化（填表单、点按钮、抓页面数据、截图）、或让 AI 像 codex 一样"打开网页操作"时使用；需要浏览器已装扩展 + bridge 在跑（见 references/setup.md）。
---

# 浏览器接管（browser-agent）

让 pi agent 通过 `browser_ctl` 工具像 codex 一样操作本机浏览器。底层是
`~/.pi/tools/browser-takeover/` 的「Chrome/Brave 扩展 + Native Messaging + CDP」链路，
`browser_ctl` 工具把这条链路封装成 agent 可直接调用的语义化动作。

## 何时使用

- 用户要求操作真实浏览器 / 打开网页 / 网页自动化。
- 需要在网页上填表、点按钮、抓取页面数据、登录、截图。
- 需要把某个网页流程（比如提交表单后验证结果）做成可重复的自动步骤。

## 前置条件

- 浏览器（Brave/Chrome）已加载 `extension/` 未打包扩展（开发者模式 → 加载已解压的扩展程序）。
- Native Messaging host 已注册（`register.bat`，含 manifest 路径）。
- `bridge.js` 常驻程序在跑（端口 9204/9205）。
- 详细安装与排障见 [`references/setup.md`](references/setup.md)。

`browser_ctl` 每次调用都会连 bridge；若 bridge 没起或扩展没连接，工具会报错，先把链路拉起来。

## 工作流（codex 式闭环）

**核心铁律：先 open 打开目标页，再 snapshot 观察，再操作，后验证。别猜选择器。**

0. **open** —— 到达目标页面的唯一入口。它先查浏览器里有没有标签页已经在这个 URL：有就直接复用那个标签，没有才新开一个；这个标签随后成为本会话的**受控标签**，后面所有不传 `tabId` 的动作都作用于它。每个会话各记各的，别的会话打开页面不影响你；本会话还没打开过页面时，不传 `tabId` 的动作会直接报错。
   ```
   browser_ctl(action="open", url="https://example.com")
   ```
   **不要用 `navigate`/`newTab` 去打开第一个页面。** 用户在浏览器里同时开着 Qika Code 控制台，"当前活动标签"往往就是控制台——`navigate` 只会移动受控标签，从未 open 过时自动等同 `open`，但把 open 作为起点最省心。
1. **snapshot** —— 拿到页面可交互元素清单（每个元素带 `e0/e1` 编号 + 稳定 css 选择器 + role/名称/值/占位符）+ 正文摘要。
   ```
   browser_ctl(action="snapshot")
   ```
2. **选目标** —— 从 snapshot 结果里挑要操作的元素，用它的 `e0/e1` 编号**或** css 选择器。
3. **操作** —— 用受信任事件操作：
   - `click`：点按钮/链接/复选框
   - `fill`：清空后输入（React 受控组件也安全）
   - `type`：在聚焦处追加输入
   - `pressKey`：按键（Enter/Tab/Esc/ArrowUp/ArrowDown/Backspace/Delete...）
   - `scroll`：滚动（元素 / up/down / top/bottom）
4. **等待** —— 页面加载、元素出现用 `waitFor`（比裸 sleep 可靠）：
   ```
   browser_ctl(action="waitFor", selector=".result", options={state:"visible", timeout:8000})
   ```
5. **验证** —— 每次操作后用 `getText`/`evaluate`/`screenshot` 核对结果，再决定下一步。
6. **后续步骤已知时一次发完（`steps`）** —— 「操作 → 等待 → 验证」这种你已经知道要做什么的序列，不要拆成三轮，用 `action="steps"` 一次顺序执行；任一步失败立即停止，返回已完成步骤的全部结果 + 失败原因 + 未执行的步骤：
   ```
   browser_ctl(action="steps", steps=[
     {action:"click", selector:"e3"},
     {action:"waitFor", options:{selector:".result", state:"visible", timeout:8000}},
     {action:"getText", selector:".result"}
   ])
   ```
   只有「下一步取决于页面显示什么」时才拆成单独调用（比如先 snapshot 再决定点哪个）。最多 20 步；steps 里不能再嵌 steps。

## 命令速查

| action | 参数 | 说明 |
|---|---|---|
| `snapshot` | `options={maxChars?}` | 页面快照：可交互元素清单 + 正文，共享字符预算（**先调这个**；密码值已脱敏） |
| `markdown` | `selector?`, `options={offset?, maxChars?}` | **只读结构化正文**：把整页或指定容器转为 Markdown（保留标题/链接/代码块/表格，默认 15000 字，支持 `offset` 分页） |
| `getText` | `selector` | 读元素文本/值/位置 |
| `queryAll` | `selector`, `max?` | 批量读元素文本/链接（抓列表数据） |
| `pageInfo` | — | 标题/URL/正文（简版） |
| `listTabs` | — | 列出所有标签页（`controlled:true` 标出本会话的受控标签） |
| `active` | — | 用户当前正看的标签（要读它需把返回的 id 显式传 `tabId`） |
| `open` | `url` | **打开目标页**：已有标签在该 URL 则复用，否则新开；成为受控标签 |
| `navigate` | `url`, `tabId?` | 把受控标签（或指定 tabId）导航到 URL；从未 open 过时等同 `open` |
| `newTab` / `closeTab` | `url` / `tabId?` | 新开标签（成为受控）/ 关闭标签（缺省关受控标签） |
| `click` | `selector`, `tabId?` | 受信任点击（支持 e编号或 css） |
| `hover` | `selector` | 悬停 |
| `fill` | `selector`, `value` | 清空后输入（React 安全） |
| `type` | `selector`, `value` | 聚焦处追加输入 |
| `pressKey` | `key` | 按键 |
| `scroll` | `options` | 滚动 |
| `waitFor` | `options={selector 或 fn, state, timeout}` | 条件等待（state=visible/hidden/removed）；只给 `timeout` 不给条件 = 纯延时（最多 20s） |
| `screenshot` | `options` | 截图；`options={fullPage:true}` 全页，`options={selector}` 元素级 |
| `evaluate` | `expression` | 任意 JS（逃生舱） |
| `steps` | `steps=[{action, ...}, ...]` | **顺序执行多步**，首败即停，返回每步结果；每项参数与单动作相同，≤20 步 |

## 注意事项

- **selector 用 snapshot 给的 css 或 e编号**，不要凭空猜。编号跟着元素走：同一个元素重新 `snapshot` 后编号不变，新元素用没用过的号。页面导航或 React 重渲染替换节点后，旧编号会报失效（防止静默误点），重新 `snapshot` 即可。
- **读长文优先用 `markdown`**：`snapshot` 偏重可交互控件清单；要读文章、表格或保留链接的完整页面内容用 `action="markdown"`（支持 `options={selector, offset, maxChars}`）。
- **受控标签被关掉后**（用户手动关了，或你自己 `closeTab`）：不传 `tabId` 的动作会报"之前打开的标签页已经关闭"，此时重新 `open`（`navigate` 会自动新开），不要去猜别的标签。
- **页面弹框**：`alert` 会自动关掉并附一行说明；`confirm` / `prompt` / 「离开此网站？」默认点取消，动作报错并带回弹框原文。确实要继续，就带 `options={dialog:"accept"}`（`prompt` 再加 `promptText`）重发同一个动作。删除、提交、付款这类弹框，先确认用户要你这么做。
- **结果末尾的「注意：…」** 是动作期间页面上的意外：跳转、打开了新标签页（带 `tabId`）、请求失败、控制台报错、弹框。没有这一行，就是这几样都没看到。
- **报「页面 15 秒没有回应」**：页面脚本卡住，或停在早先打开的弹框上。`navigate` 到同一网址可以恢复，页面上没保存的内容会丢。
- **结果超过约 5 万字符**会存到项目 `tmp/browser-ctl/`，返回里只有头尾和文件路径，用 `grep` / `read` 分段取。
- **`waitFor` 替代裸 sleep**：`open`/`navigate` 会等页面 load 完成（最多 15s），但 SPA 的内容常在 load 之后才渲染，等元素出现用 `waitFor`。
- **React 表单**：`fill` 已处理受控组件；复选框/单选用 `click` 而非 `fill`。
- **截图确认**：对视觉敏感的操作（布局、弹窗、加载态）用 `screenshot` 看一眼，不要只信文本。
- **浏览器窗口可以一直最小化 / 压在别的窗口后面**：snapshot/markdown/fill/evaluate 在后台照常工作（扩展已开焦点仿真，后台页面的 focus 事件正常触发）。**但窗口最小化时视口是 0×0，受信任 `click` 无法命中会直接报错**（旧版扩展可能返回 x/y ≤ 0；被遮挡但未最小化时正常）——此时改用 `evaluate` 的 `el.click()`；`screenshot` 会由 bridge 在截图瞬间**不抢焦点**地把窗口露一下、截完立刻放回最小化。**绝对不要自己去还原、激活、缩放浏览器窗口**（ShowWindow/SetForegroundWindow 脚本、`chrome.windows` 技巧都不行）——那会把用户正在用的前台窗口抢走。若 `screenshot` 报"页面当前不可见"，改用 snapshot/getText 验证，或直接告知用户。
- **多步任务**：后续步骤已知就用 `steps` 一次发（首败即停会告诉你停在第几步、已完成的步骤结果都在），把「验证」放在同一个 steps 的最后一步；只有下一步取决于页面内容时才拆轮。工具失败（找不到元素、waitFor 超时、扩展报错）会**直接报错**，不会返回空结果——看到报错就别当成功。

## 面向模型的设计说明

- 模型看到的工具面：`browser_ctl` 一个工具 + action 枚举 + 少量可选参数 + `steps[]`（元素 schema 与单动作同）。`promptSnippet`/`promptGuidelines` 常驻系统提示。
- Token 影响：工具 schema 固定（每请求一小段；steps 子 schema 约 +60 token）；`snapshot` 结果含元素清单 + 正文（可到数百 token），`queryAll` 可限量；一次 steps 的结果 = 各步结果之和，替代原本 N 轮各自的结果与 N−1 次完整请求。
- KV Cache：工具面固定，无按 turn 变化的前缀；追加式稳定（schema 变更只在发版时打一次缓存）。
- 归类：这是**补下限**机制（把"操作真实浏览器"这个能力补上，不约束模型发挥），对更强模型同样成立，可放心长期使用。
- **`steps` 同样是补下限（E 类经济学）**：本机 51 个会话里 602 次「机械动作 → 紧跟一轮针对性验证」各花两轮、p50 10.6s，其中 79% 的验证内容模型在动作前就已写好——步骤已知却被工具面强制拆轮，是与模型强弱无关的等待成本。steps 不替模型决定做什么，每步仍由模型显式指定；用不用由模型判断。验收仪表 `node scripts/browser-turn-stats.mjs`（`mechToObservePairs` 应下降）。
- **受控标签语义**（open / 默认目标不再是活动标签）同样是补下限：修的是工具语义歧义——"活动标签"由用户焦点决定、agent 不拥有它，按它导航会把用户正看的 Qika Code 控制台跳走，与模型强弱无关。guidelines 多两句（~80 token 固定开销），不随 turn 变化。
- **最小化窗口下工作**（焦点仿真 + 截图时不抢焦点地临时露窗 + 不可见守卫）也是补下限：修的是宿主/渠道层的失败源——Chromium 对不可见页面不出帧、不派发焦点，与模型无关；此前模型在截图超时后自行 ShowWindow 还原窗口，是被误导性的超时文案（"bridge 可能未就绪"）推向的歧路。guidelines 再多一句（~70 token 固定开销）。
- **非截图超时文案改说真因**（2026-10-04，prompt-audit-20260925 A2）：bridge 没起会立即报「无法连接」、扩展没连会立即回「没有活动的扩展连接」，所以超时 = 两者在线、命令在浏览器里没跑完；旧文案一律写「bridge/扩展可能未就绪」，09-25 起 17 次（open 10 / evaluate 5）。补信息（A 类）：只在超时时出现在工具错误里，零固定开销；`options` 描述多一句单次上限（~40 token 固定开销）。2026-12-23 起超时后当场用 `listTabs` 短探一次再下结论：旧文案认定「两者在线」，而 `listTabs` / `active` 自己也超时过 17 次，那是通道卡住，不是页面。
- **扩展 v1.4.0 与配套的工具改动**（2026-12-23，来源 `docs/backlog.md`「browser_ctl 借鉴 chrome-devtools-mcp」）：每会话记自己的标签页、弹框当场处理、编号跟着元素走、动作后只报意外、超长结果存文件、扩展版本落后时提醒一次。全部是补下限：修的是串页、卡死、点错元素这些与模型强弱无关的失败源；要点确定、要操作别的标签页，都由模型显式传参决定。固定开销约 +40 token（`options` 里 dialog 一句）；其余只在事情发生时出现在工具结果里，不改前缀。长期读数 = `node scripts/standing-checks.mjs --only 21`。扩展 v1.5.0（2026-12-24）起装包后自己换上新版，会自己换的不再提醒；还收到提醒，就是换不上的那几种（更早的版本、从别的目录加载）。
