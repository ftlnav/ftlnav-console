# FTL Nav Console

[English](README.md)

FTL Nav Console v0.1.0-alpha.1 提供本机 Hub 与 Outpost 的只读状态面板。Linux x86_64 归档包含 Rust 适配器和编译后的 React/TypeScript 资源。安装后运行无需 Node.js、Docker、独立数据库或外部身份系统。

五个视图分别显示本机实例、Hub 用户和订阅、Outpost 端点和证书、联邦配对和授权，以及健康诊断。数据来自产品本机 Unix socket 的版本化只读接口。Console 不读业务数据库，也不获取代理凭据、真实订阅 URL 或私钥。实例没有 admin socket 时显示“本机接口不可用”，Console 无法据此判断服务状态或版本；接口明确返回 not_supported 时才显示“版本暂不支持”。 rc.5 等服务可能在首次请求时直接关闭连接。此时界面提示版本不支持或连接中断，未收到 v1 响应，无法判断实际版本。

默认监听 `127.0.0.1:38080`。启动终端显示短期一次性登录码，浏览器使用仅 HTTP、同站会话 Cookie。远程使用时请通过受信 SSH 隧道访问回环监听。该 HTTP 监听不是公网管理入口。

## 安装与构建

参见[安装与运维](docs/install.zh-CN.md)、[接口](https://github.com/ftlnav/ftlnav-spec/blob/main/api/local-admin-v1.md)和[设计](docs/design.md)。Linux x86_64 构建使用 Rust 1.100.1、Python 3 和常规构建工具。`packaging/build-web.sh` 下载固定的 Node.js v24.13.0 并验证 SHA-256，再按 `web/package-lock.json` 执行 `npm ci` 和构建。之后运行 `cargo fmt --all -- --check`、`cargo clippy --locked --all-targets -- -D warnings`、`cargo test --locked` 与 `bash packaging/package.sh /absolute/output`。归档需从已审查的干净 Git 工作树生成。

拟议公开安装入口尚未启用。`packaging/install.py` 支持带完整摘要的本地离线归档。

## 许可证

[Apache-2.0](LICENSE)。第三方来源和许可见 [THIRD-PARTY.md](THIRD-PARTY.md) 与归档内自动生成的清单。
