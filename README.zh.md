# TradeTeam

[English](README.md) | 中文 · [架构设计文档](docs/plans/2026-12-25-trade-team-workspace.md) · [文档导航](docs/README.md) · [参与开发](CONTRIBUTING.zh.md)

![底座](https://img.shields.io/badge/DS_Bot-v0.4.15-blue) ![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-4D6BFE) ![许可](https://img.shields.io/badge/许可-Apache_2.0-green)

**TradeTeam** 是面向外贸团队的私有化多人 + 多 Agent 协作工作台，基于 [DS Bot](https://github.com/Fei-Craft/DS-Bot) 与 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）二次开发。

它把人类同事、公司公用 Agent（如 **Chief** 与 **Sourcing**）、员工个人 Agent 以及服务端三层共享资料盘放进同一个 Web 优先的应用里，让沟通、供应商资料和正式成果都在同一套权限边界内流转。

> **保留上游模式**：TradeTeam 默认启用团队版（`ds-bot/src/shared/edition.js`）；设置 `TRADETEAM_EDITION=0` 或 `config.edition = 'ds-bot'` 可切回上游 DS Bot 模式。

![TradeTeam 三分区侧栏与一步创建业务项目（同时选择人类同事与 Agent）](docs/images/tradeteam-sidebar-create.png)

## 当前已实现功能

### 1. 多人类账号、角色权限与邀请入驻
- **单实例团队接入**：首次启动初始化管理员（Admin），支持生成一次性邀请链接、HttpOnly Session Cookie，并在 **设置 → 团队 → 成员** 管理成员列表。
- **三档人类角色预设**：**管理员（Admin）**、**项目负责人（Lead）**、**普通成员（Member）**。
- **真实发言人归属与 RBAC**：消息在 SQLite `message_senders` 中记录真实人类发送者；后端 `/api/bot` 接口与 Main Agent 工具均强制校验 RBAC、群白名单与个人 Agent 隔离。
- **按角色裁剪的项目详情与设置**：普通成员只看项目核心信息（人类成员、带群协调标记的 Agent 成员、共享待办）；Lead 可管理同事/Agent/回复模式；删除项目、服务器目录、权限、停止群工作、清空待办等危险操作在前后端均锁定为仅 **Admin** 可执行。

![多人类项目群详情：管理员、项目负责人、普通成员与 Chief、Sourcing 同屏协作](docs/images/tradeteam-group-roles.png)

### 2. 服务端三层工作区与防误删保护
- **三层隔离目录**：`/workspace/{company,projects,users}`，由服务端 `ds-bot/src/host/workspace-guard.js` 强校验路径边界：
  - **公司区（`company/`）**：管理员维护，普通成员与 Agent 默认只读。
  - **项目区（`projects/<id>/`）**：新建业务项目群时自动初始化四阶段目录——`01-原始资料`、`02-在制初稿`、`03-待审核`、`04-正式成果`。
  - **个人区（`users/<id>/`）**：仅本人及其个人 Agent 可访问。
- **三条防误删铁律**：根目录硬锁、个人 Agent 权限不越过主人边界、删除操作走 30 天软回收站（`.trash/`）并支持恢复。
- **右侧资料盘面板**：提供 **项目区 / 公司区 / 个人区** 分段切换，支持上传、新建文件夹、移入回收站与恢复。

![右侧三层资料盘：四阶段项目目录与软回收站右键菜单](docs/images/tradeteam-workspace-panel.png)

### 3. TradeTeam 专属界面与术语裁剪
- **三分区侧栏**：宽侧栏按 **业务项目**、**公司 Agent**（管理员）、**个人 Agent** 分区展示。
- **一步创建业务项目**：新建项目时可同屏勾选参与的人类同事与 Agent。
- **精简 5 组设置**：保留 **概览**、**团队**（Agent / 项目 / 成员 / 定时任务）、**插件**、**模型**、**外观**（以及 **关于**）。
- **统一 `Agent` 术语**：TradeTeam 模式下面向用户的文案在 6 种语言（`zh`、`ja`、`ko`、`es`、`fr`、`de`）下统一由 `Bot` 改为 `Agent`，上游 DS Bot 文案保持不变。
- **裁剪个人/桌面能力**：禁用本地编程 CLI、电脑操控、手机加密中继、云账号、遥测、个人 ChatGPT/xAI 套餐登录、终端与代码变更标签页（后端返回 HTTP `403`）；内置 Bot Browser 默认关闭，保留联网搜索。

![精简后的 TradeTeam 设置弹窗：团队、插件、模型与外观](docs/images/tradeteam-settings-team.png)

## 后续规划（未实现）

详见 [`docs/plans/2026-12-25-trade-team-workspace.md`](docs/plans/2026-12-25-trade-team-workspace.md)，以下能力尚未落地：
- 岗位模板、常用班底与项目流程模板
- 确定性成本核算/报价工具与 `artifacts.json` 成果索引（`03-待审核 → 04-正式成果` 原子放行）
- 一等 `waiting` 等待外部回复任务状态与 Chief 超时巡检
- 可选的飞书 / 企业微信扫码登录（SSO）与通知

## 开发与校验

需要 Node.js `22.19+` 与 pnpm。修改代码前请先阅读 [`AGENTS.md`](AGENTS.md) 与 [`CONTRIBUTING.zh.md`](CONTRIBUTING.zh.md)。

```sh
# 安装依赖并准备测试 harness
cd ds-bot && npm ci && npm ci --prefix ../link && npm run harness

# 重新打包生成物（client.js、office.js 等）
npm run build

# 运行单元测试与 lint
npm test
npm run lint

# 桌面端 UI 检查
cd ../app && ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci && npm run build && npm test && node ../scripts/check-desktop-selectors.mjs
```

TradeTeam 核心文件：
- 版本边界：[`ds-bot/src/shared/edition.js`](ds-bot/src/shared/edition.js)
- 多人类认证与 RBAC：[`ds-bot/src/host/team-auth.js`](ds-bot/src/host/team-auth.js)
- 三层工作区守卫：[`ds-bot/src/host/workspace-guard.js`](ds-bot/src/host/workspace-guard.js)
- 成员管理页：[`ds-bot/src/client/team-members-page.js`](ds-bot/src/client/team-members-page.js)
- 右侧资料盘 UI：[`app/ui/src/right-panel.js`](app/ui/src/right-panel.js)
- 回归测试：`ds-bot/test/trade-team-edition.test.js`、`ds-bot/test/team-auth.test.js`、`ds-bot/test/workspace-guard.test.js`、`app/test/trade-team-ui.test.mjs`

## 仓库结构

| 路径 | 说明 |
|---|---|
| `ds-bot/` | 核心 DSH 插件（TradeTeam 版本逻辑、后端模块、React 客户端 UI 与测试） |
| `app/` | 桌面外壳与右侧面板 UI（`app/ui/src/right-panel.js`） |
| `docs/` | 架构设计（`docs/plans/2026-12-25-trade-team-workspace.md`）、UI 标准与截图 |
| `taste/` | TradeTeam 视觉方向画布（`taste/trade-desk/`） |
| `link/`、`mobile/`、`cloud-auth/`、`telemetry/` | 随上游基线保留的包（TradeTeam 模式下已禁用） |

## 致谢与许可

TradeTeam 基于 [DS Bot](https://github.com/Fei-Craft/DS-Bot)（`v0.4.15`）与 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`0.2.2-rc.5`）构建。

采用 [Apache License 2.0](LICENSE) 许可，第三方声明见 [NOTICE](NOTICE)。本项目为独立项目，不是 DeepSeek 官方产品。
