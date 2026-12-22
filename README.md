# 手环平台管理员 Skill

未发放的 M2 先按[本地试读](references/windows-m2.md)核对，不提前换绑或写入学生数据。

把手环照片批量建档、学生绑定、上报核对、手环校时、查批次、导入 Excel 和普通管理员的日常工作交给 WorkBuddy。首次在平台原有登录页验证身份，登录完成会介绍这个账号能做的事。

## 给 WorkBuddy 发一句话

> 请安装 https://github.com/quasar2333/bracelet-admin-skill 的 v1.5.0 手环管理员技能到 WorkBuddy，按 README 的 npx 命令安装，检查账号状态并带我完成首次登录，然后告诉我能做什么。

需要 Node.js 20 或更新版本，以及 Chrome、Edge 或 Playwright Chromium。没有已知平台入口时，首次使用在本机窗口粘贴平时登录的网址。有了入口，使用者只需在平台页面输入自己的账号、密码及平台要求的验证码。登录有效期间，后面的任务直接使用本机会话。

## 三种安装方式

**用 npx 安装到 WorkBuddy**。在终端运行下列一行，安装器写入当前用户的 `.workbuddy/skills/bracelet-admin-skill`。

```sh
npx --yes --package=https://codeload.github.com/quasar2333/bracelet-admin-skill/tar.gz/refs/tags/v1.5.0 bracelet-admin install workbuddy
```

**用 npm 安装命令行**。包来源为 GitHub 的固定版本，npm 负责安装。安装后可以直接使用 `bracelet-admin`，也可以把技能安装到 Codex、Claude 或兼容 Agent Skills 的目录。

```sh
npm install -g https://codeload.github.com/quasar2333/bracelet-admin-skill/tar.gz/refs/tags/v1.5.0
bracelet-admin install workbuddy
```

**用 Git 或 ZIP 安装**。从 [v1.5.0 发布页](https://github.com/quasar2333/bracelet-admin-skill/releases/tag/v1.5.0) 下载 Source code (zip) 并解压，或者用 Git 获取同一标签。在解压出的目录运行：

```sh
npm ci --ignore-scripts
node scripts/cli.mjs install workbuddy
```

其他宿主将末尾的 `workbuddy` 换成 `codex`、`claude` 或 `agents`。自定义目录使用 `install workbuddy --dir 技能父目录`。若当前对话未发现新技能，在已安装技能列表中启用或开一个新对话。Windows、macOS 和 Linux 的命令相同。WorkBuddy 的技能管理也支持本地导入。[腾讯云技能说明](https://cloud.tencent.com/document/product/1831/134432)

## 检查和安装更新

每条命令启动时向本仓库的 GitHub Releases 最新正式版地址发一个带当前时间戳的 HEAD 请求，减少旧缓存影响，只读版本标签，不传平台网址、会话、照片或设备信息。用 `node scripts/cli.mjs check-update` 可直接看结果。有新版本或暂时无法检查时提示，检查超时后原功能继续运行。检查不会自动安装。

旧版需要先升级一次才有自动检查。确认升级时运行下列命令，原版本会备份到技能父目录的上一级，登录和回执保留。以后将标签替换成已核对的新版本。不要对 Git 源码目录使用安装器。

```sh
npx --yes --package=https://codeload.github.com/quasar2333/bracelet-admin-skill/tar.gz/refs/tags/v1.5.0 bracelet-admin install workbuddy --upgrade
```

## M2 固定网关和现场诊断

学校服务器启用采集登记后，平台管理员和运维管理员用照片清单建档，技能会为已核实的 M2 登记自动采集。支持 01.63.01.00-7466 和 00.63.02.00-7432。学校网关在采集时段按覆盖情况短连、校时，读步数和电量，现场无需常驻电脑。旧表沿用原广播。其他型号或固件须核对采集适配。

未交接只记设备，保留学生原绑定。本人实际领表并核实后，使用 `pair --file checked.json --handover` 预览和确认，从次日起计入学生。重试同一交接不会顺延。详见[照片接入](references/photos.md)。

> 我把这批手环的设备信息照片发给你。先帮我查重建档，把能接学校网关的都登记好。还没发给学生，别改绑定。帮我分清哪些今天传回了数据，哪些还没读到。

> 这批 M2 用学校固定网关。先按清单查今天的网关上报和趋势，分开列出有多次记录的、只有一次的、来源没核实的和没绑定的。不要重绑、校时或用电脑补报。

需要排查蓝牙地址时，按[现场说明](references/windows-m2.md)使用 Windows 10/11 x64 的 `m2 --nearby`。支持 M2 01.63.01.00-7466 和 00.63.02.00-7432 混合清单。首次运行按校验值安装蓝牙组件，也可使用离线组件。

## 管理员接入模式

平台验证的最高管理员可以使用照片建档、按班级和学号绑定、上报与学生趋势核对。有受信任的私有采集器时，还可在 Mac 上预检、分轮采集上传、查询状态、停止批次及单独授权心率测量。用 `status` 查看模式，`guide` 查看能做的事。Mac 采集器仍须在本机另行部署并登记。固件报告不支持锁屏时不会下发锁屏指令。普通账号按平台原有权限操作。

## 可以直接怎么说

- “按这些设备信息照片接入手环。先查重，再引导我填班级和学号，最后查哪些手环真的有数据。”
- “查这批手环的学生趋势。哪些有多次上报，哪些步数增长了，哪些还没有心率？”
- “用这台 Mac 给刚才的 M2 做一次采集预检，告诉我能否上报和检查锁屏支持。”
- “检查这个手环技能有没有新版本。”

详见[照片接入流程](references/photos.md)。照片可以用来建档。运动数据仍需现场兼容的采集服务。技能不向网关下发新设备扫描，不刷手环，也不会仅凭设备型号声称能锁屏。

- “给三年级二班已经绑定手环的学生校时。先让我看人数，执行后告诉我哪些还没成功。”
- “查固定网关最近一次校时批次的进度，列出失败任务。”
- “把这份学生名单导入平台，保留已有数据，把平台返回的导入结果告诉我。”
- “帮我下载本次体检批次的模板。我填好后再导入。”
- “把我能访问的班级和最近的体测记录查出来。”
- “列出我这个账号可以做的全部操作。”

[普通管理员功能目录](references/catalog.md)列出了 41 个菜单页面和菜单外的个人及业务功能。[命令手册](references/commands.md)列出校时、导入、模板、查询、报表和真实页面操作的用法。权限较少的账号会看到较短的清单。

## 登录与退出

使用者直接在平台网页完成登录，本工具只在操作系统当前用户的配置目录保存登录网址、账号编号和会话令牌。密码留在平台原有登录流程中。会话过期后，工具会再次打开登录页；换账号使用 `login`，退出使用 `logout`。公共包中没有预设学校、平台主机、服务器配置或账号。生产网址及登录令牌始终留在使用者本机。优先使用 HTTPS 入口，旧部署的 HTTP 入口只适合可信网络。

安装器只写入选择的技能目录。卸载时先运行 `logout`，再移除技能目录。可按需清理本地操作回执，位置见命令手册。
