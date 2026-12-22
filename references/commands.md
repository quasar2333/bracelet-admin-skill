# 命令手册

Windows 上已绑定的 M2 使用 [Windows 现场试测](windows-m2.md) 的 `m2` 命令，最高管理员也可用。禁止走旧表校时或重新绑定。

以下用 `bracelet-admin` 代表 npm 安装的命令。WorkBuddy 也可直接执行已安装技能的 `node scripts/cli.mjs`。所有结果以 JSON 输出。命令失败返回非零退出码。需要保存的结果用 `--out 新文件`，已有文件会被保护。

用 `check-update` 查 GitHub 正式发布版。每次命令自动检查，异常或新版提示写到标准错误，业务结果仍用标准输出。照片、绑定、真实上报核对命令见[照片接入流程](photos.md)。

最高管理员模式 onboarding_admin 支持照片流程、接入所需的 classes、students、devices、bindings 查询，以及本机 gateway 适配器。其余通用业务命令适用于有对应权限的普通账号。使用 `gateway --status` 和 `gateway --stop` 管理已登记的本机批次，参数和回执见[Mac 网关](photos.md#mac-网关)。

兼容 M2 的 `enroll --file checked.json` 会预览建档及自动采集登记。实际领表且身份核实后用 `pair --file checked.json --handover` 预览交接，两项均由 `apply 预览号` 提交。生效日以回执为准。用 `verify --file checked.json --trend` 区分设备上报和学生记录。

## 账号和目录

| 命令 | 作用 |
| --- | --- |
| `status` | 无配置返回 unconfigured；过期为 expired；就绪为 ready；网络故障单独报错 |
| `login [--url 平台登录页]` | 在独立浏览器窗口登录，也可通过本机环境变量 BRACELET_PLATFORM_URL 提供入口 |
| `guide` | 列出当前账号的分组、能导入的表格和示例问法 |
| `catalog [页面键]` | 返回当前模式支持的菜单与操作权限 |
| `logout` | 退出并移除本地会话 |

登录窗口需在使用者的桌面启动。登录页处理验证码和密码加密。每次操作会重新读取服务器身份和权限。Windows 会话文件保存在当前用户的 LocalAppData 下，其他系统在 XDG_CONFIG_HOME 或用户的 .config 下，子目录均为 bracelet-admin-skill。可用 BRACELET_CONFIG_DIR 选择私有目录。切勿上传该目录，操作回执保存在其中的 operations 子目录。

## 校时与批次

```sh
bracelet-admin query classes --filter className=二班
bracelet-admin query students --filter classId=123 --size 100 --out students.json
bracelet-admin query watches --filter studentNo=示例学号
bracelet-admin sync --class-id 123
bracelet-admin sync --students 101,102
bracelet-admin sync --fixed
bracelet-admin apply 预览号
bracelet-admin receipt 预览号
bracelet-admin query batches --filter taskType=TIME_SYNC
bracelet-admin batch 批次号
bracelet-admin batch 批次号 --tasks --offset 0 --out tasks.json
```

学生 ID 取自列表，学号是另一个字段。指定班级时可以直接传班级 ID，工具会核对年级和班级，在本账号可见的手环清单中逐页找出已绑定的学生。预览列出人数和学生 ID。提交前复查已选学生与设备的绑定。固定网关批次的实际设备范围由平台生成。平台回执里的 batchNo 是查批次用的编号，预览号用于查本机提交记录。任务明细每页 50 条。依据平台状态报告成功、等待、失败和部分成功；单个命令受理后可查手环状态及网页历史记录。

## 五种 Excel 导入

| 类型 | 表格 | 平台匹配或更新方式 |
| --- | --- | --- |
| students | 学生名单 | 使用学生模板，已有数据更新开关默认关闭 |
| devices | 设备清单 | 使用设备模板，已有数据更新开关默认关闭 |
| users | 系统用户 | 使用用户模板，已有数据更新开关默认关闭 |
| fitness | 学生体测 | 通过学号匹配，覆盖已有成绩需额外权限 |
| health | 批次学生体检 | 模板及导入均须给出批次 ID，仅更新该批次名单中的学生；空白单元格保留原值 |

```sh
bracelet-admin template students --out 学生模板.xlsx
bracelet-admin import students --file 填好的名单.xlsx
bracelet-admin query health-batches
bracelet-admin template health --batch 123 --out 体检模板.xlsx
bracelet-admin import health --batch 123 --file 体检结果.xlsx
bracelet-admin apply 预览号
```

只有用户明确同意更新已有数据时才加 `--overwrite`。预览绑定平台、账号、文件 SHA-256 和覆盖设置，有效期一天；同一预览只能提交一次。服务端可能在错误返回前已处理部分行。以回执和平台实际记录核对成功、冲突及未处理项，再决定后续操作。含有示例行的平台模板在导入前应替换示例数据。

## 查询和报表

`query 类型 [--filter 字段=值] [--page 页码] [--size 每页条数] [--out 文件]`。可重复传入不同的筛选字段，每页 1 至 200 条，默认 20 条。

| 类型 | 可用字段 |
| --- | --- |
| classes | className、gradeName |
| students | studentNo、studentName、classId、gradeName、status |
| devices | deviceNo、status |
| bindings | studentId、deviceId、bindStatus、studentName、deviceNo |
| watches | studentNo、studentName、mac、initStatus、timeSyncStatus、manualCommandStatus |
| batches | batchNo、taskType、triggerType、batchStatus |
| fitness | keyword、gradeName、classId、gender |
| health-batches | batchName、batchCode、status、schoolYear、semester |
| health | batchId（必填）、classId、keyword、gradeName、gender、examStatus、resultStatus |

具有全校体育报表导出权限时，使用 `report --out 体育报告.xlsx`；CLI 先向平台查询该账号的专项导出权限。列表接口保留平台自己的分页与字段格式。涉及学生或账号的明细优先通过文件交付，避免将整份数据贴进对话。

## 使用真实页面控件

`page 页面键` 在已验证的会话中打开菜单并读取可见控件；`home` 和 `profile` 分别为驾驶舱和个人中心。页面键从 `catalog` 读取。例如 `page biz/deviceInfo`。无参数的页面读取会拦截写请求。

`page 页面键 --steps steps.json` 预览动作；加 `--read-only` 执行查询并拦截网页写请求，加 `--apply` 执行已授权的真实操作。预览不执行步骤。每次命令从指定菜单新开页面，涉及弹窗的操作放在同一份步骤里。结果包含已执行步数、定向读取的文字、末尾的可见控件、被拦截写请求数。若查询本身用 POST，需先核对该控件的实际用途。界面按钮根据实际平台版本、当前数据与账号授权显示。

步骤支持 click、fill、select（原生下拉框）、check、uncheck、wait、read 和 download。下载步骤用 out 指定一个新文件，例如 `{"action":"download","target":{"role":"button","name":"导出"},"out":"导出.xlsx"}`。每一步使用 role/name、label、placeholder 或 text 精确匹配控件；用 within 限定某行或对话框。组件下拉框可依次点输入框和选项。输入内容可能敏感，步骤文件保存在当前用户的私有工作目录。这个示例需要把标签替换成实际页面显示的文字：

```json
[
  {"action":"fill","target":{"placeholder":"请输入设备编号"},"value":"示例编号"},
  {"action":"click","target":{"role":"button","name":"查询"}},
  {"action":"read","target":{"role":"table"}}
]
```

写入后增加等待成功提示或读取对应行的步骤，并通过独立查询验证结果。控件名称不唯一时，用对话框或行限定；定位失败时当前步骤会停止。文件上传、模板下载和全校报表优先使用相应的专用命令。需要打印、拖拽沙盘、使用开发工具或其他交互型控件时，可在用户的普通账号平台页面使用宿主浏览器操作。
