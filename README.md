# 无限画布桌面版

Windows 桌面版无限画布：节点画布（文本/图片/视频/音频、连线、拖文件建节点），
视频节点走真真 AI（ZZAI）H3 文戏生成，成片回填播放、另存。数据全存本地。

本仓库同时是画布的更新源：应用内「检查更新」拉取 `update.json`，
逐文件下载并校验 sha256 后热更新代码，重启生效，不用重装。
仓库不含任何 Key/Token/用户数据。

## 发新版流程（维护者）

1. 改代码，`package.json` 的 `version` 升一版。
2. 重新生成 `update.json`：version 改新版，notes 写更新说明，
   files 里每个文件的 sha256 按新文件内容重算
   （文件清单：main.js、preload.js、package.json、renderer/index.html、
   renderer/style.css、renderer/app.js）。
3. 把改动文件 + update.json 一起推送到 main 分支。
4. 用户端打开画布自动提示新版，点「升级到 vX」→ 下载校验 →「重启生效」。

注意：`bootstrap.js` 是引导加载器，不在热更新清单里；
改它需要重新打包安装版。升级失败自动回滚，
设置里也有「恢复上一版」手动入口。
