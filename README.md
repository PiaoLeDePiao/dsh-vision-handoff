# dsh-vision-handoff

让 DSH-Android 上的 **DeepSeek V4 Pro** 借助 **DeepSeek V4.1 Flash** 看图：
Pro 负责推理，Flash 负责视觉。

> DSH plugin for Android: deepseek-v4-pro reasons, deepseek-flash sees.

## 为什么需要它

在 DeepSeek 官方端点实测：

- `deepseek-v4-pro` 不支持图片输入（图片内容被替换为 `[Unsupported Image]`）
- 用户上传图片后，DSH 客户端会拦截图片并提示"模型不支持图片"

本插件注册一个 `vision_handoff` 工具：由便宜的 Flash 视觉模型读图，输出高密度结构化 JSON，交给纯文本的 Pro 消费。

## 工作方式（零注入、按需）

1. 用户在 Pro 会话里发图 → 客户端拦图，引擎在模型上下文里留下占位文本（含 `attachment sha256:<hex>`，UI 不显示）
2. 模型判断任务需要图片内容时，调用 `vision_handoff(attachment_ref='sha256:<hex>')`
3. 工具按 sha256 定位附件库中的文件（魔数识别格式，不依赖扩展名）→ Flash 视觉分析 → 结构化 JSON
4. 同图同问命中进程内缓存，零重复计费；不同 query 重读原图，逐步逼近无损

## 输出结构

- **quick 档**（默认，快）：`summary` / `image_type` / `hypotheses`（候选识别：名称、置信度、证据、联想来源）/ `appearance`（分区外观）/ `identity`（最佳识别）/ `ocr`（全文转录）
- **full 档**（`detail='full'`）：在 quick 基础上追加 `layout`（版面结构）/ `full_description`（完整视觉描述）

## 分析引导（通用，非专项）

- **分析链**：穷举观察 → 跨领域生成假设 → 逐一用图中证据证伪 → 大胆假设、诚实标注
- **反框架锁定**：贴图/像素画显式检验人形皮肤、生物/怪物皮肤、物品贴图、宠物坐骑、UI 素材等多方向，禁止默认单框架
- **领域惯例联想**：极简图案（纯色块/棋盘格/噪点）禁止默认"信息不足"，先检验程序占位材质（如游戏缺失纹理 = 紫黑/品红棋盘格）、测试图、图标等惯例
- **Cross-check**：视觉特征 × 领域惯例交叉验证，拿不准时联网检索（由消费方模型执行）

## 安装

DSH-Android 本地插件（file://，零依赖，单文件 ESM）：

1. 把 `index.js` 放到手机上任意目录
2. 在 profile 的 `cordis.patch.yml` 末尾追加 insert 块，完整示例见 `config.example.yml`
3. `apiKey` 必填；其余配置项都有默认值
4. 重启 DSH，先发一条"测试"确认正常，再发图验证

## 配置项

- `apiKey`：DeepSeek API key（必填）
- `model`：视觉模型名，默认 `deepseek-flash`（该端点的可用名；`deepseek-v4.1-flash` 会 400）
- `baseUrl`：默认 `https://api.deepseek.com`
- `timeoutMs`：默认 120000
- `maxTokens`：默认 8192（full 档上限；quick 档内部取 min(4096)）
- `maxImageBytes`：默认 20MB
- `hint`：是否注入模型使用规则，默认 true
- `allowThinking`：默认 false。该端点默认带推理（reasoning token 波动大、慢），插件默认带 `thinking:{type:'disabled'}` 关推理提速；不支持时自动降级重试
- `attachmentRoot`：附件库根目录，默认适配 DSH-Android

## 测试

```sh
node test.mjs
```

73 个离线用例（mock fetch，不触网）。安装前建议再用 dsh-plugin-safety 的 `check-plugin.mjs` 做 schema 硬闸——工具 `parameters` 外壳非法会让该 profile 的所有请求 400。

## 版本脉络

- v1：工具读图（路径直传）
- v2：pre-step 自动拦截带图消息并注入分析（消息被 JSON 刷屏，弃）
- v3：拦截改为"只登记不分析"（仍有一行登记文本，弃）
- v4：零注入——完全依赖引擎占位文本 + 模型按需调用（当前形态）
- v5：关推理提速 + quick/full 分档 + 代码瘦身 44%
- v6：通用分析链（hypotheses 联想）+ 领域惯例规则

## License

MIT
