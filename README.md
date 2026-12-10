# STM32 串口自动诊断助手

“智创启元”AI Agent 应用创作大赛个人参赛作品，赛道为专业相关问题攻关。面向在课程实验和项目调试中使用 STM32 串口的同学，帮助定位波特率不匹配、未收到数据、帧格式不明等问题，保存可以复核的诊断结果。

## 下载并运行

1. 打开 [v9.0.0 Windows 运行包](versions/SerialDiagnostics-v9.0.0-windows.zip)，在 GitHub 文件页面点击 **Download raw file** 下载。
2. 完整解压。在 Windows 上准备 Node.js 22 或 24 LTS，以及桌面版 Edge 或 Chrome。
3. 双击解压目录中的 `START.cmd`。保留启动窗口，在 Edge 或 Chrome 打开 [本机演示页](http://127.0.0.1:17386/#/)。
4. 在 **自动检测 → 录制回放 → 导入录制并回放** 中，选择运行包的 `samples/receiver-v9-dynamic.serialdiag.json`。点击 **查看录制曲线**，应看到 198 帧、10 通道。隐藏 CH7 后，更容易看清摇杆通道的变化。此流程无需开发板。

## 功能与实测

- 扫描常用波特率，识别文本和 JustFloat 数据，给出诊断依据及后续检查建议。
- 解析 CubeIDE 工程中的串口配置，提供接线提示、参数对照、参数应用及连接。
- 支持复测对比、报告导出、原始字节与分块时间录制、离线重新分析，以及实时与回放曲线。
- receiver 真板输出实测识别为 115200 bps、10 通道 JustFloat、44 字节/帧。现场还验证了动态曲线、离线重算与无数据后的复测恢复。

## 迭代版本

[版本说明与历史运行包](CHANGELOG.md)保留 v6 至 v9 的实际构建。仓库中的源码对应 v9；历史运行包是归档构建，每个包独立解压和启动。

## 从源码构建

使用 Node.js 22 或 24 LTS 和 pnpm 10.12.3。在仓库根目录运行以下命令。

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm run test
pnpm run build
node serve.cjs
```

构建文件输出到 `dist`。运行 `serve.cjs` 后，浏览器访问启动窗口打印的本机地址。

## 开源来源

作品基于 [BaudDance/SerialAssistant](https://github.com/BaudDance/SerialAssistant)，基线为 [23892f4](https://github.com/BaudDance/SerialAssistant/tree/23892f4bd0af376af12f8e0dab5e444e5b57320f)，原作者署名和 MIT 条款保留在 [LICENSE](LICENSE)。参赛扩展集中在 STM32 诊断、项目配置对照、复测留痕、录制回放与 JustFloat 曲线。开发中使用 Codex 协助实现和核对，由参赛者确定需求、接线、操作开发板并复测。
