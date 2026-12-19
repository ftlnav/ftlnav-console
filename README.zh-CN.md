# FTL Nav Console

[English](README.md)

FTL Nav Console v0.1.0-alpha.2 是面向已显式注册的本机 FTL Nav Hub 与 Outpost 实例的可选运维控制台。Linux x86_64 归档交付单一 Rust/Axum 可执行文件，内嵌基于公开 MIT `@dashboard-collections/framework` 构建的 React/TypeScript 静态资源。安装后运行无需 Node.js、Docker、独立数据库或外部身份系统。

Console 通过各实例 `0700` 私有目录内同用户 `0600` `admin.sock` 使用 Local Admin API v2，并对旧版 Local Admin v1 实例自动保持只读兼容。支持仅 Hub、仅 Outpost、Hub + Outpost 及本机多实例部署，提供七类按能力控制的页面（概览、联邦、设备与订阅、路由、节点与端点、运维、设置）以及三套声明式结构皮肤（Classic、Command Deck、Minimal），独立支持主题包、亮/暗/OLED/系统模式、密度、减少动效与中英双语界面。

全部管理写入采用两阶段 `plan` -> `commit` 流程，携带权威修订号/摘要校验、显式确认、持久化幂等与脱敏审计；新建/轮换订阅链接、静态 YAML 与联邦邀请仅走短时一次性受保护交付通道。Console 不读取产品数据库，不转发任意 shell 命令，不改变联邦授权边界。首次 `init`、私钥/DNS 密钥导入、危险恢复与未适配升级保留原生受控 CLI/TUI 入口。

默认监听 `127.0.0.1:38080`。启动终端打印 10 分钟一次性登录码，会话采用 `HttpOnly; SameSite=Strict` Cookie 与会话绑定 CSRF 令牌，严格校验回环 `Host`/`Origin` 与 CSP。远程运维请通过受信 SSH 本地端口转发访问，该 HTTP 监听不是公网管理入口。

## 安装与构建

参见[安装与运维](docs/install.zh-CN.md)、[设计](docs/design.md)、[Local Admin v2](https://github.com/ftlnav/ftlnav-spec/blob/main/api/local-admin-v2.md) 与 [Local Admin v1](https://github.com/ftlnav/ftlnav-spec/blob/main/api/local-admin-v1.md)。Linux x86_64 构建使用 Rust 1.100.1、Python 3、Git 和常规构建工具。`packaging/build-web.sh` 下载并校验固定 Node.js v24.13.0 与 `pnpm@11.25.0`，从固定公开提交复现构建 `@dashboard-collections/framework@0.3.0-rc.2`，按 `web/pnpm-lock.yaml` 构建指纹化静态资源并由 Rust 嵌入单文件。

拟议公开安装入口尚未启用。`packaging/install.py` 支持带完整摘要的本地离线归档。

## 许可证

[Apache-2.0](LICENSE)。第三方来源和许可见 [THIRD-PARTY.md](THIRD-PARTY.md) 与归档内自动生成的清单。
