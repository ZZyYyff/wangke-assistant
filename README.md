# 城院网课助手

期末复习不想听课？城院网课助手帮你听。

> 非官方学生工具，与城院（HZCU）官方无关。

## 功能

1. **视频倍速**：页面右上角浮出倍速条（0.5×–3×），快捷键 `Shift + >` 加速 / `Shift + <` 减速。
2. **实时字幕翻译**：识别原生字幕轨或页面字幕并显示「原文 + 译文」双语字幕；城院课堂页会从语音识别转写中取当前一句，译文由配置的大模型生成。
3. **课堂笔记（暴风吸入）**：把课程信息、PPT 索引和完整语音转写整理为 Markdown，自动下载并复制到剪贴板。开启 AI 后可生成「课程总览 + 按时间分节的详细笔记」，并保留完整原始材料附录；明显的严重事实错误会被标注，官方 DeepSeek `deepseek-flash` 可按需联网核实。

## 安装

需要 Chrome/Chromium 116 及以上版本。

1. 从 [Releases](https://github.com/ZZyYyff/wangke-assistant/releases/latest) 下载最新 ZIP 并解压（源码使用者可跳过）；
2. 打开 `chrome://extensions`；
3. 打开右上角「开发者模式」；
4. 点击「加载已解压的扩展程序」，选择解压后的 `wangke-assistant` 目录；
5. 更新代码后在扩展页点击「重新加载」，并刷新课程页面。

## 使用

打开城院课堂回放页（`https://classroom.hzcu.edu.cn/...`），使用页面右上角浮条：

- 调整视频倍速，或点击倍速数字恢复默认；
- 点击「译」开关字幕翻译（快捷键 `Alt + T`）；
- 点击「📝 吸入」生成笔记（快捷键 `Alt + N`），也可以从扩展弹窗触发。

启用「笔记用 AI 整理」后，长课会先确认分块数，整理中显示阶段进度并可取消；请勿刷新、关闭或离开页面。AI 结果仅供参考，请核对来源和附录中的原始材料；失败时会自动回退到完整本地笔记。

### 配置大模型

点扩展图标 →「完整设置」，或右键扩展 →「选项」：

- **接口地址**：任意 OpenAI 兼容地址，默认 `https://api.deepseek.com`；
- **API Key**：只保存在本机扩展存储中；
- **模型名称**：默认 `deepseek-flash`，DeepSeek 也可选 `deepseek-v4-pro`，其他服务商填写其模型名。

保存时会按需申请该 API 域名的访问权限。AI 笔记使用思考模式，字幕翻译保持快速路径。

## 权限

- `storage`：保存本机设置和 API Key；
- `offscreen`：运行隐藏文档和 Web Worker，承载长时 AI 笔记请求；
- `host_permissions`：仅限城院课堂站点 `https://classroom.hzcu.edu.cn/*`；
- `optional_host_permissions`：保存设置时才按需申请所填大模型 API 的域名，不会默认访问其他网站。

## 隐私与数据

- API Key 只保存在本机扩展存储中，不会上传到本项目自建的服务器；请求时由扩展携带到你配置的模型服务。
- 使用字幕翻译时会发送当前字幕原文；使用 AI 笔记时会发送课程标题、课程信息、转写文本与 PPT 序号/时间，不发送 PPT 图片或原页面 URL。
- 使用官方 DeepSeek `deepseek-flash` 的 AI 笔记时，模型可在核实严重事实错误时调用 DeepSeek 联网搜索；其他模型只使用自身知识。
- 本项目没有遥测、统计或自建后端。关闭字幕翻译与 AI 笔记时，页面内容仅在本机处理。

## 项目结构

```text
manifest.json        扩展清单（MV3）
assets/icons/        扩展图标
src/
  background.js      后台：模型网关、配置迁移、任务调度
  content.js         内容脚本：倍速、字幕翻译、笔记与进度 UI
  shared/            共享配置、AI 笔记核心、OpenAI 兼容请求
  offscreen/         隐藏文档与 Worker：长时 AI 笔记请求
  ui/options/        设置页
  ui/popup/          弹出面板
tests/               Node 内置测试（npm test）
```

## 许可证

本项目采用 [MIT License](LICENSE)。
