# 镜像下载 local-mirror-dl

给 [dsh-go](https://github.com/) 手机 App 用的本地插件：**下载太慢时自动换镜像**，同时把 apt / pip 也切到最快的国内源。

在手机 Ubuntu 里直连 GitHub 常常只有几十 KB/s，下个 70MB 的工具要等半小时。这个插件并发测一遍所有线路，挑最快的那条下载；中途掉速会自己换一条续上。实测同一个 71MB 文件，从几十 KB/s 提到 4~14 MB/s。

## 安装

```sh
dsh plugin --profile web add github:anc29769-collab/local-mirror-dl
```

装完在 App 的「引擎」页重启引擎生效。卸载：

```sh
dsh plugin --profile web remove local-mirror-dl
```

卸载会自动把 apt / pip 还原成装机时的原始源。

## 在 App 里怎么用

- **输入框上方胶囊「镜像加速」**：先把下载链接复制到剪贴板，点一下。它测速后把最快镜像地址复制回剪贴板，同时后台开始下载。
- **加号面板 →「镜像下载」**：看进度、实时速度、线路表；可以重新测速或取消。
- **面板入口**：对话详情页「插件」页签，或「全部功能」里搜。

下载默认存到 `/sdcard/Download/DSH-Go/`。

## 命令行

```sh
mdl <url>                  # 测速后下载
mdl <url> -o /tmp/a.bin    # 指定输出路径
mdl <url> --list           # 只列出候选线路，不下载
mdl <url> --min 800        # 阈值改成 800 KB/s（低于它就换线）

mirror-auto                # 测速并切换 apt / pip 源
mirror-auto --dry          # 只测速，不改任何配置
mirror-auto --status       # 看当前用的源
mirror-auto --restore      # 还原成装机时的原始源
```

## 判断规则

| 情况 | 处理 |
|---|---|
| 直连 ≥ 400 KB/s | 用直连，不绕 |
| 直连太慢 | 换测速最快的镜像 |
| 小文件整个下完了 | 视为已验证，优先于纯速度 |
| 中途连续 5 秒掉速 | 真的掐断，换下一条，从断点续 |
| 拿到 HTML 错误页 | 判失败，换线路 |
| 一条线路失败 | 继续试下一条，直到全部试完（总预算 3 分钟） |
| 测速超过 8 秒 | 拿已测到的最优线路直接开工，不让用户干等 |

## 线路池

- GitHub 代理：`ghfast.top`、`gh-proxy.com`、`ghproxy.net`、`gh.llkk.cc`、`github.moeyy.xyz`、`hub.gitmirror.com`、`ghproxy.cc`、`gh.51zhy.xyz`、`gh.xxooo.cf`、`ghproxy.cfd`
- GitHub raw → `cdn.jsdelivr.net`
- npm → `registry.npmmirror.com`
- Maven → `maven.aliyun.com`

要加线路，改 `lib/net.js` 顶部的 `GH_PROXIES` / `REWRITES` 两个数组即可。

## 装好自动配、卸载自动还原

**装好**（引擎加载后 25 秒）：测速 apt/pip 国内镜像 → 写入最快的 → 把原始配置备份到 `/root/.mirror-backup/`。

为什么等 25 秒：引擎刚启动时自己就在占带宽，这时测速可能把各源测成几 KB/s，很可能选中一个比官方还慢的源。延后到引擎稳定后再测。

另外有速度门槛：最快的一条低于 100 KB/s 就不动现有配置——宁可保持原样，也不换成一个更差的。

**卸载**（插件被停用时）：自动还原成装机时的原始源。

## 注意事项

**1. 只影响这个 Ubuntu，不影响安卓**

改的是 proot 里的 `/etc/apt/sources.list.d/ubuntu.sources` 和 `/etc/pip.conf`。手机的应用商店、浏览器、系统更新跑在 Android 层，看不到这些文件，**完全不受影响**。

**2. 只还原自己写的**

`state.json` 里记着当初写进去的完整内容，卸载前逐字节比对。如果配置已经被你手动改过，就跳过不还原——不会把你的改动冲掉。

**3. 直接删目录不会自动还原**

自动还原依赖插件被正常停用（引擎触发 `dispose`）。如果是 `rm -rf` 删目录、或者引擎崩溃没走停用流程，还原不会发生。这种情况下用：

```sh
mirror-auto --restore
```

备份一直在 `/root/.mirror-backup/`，不会丢。

**4. 断点文件保留 2 天**

取消或失败的下载会留下 `.part` 断点文件，方便下次续传。超过 2 天没动过的会在插件加载时自动清掉，避免白占手机空间。

想立刻清某次下载的残留，手动删 `*.part` 即可。

**5. 改了代码要重启引擎**

`package.json` 改了会自动重读；`lib/` 里的代码改了，要去 App 的「引擎」页重启引擎才生效。

**6. 网络本身会抖**

测速结果每次都不一样，这是网络的问题不是插件的问题。所以插件不会把某个源写死，每次加载都重新测。

**7. 不碰请求内容**

只做下载加速，不改任何请求；每条线路拿到的都是同一个文件。下载完会用 `content-length` / `content-range` 校验，字节数不对就判失败。

## 测试

```sh
node tests/all.mjs
```

不依赖外网：用本地 HTTP 服务器（正常 / 限速 / 错误页 / 无 content-type）验证下载、续传、换线、错误页拦截与合法文件不误杀。当前 39 项全过。
