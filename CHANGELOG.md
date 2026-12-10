# 版本记录

版本号指 STM32 串口诊断模块。上游应用在 `package.json` 中的版本保留为 3.0.1。

| 版本 | 主要变化 | 实际归档 |
| --- | --- | --- |
| v9.0.0 | 加入 JustFloat 实时与回放曲线、应用并连接，并将诊断窗口按任务分区。 | [最终运行包](versions/SerialDiagnostics-v9.0.0-windows.zip) |
| v8.0.0 | 完善五项串口配置对照，增加原始字节及时间录制、离线重算和真板示例。 | [历史运行包](versions/SerialDiagnostics-v8.0.0-windows.zip) |
| v7.0.0 | 修复 JustFloat 帧统计，加入 1–32 通道自动识别、分步骤诊断和复测对比。 | [历史运行包](versions/SerialDiagnostics-v7.0.0-windows.zip) |
| v6 | 基础波特率扫描、文本与 10 通道 JustFloat 识别、CubeIDE 工程解析、接线提示、配置对照与报告导出。 | [历史运行包](versions/SerialDiagnostics-v6-windows.zip) |

v6–v8 的完整运行构建来自各次升级前的备份，分别保留各自的 `dist`。归档包补入通用本机启动脚本和 MIT 许可证。v9 沿用比赛演示包并提供当前源码。早期备份仅留有部分源码，因此仓库发布时不把当期构建标作完整历史源码。
