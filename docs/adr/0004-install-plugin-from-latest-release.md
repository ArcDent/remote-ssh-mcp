# 插件从最新 Release 的压缩包安装

市场清单里的插件来源写成 `releases/latest/download/remote-files.zip`，不写仓库里的相对路径 `./claude-plugin`。写相对路径时，推到 main 的改动会直接装到用户那里；写成 Release 压缩包后，只有打了 `v*` 标签、测试通过的版本才会到用户手里，安装命令不变。

## Considered Options

- **相对路径**：最简单，但 main 上没做完的代码也会被装走。
- **单独的 stable 分支**：效果一样，但要让发版流程自动改写分支。

## Consequences

- 最新的 Release 必须带 `remote-files.zip`，手动建 Release 漏传时安装会失败。
- 仓库里的插件版本号是占位的 `0.0.0-dev`，发版时按标签写进压缩包。
- 本机试没发布的改动，要用 `claude --plugin-dir claude-plugin` 启动。
