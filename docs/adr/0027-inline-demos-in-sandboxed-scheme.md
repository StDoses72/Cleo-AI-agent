# 0027. 回复内的交互演示：`cleo-demo` 代码块，在自有协议的沙箱 iframe 里运行，围栏闭合后才挂载

- Status: Proposed
- Date: 2026-12-09

## Context

Issue #177：讨论界面或流程时，Agent 想在回复里直接放一个可以操作的演示，用户在原地点击、切换、滚动。演示要随回复保存，切换会话、重启、翻历史后都能再打开；生成完整前不能运行；失败时正文照常可读。演示脚本不能碰到 Cleo 主界面、preload 桥接（`window.cleoDesktop`、`window.cleoWindow`）、本机文件和网络。

当时代码的约束：

- 主窗口从 `file://` 加载，`ui/index.html` 的 CSP 是 `script-src 'self'`，`frame-src cleo-file:`（PDF 预览用）。`srcdoc` 和 `blob:` iframe 会继承这条 CSP，内联脚本会被拦截。
- 回复正文由 `MarkdownContent`（`ui/src/components/Conversation.tsx`）用 react-markdown 渲染，流式输出时整段重新解析；预览过长的消息带 `more.content`，由 `MessageText` 读取完整正文后再替换（`fullMessageText`）。
- Electron 只接受一次 `protocol.registerSchemesAsPrivileged`，已有的调用在 `ui/electron/computer/schemes.mjs`。
- 每个 harness 都会挂载 `cleo-memory` MCP 服务（`cleo/mcp/memory_server.py`，由 `MemoryMcp.claude_servers()` / `codex_config()` 配置）。

## Decision

1. **格式**：Assistant 回复里语言标记为 `cleo-demo` 的围栏代码块，内容是一个自包含的 HTML 文档。它就是回复正文的一部分，存在现有会话事件里，不新增存储。用户消息和思考过程里的同类块仍按代码块显示。
2. **隔离**：演示放在 `sandbox="allow-scripts"` 的 iframe 里（不加 `allow-same-origin`），从主进程注册的 `cleo-demo:` 协议加载（`ui/electron/demo-frame.mjs`）。
   - URL 为 `cleo-demo://<每次挂载随机生成的 host>/?d=<base64url 的 HTML>`，处理函数无状态，直接把 HTML 作为响应返回，响应头的 CSP 为 `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'; sandbox allow-scripts`。
   - 每次挂载用不同的 host，演示各自占一个渲染进程：死循环的演示只会让自己超时，不会拖住之后加载的演示，也不会卡住主窗口。
   - 主窗口 `frame-src` 增加 `cleo-demo:`；由于 `cleo-file:` 仍要放行给 PDF 预览，主进程在 `will-frame-navigate` 里拦下当前位于 `cleo-demo:` 的子框架导航到其他地址的请求（`guardDemoFrames`）。
   - 响应末尾追加一段上报脚本，发出 `cleo-demo:ready` 和高度；父页面只接受 `event.source` 等于本 iframe 的消息，高度限制在 80–720 px。
   - 大小上限是 256 KB（HTML 的 UTF-8 字节数），渲染端和主进程各检查一次。
3. **挂载时机**：自定义的 `pre` 组件（`MarkdownPre`，模块级定义，保证组件类型稳定）根据源码位置判断围栏是否闭合；没闭合时显示「演示生成中」，不创建 iframe。消息还在读取完整正文（`more.content`）时，所有演示都只显示占位。挂载后 iframe 的 URL 不再变化，之后追加的文本不会导致重载。
4. **失败**：内容为空、超过上限、10 秒内没有收到 `ready` 时，在演示的位置显示提示，并移除 iframe。
5. **告诉 Agent**：在 `cleo-memory` MCP 服务的 instructions 末尾加一段 `DEMO_INSTRUCTIONS`，Claude Code 和 Codex 都通过它得知格式和限制。（ADR 0028 起，Claude Code 和 Codex 改从各自的系统提示词得知，服务只对其他 harness 说明。）

## Alternatives considered

- **`srcdoc` / `blob:` iframe**：会继承主窗口 CSP，内联脚本被拦截；如果放宽主窗口 CSP，又会削弱 Cleo 自身的防护。否决。
- **主进程按 token 保存演示内容，iframe 用 token 加载**：需要新增 IPC、preload 方法和生命周期管理（何时释放、重启后重新登记），mock 模式下还要额外模拟。URL 自带内容的无状态方案能满足需要，因此否决。
- **固定 host（`cleo-demo://frame/`）**：最初的实现。冒烟测试发现，一个死循环的演示超时并被移除后，同一站点后续的演示被分到同一个卡住的进程，全部超时。改为每次挂载使用随机 host。
- **自己把正文切成「Markdown 段 + 演示段」分别渲染**：可以让演示的 key 更稳定，但会破坏跨段的引用链接、脚注和列表结构。react-markdown 按同名兄弟节点序号生成 key（`pre-N`），流式输出只在末尾追加，已有的 key 不会变，所以没有必要拆分。
- **把格式说明写进每轮提示词**：会占用每一轮的上下文。MCP 服务的 instructions 只在连接时下发一次，两个 harness 都能收到。

## Consequences

- 演示无法联网，也不能引用外部资源（图片只能用 `data:`），这是有意为之。外部资源白名单不在本次范围内。
- 演示 HTML 放在 URL 里，最大约 350 KB（base64），远低于 Chromium 2 MB 的 URL 上限。
- 演示的状态只存在于 iframe 内。演示滚出虚拟列表、切换会话或重载窗口后会重新加载，回到初始状态。
- 死循环的演示超时后 iframe 被移除；它所在的进程何时被回收由 Chromium 决定。
- 围栏位于列表或引用块内、靠容器结束而不是闭合围栏收尾时，会一直显示「生成中」；说明里要求使用顶层代码块。
- 在不支持该协议的环境里（浏览器里的 mock UI），演示会超时并显示失败提示。

## References

- Issue #177（方案与验收项 A1–A10）
- `ui/electron/demo-frame.mjs`、`ui/electron/demo-frame.test.mjs`
- `ui/src/components/InlineDemo.tsx`，`ui/src/components/Conversation.tsx` 中的 `MarkdownPre` / `MarkdownContent`
- `ui/tests/inline-demo.smoke.mjs`（`npm run smoke:inline-demo`）
- `cleo/mcp/memory_server.py` 中的 `DEMO_INSTRUCTIONS`，`tests/integrations/test_demo_instructions.py`
