# 部署指南

适用于普通 Node.js 托管和 Pterodactyl 面板。部署前使用受支持的 Node.js 版本构建前端，建议使用 22.12 或更高版本。

## 准备发布文件

```bash
npm ci
npm test
npm run build
```

发布包保留 `server/`、`scripts/`、`config/models.json`、`dist/`、`package.json` 和 `package-lock.json`。保留源码便于重新构建。排除 `node_modules/`、`.git/`、`data/`、环境变量文件和隧道密钥。`dist/` 是运行时前端文件，面板没有构建步骤时需随本次源码发布。

## 启动服务

1. 将运行数据放到持久、可写目录，并设置 `DATA_DIR`。未设置时使用项目下的 `data/`。
2. 新部署设置 `DEFAULT_ADMIN_PASSWORD`，要求 6～20 位，可使用英文字母、数字和常见符号。
3. 安装依赖后执行 `npm start`，入口为 `server/index.js`。监听端口依次读取 `SERVER_PORT`、`PORT`，两者都未设置时使用 `3001`。默认绑定 `0.0.0.0`，可用 `BIND_HOST` 修改。
4. 访问部署地址并使用 `admin` 登录。设置「默认模型配置」，填入与 `gpt-image-2.6` 兼容的 Base URL、API Key 和模型名。设置方法及请求字段见 [README](README.md)。
5. 访问 `/api/health` 检查服务响应，再在界面确认登录，以及已配置入口的生图、预览和下载。生图请求可能产生上游费用。

## Pterodactyl 面板

面板允许自定义启动命令时，使用 `node server/index.js`。Git 部署时按面板要求设置仓库地址、分支和启动入口。面板分配的端口会通过 `SERVER_PORT` 注入。

部分 Node egg 使用 Bash 表达式 `[[ "${MAIN_FILE}" == "*.js" ]]` 来决定是否交给 Node。该表达式比较字面量，普通 JS 路径会落到 ts-node 分支。这类 egg 可将 `MAIN_FILE` 设置为字面量 `*.js`。Linux 安装依赖时，`scripts/prepare-entry.mjs` 会生成同名入口并加载 `server/index.js`。Windows 安装时会跳过该入口，使用 `npm start` 即可。

面板普通重启可以使用已部署的文件。启用自动更新前，确保仓库和服务器工作区均没有运行数据文件需要由 Git 更新；发布时随源码更新 `dist/`。安装、重装或覆盖文件前备份整个数据目录，以面板的实际保留策略为准。

## Cloudflare Tunnel

1. 在 Cloudflare Zero Trust 中创建 Cloudflared 隧道，配置公开域名转发到 `http://localhost:<SERVER_PORT>`，端口使用面板实际分配值。
2. 在服务端设置 `CLOUDFLARE_TUNNEL_TOKEN`，或将令牌单独放在 `config/tunnel-token.txt`。环境变量优先。令牌随部署环境保管。
3. 在 Linux x64 或 arm64 环境中，应用会使用 `bin/cloudflared`，该文件缺失时会尝试下载。受限网络下可预先放置对应平台的可执行文件。自管反向代理或无需隧道时可设置 `SKIP_TUNNEL=1`。

## 升级旧版本

1. 停止旧服务，并备份整个运行目录、上游密钥和外部设置的 `APP_TOKEN_SECRET`。保留升级前的副本，回滚时与旧代码配套使用。
2. 将新版发布到干净目录，设置 `DATA_DIR` 指向已有数据副本。仓库已不再跟踪 `data/store.json`（`.gitignore` 覆盖 `data/`），因此 Git 更新不会覆盖运行数据。
3. 旧管理员仍用出厂默认密码时，首次启动新版前设置新的 `DEFAULT_ADMIN_PASSWORD`。新版会将旧明文用户密码转换为哈希并写回数据文件。旧登录令牌需重新登录。
4. 核对账号、任务历史和图片后再切换流量。新版图片放在 `data/images/`，备份和恢复须与 `store.json`、`token-secret` 及 `password-key` 一起处理（缺少 `password-key` 时密码无法在用户管理里解密显示，但不影响登录）。对于仍保存为旧上游链接的图片，可读性取决于链接是否有效。旧版启动时可能不认识新版密码和图片字段，回滚时使用升级前备份。
