# Image Studio

支持文生图、图生图、批量生成、历史记录和下载的 Web 应用。前端使用 React 和 Vite，后端使用 Express。普通账号只能访问自己的图片和任务，管理员可查看全站历史。

## 本地开发

建议使用 Node.js 22.12 或更高版本。首次启动前设置 6～20 位的 `DEFAULT_ADMIN_PASSWORD`，可使用英文字母、数字和常见符号。Windows PowerShell 示例如下。

```powershell
npm ci
$env:DEFAULT_ADMIN_PASSWORD = '请改为符合要求的实际密码'
$env:SKIP_TUNNEL = '1'
npm run dev
```

用 `admin` 和已设置的密码登录。开发页面默认端口为 `5173`，Vite 将 `/api` 转发至默认端口 `3001`。运行 `npm test` 执行本地测试。使用 `npm run build` 构建前端后，`npm start` 可同时提供页面和 API。

## 生成尺寸

GPT 可分别选择 1K、2K、4K，以及下列画幅。生成数量用左右增减按钮或直接输入，范围 1～4 张。

| 比例 | 用途 |
| --- | --- |
| 1:1 | 方图，适合头像和通用正方形 |
| 16:9 | 横屏，适合桌面壁纸和视频封面 |
| 9:16 | 竖屏，适合手机壁纸和短视频 |
| 4:3 | 横图，适合经典画幅和插画 |
| 3:4 | 竖图，适合小红书和人像海报 |
| 3:2 | 横图，适合摄影宽幅 |
| 2:3 | 竖图，适合角色立绘和书封 |
| 21:9 | 超宽屏，适合电影宽银幕 |
| 自定义 | 仅图生图可选，跟随第一张参考图的宽高比，支持 1:3 到 3:1 |

1K、2K、4K 的目标长边分别为 1024、2048、3840 像素。GPT 的请求宽高会对齐至 16 像素，并按像素总量约束调整。例如 4K 横屏为 3840 × 2160，4K 方图为 2880 × 2880。

图生图最多提交 4 张参考图（所有模型一致）。每张参考图的 Data URL 默认不超过 140 万字符，图片总量默认不超过 8 MiB，JSON 请求体默认不超过 16 MiB。相应环境变量为 `MAX_INPUT_IMAGE_LENGTH`、`MAX_INPUT_IMAGES_TOTAL_BYTES` 和 `JSON_BODY_LIMIT`。前端会先压缩参考图。

## 模型配置

登录后点「模型配置」，填写 **GPT Base URL**、**GPT API Key** 和 **模型** 三项即可。地址可以填到 `/v1`，后端按接口自动拼接路径（`/v1/images/generations` 等）。点击「获取模型列表」可通过当前 URL 和密钥读取 `/v1/models`，在模型输入框里直接选择。

**任意 OpenAI 兼容的第三方供应商都可以**——只要填它的 Base URL、API Key 和模型名即可，不需要是官方或某个特定服务。

个人配置优先，其次是管理员保存的默认配置、环境变量和 `config/models.json` 中的默认值。个人换用其他 Base URL 时，需要填写该上游自己的密钥。

管理员在同一个弹窗里用「我的配置 / 默认配置」两个标签页切换：前者改自己的，后者改全站默认值。

**调用方式由后端自动判定，界面上不需要选择。** 按已配置的模型依次尝试：Images（`generations`）→ Responses → Chat，最后回落到默认 Images 模型。

| 调用方式 | 请求路径 | 请求中的尺寸字段 |
| --- | --- | --- |
| GPT Images 文生图 | `/v1/images/generations` | `size` |
| GPT Edits 图生图 | `/v1/images/edits` | `size`，参考图使用 multipart 字段 `image[]` |
| GPT Responses 生图 | `/v1/responses` | `image_generation` 工具的 `model` 和 `size` |
| GPT Chat 生图 | `/v1/chat/completions` | `image_generation` 工具的 `model` 和 `size` |

GPT Images 和 Edits 默认使用兼容模型名 `gpt-image-2.6`。请配置支持该模型名和目标尺寸的上游；直连 OpenAI 时请改用该账号可用的图片模型名，并核对服务支持的尺寸。Responses / Chat 需要上游支持对应工具调用，并在配置里额外填写对应的文本模型名（留空则不会被自动选中）。模型缺失时会提示配置，上游拒绝尺寸时会显示错误。生产使用前请在自己的上游验证模型及尺寸。

### 与具体供应商相关的可调项（`config/models.json`）

- `responseFormat`：决定是否发送 `response_format`。有值就按该值发送（如 `b64_json`、`url`），**留空则不发**这个参数（让上游用它的默认值）。不再对 `api.openai.com` 做主机名特判。
- `asyncTasks`：设为 `true` 时该上游走**异步任务协议**（`POST {Base}/v1/images/tasks` → 轮询 `GET {Base}/v1/images/tasks/{id}` → 取 `url`），不再限定域名，只要是仿这套字段约定的上游都能用。字段约定：提交返回 `{ id }`，轮询返回 `{ status }`（`queued`/`pending`/`running`/`processing` → `succeeded` 带 `url` / `failed` 带 `error`）。
- `extraPayload`：额外附加到请求体的字段（若上游需要额外参数）。

### 异步任务协议示例（如 Magius）

[Magius 文档](https://img.magius-wing.me/api-docs.md) 就是一个适合 `asyncTasks` 的上游：在 `config/models.json` 里把 `asyncTasks` 设为 `true`，Base URL 填 `https://img.magius-wing.me/v1`，模型填 `gpt-image-2.6`。

- 文生图由后端自动选择调用方式（无需手动选择）。每张图片提交一次 `POST /v1/images/tasks`，约每 3 秒查询一次任务状态。任务成功后下载图片并保存到历史记录。提交结果不明或轮询超时时，先确认上游任务状态，再决定是否重新提交。
- 图生图向 `POST /v1/images/edits` 上传本地参考图，最多 4 张，文件使用 multipart 的 `image` 字段。选择「自定义（跟随原图比例）」时发送 `size=auto`。该同步接口最多等待 88 秒。
- 预设画幅按 1K、2K、4K 档位请求不同的像素尺寸。异步上游可能把自定义尺寸映射到它的原生画幅，实际像素可能低于所选档位。跟随原图时，由上游决定输出比例和分辨率。
- 异步上游一般有并发上限（如 Magius 单账号最多 4 个任务，含网页与 API 任务）。项目默认并发为 2，提高并发前请考虑上游账号的其他用量。

管理员可在界面配置 GPT 默认模型，也可设置下列环境变量。旧 Grok 配置和历史保留，工作台和配置页隐藏了 Grok 入口。

| 用途 | GPT |
| --- | --- |
| 接口地址 | `DEFAULT_GPT_BASE_URL` |
| 接口密钥 | `DEFAULT_GPT_API_KEY` 或 `GPT_IMAGE_API_KEY` |
| 图片模型 | `DEFAULT_GPT_IMAGE_MODEL`、`DEFAULT_GPT_EDIT_MODEL` |
| 文本模型 | `DEFAULT_GPT_RESPONSES_MODEL`、`DEFAULT_GPT_CHAT_MODEL` |

## 任务与数据

任务由后端处理，关闭页面后可重新查看。默认同时运行 2 个任务，最多额外排队 64 个任务，普通上游请求默认超时为 300 秒，Magius 异步轮询默认最多等待 310 秒。相应环境变量为 `MAX_RUNNING_JOBS`、`MAX_QUEUED_JOBS` 和 `UPSTREAM_TIMEOUT_MS`（Magius 可用 `MAGIUS_TIMEOUT_MS` 单独覆盖）。服务重启后恢复排队任务，重启时正在运行的任务会标记为中断，以避免重复提交。

运行目录默认为 `data/`，可用 `DATA_DIR` 设置独立的可写目录（注意是一个下划线）。账号、设置和任务保存在 `store.json`，新图片与参考图放在 `images/`，登录签名密钥保存在 `token-secret`，密码可逆加密密钥保存在 `password-key`。新生成的 Base64 图片或上游图片链接会在任务成功前保存。旧记录仍可读取已保存的 Base64 图片和可访问的上游链接。记录默认保留 60 天，可用 `HISTORY_RETENTION_DAYS` 调整。

运行数据不应提交到仓库：`data/` 已在 `.gitignore` 中，仓库也不再跟踪 `store.json`。部署时把 `DATA_DIR` 指向仓库外的目录，更新代码就不会动到历史数据。

## 账号与权限

- 密码 6～20 位（英文字母、数字与常见符号），改密后旧登录令牌立即失效。
- 顶栏「模型配置」：管理员可在弹窗内用「我的配置 / 默认配置」两个标签页切换；普通用户只有自己的一份。
- 顶栏「用户管理」（仅管理员）：查看所有账号、显示/隐藏密码、删除账号（`admin` 不可删）、以及「修改密码」入口。
- 删除账号会一并删除该用户的历史任务与图片，不可撤销。
- 普通用户的「修改密码」在顶栏；管理员的改密入口在用户管理里。

升级前停止服务，并备份整个运行目录（含 `store.json`、`images/`、`token-secret`、`password-key`）及外部配置的密钥。首次启动新版时会迁移旧密码。旧管理员仍使用出厂默认密码时，先设置新的 `DEFAULT_ADMIN_PASSWORD`。详见 [部署指南](DEPLOY.md)。
