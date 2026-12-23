# 小雅下载器（Electron 桌面版）

配合本地 Docker 版「小雅 Alist」（`xiaoyaliu/alist`）使用的 Windows 桌面下载器：浏览小雅目录、勾选文件或目录，按阿里云盘直链多线程下载到本地，不依赖小雅自带的打包下载，也不需要挂载 WebDAV。

## 功能

- **浏览目录**：逐层查看小雅 Alist 资源，支持勾选单个文件或整个目录（目录自动递归展开为文件队列）
- **多线程分片**：默认 4 路 HTTP Range 并发（阿里云盘直链实测拐点），线程数可在设置里调整
- **扁平保存**：本地只保留最后一级目录名，例如 `下载目录/东方主战场/01.mp4`
- **实时进度**：显示进度条、已下载/总大小、8 秒滑动平均速度；每行可一键取消
- **Docker 控制**：顶部可显式启动/停止小雅容器
- **单实例锁**：同一账号下只允许一个进程运行，避免队列文件冲突
- **随开随关**：打开程序自动开始下载，关闭窗口自动停止
- **设置持久化**：线程数、下载目录、小雅地址、账号密码、容器名保存在 `%APPDATA%\xiaoya-downloader-desktop`

## 前置条件

1. Windows 10/11，已安装 Docker Desktop，且 `xiaoyaliu/alist` 容器正常运行（默认 `http://127.0.0.1:5678/`）。
2. 小雅配置目录中已正确配置：
   - `mytoken.txt`（32 位阿里云盘 Refresh Token，已轮换到最新）
   - `myopentoken.txt`（335 位阿里云盘 Open Token）
   - `temp_transfer_folder_id.txt`（阿里云盘「小雅转存文件夹」的 40 位 folder id）
   - `guestlogin.txt`（空文件）+ `guestpass.txt`（与 AList 的 `dav` 账号密码一致，默认 `guest_Api789`）
3. 容器启动后 `docker exec xiaoya-alist cat /index/md5` 能读出 32 位签名串（签名模式已开启）。

## 使用

直接运行打包好的 exe（便携版或安装版），或开发模式：

```bash
npm install
npm start
```

> 注意：本环境若设置了 `ELECTRON_RUN_AS_NODE=1`，启动 Electron 前需 `unset ELECTRON_RUN_AS_NODE`。

## 打包

```bash
npm run dist:portable   # 免安装便携版
npm run dist            # NSIS 安装版
```

产物在 `dist/`。

## 说明

- 下载核心完全在 Electron 主进程（Node.js），不依赖外部 Python 环境。
- 阿里云盘分享直链有单 IP 限速，实测单文件 4 连接、串行单文件为当前源的最优策略；并发多个文件反而更慢或触发 403。
- 本工具仅用于下载你有权访问的阿里云盘分享资源，请自行遵守相关服务条款与版权规定。
