# 安装和运行 Console

Console 当前为私有工程候选。公开安装入口及下载 feed 尚未启用。

## 离线安装

取得经过审查的 Linux x86_64 归档及候选清单内完整 SHA-256 和字节数。普通用户运行 `python3 install.py --archive /absolute/path/ftlnav-console-linux-x86_64-SHA.tar.gz --sha256 FULL_SHA256 --bytes ARCHIVE_BYTES --version 0.1.0-alpha.2`。目标目录与 feed 选项见 `python3 install.py --help`。安装器先核对摘要、体积、归档结构、版本、平台和权限，再更新用户二进制。它不会初始化或修改 Hub/Outpost 状态。

## 启动

用产品授权的本机 CLI `status --json` 取得实例 UUID，用 `instances --json` 核对状态目录。命名实例默认在 `$XDG_STATE_HOME/ftlnav-hub/<instance>` 或 `$XDG_STATE_HOME/ftlnav-outpost/<instance>`，通常为 `~/.local/state/` 下。旧实例可能仍使用兼容目录，三字段形式 alias,product,UUID 自动查找同名 XDG 与旧目录，若有歧义则拒绝。别名与实例名不同或目录有歧义时，使用四字段形式并指定实际绝对路径。Console 不迁移身份。

```sh
ftlnav-console --instance 'home,hub,00000000-0000-0000-0000-000000000001,/home/operator/.local/state/ftlnav-hub/home' \
  --instance 'edge,outpost,00000000-0000-0000-0000-000000000002,/home/operator/.local/state/ftlnav-outpost/edge'
```

示例 UUID 为合成值。替换为本机实值后，从启动终端读取一次性登录码，在 `http://127.0.0.1:38080` 登录。登录码不放进 URL。监听保持回环地址。远程访问请另建受信 SSH 隧道，不要把 HTTP 监听作为公网管理服务。

面板提供刷新和语言切换。一个服务离线不会影响其他实例。旧产品没有 admin socket 时显示“本机接口不可用”，Console 不推断其服务或版本；接口明确返回 not_supported 时才显示“版本暂不支持”。Console 不回退到 SQLite 或 CLI 文本。

## 运维、升级与回退

Ctrl+C 停止 Console。重启后原会话失效，会生成新的登录码。传入 `--read-only` 可全局禁用写入，传入 `--enable-readonly-code` 可额外签发独立只读登录码。

已认证管理员会话可通过两阶段计划/确认及一次性受保护交付管理已登记的 Local Admin API v2 实例（`ftlnav-hub >= 0.1.0-rc.8`、`ftlnav-outpost >= 0.1.0-rc.7`）；仅支持 Local Admin v1 的旧实例自动保持严格只读。首次初始化（`init`）、外部证书导入、备份恢复与二进制更新仍保留在受控 CLI 边界内。

停止或卸载 Console 不会影响 Hub、Outpost、联邦同步或代理转发。如需回退至 `0.1.0-alpha.1`，先停止 Console，再使用对应版本的已核验归档、`install.py`、SHA-256 和字节数重新安装；`$XDG_STATE_HOME/ftlnav-console` 下的偏好与脱敏审计文件独立于 Hub/Outpost 数据。安装后运行无需 Node.js、Docker 或外部数据库。
