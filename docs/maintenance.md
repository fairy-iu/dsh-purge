# 手机分支维护可靠性

维护标识：`mobile-reliability-20261203-r1`。沿用上游版本号 `1.1.73`，以独立维护标识和文件摘要区分本地改动。

## 更新来源与定制保护

本分支声明来源 `fairy-iu/dsh-purge` / `master`，更新模式为 `preview-only`，带 `mobile-native` 定制标记。整包覆盖保持锁定；`force` 也遵循来源、定制和本地改动检查。默认预览只读本地信息，不联网、不更新、不重新应用、不重启。

```sh
node bin/dsh-purge-maintenance.js update-preview
```

预览里的 `files` 是候选覆盖范围，并非远端差异。只有显式的 `resolveRemote:true` API 调用才查询远端身份和完整提交 SHA；保护状态仍保留。

## 状态与回执

```sh
node bin/dsh-purge.js --status --json
```

若 CLI 的宿主自动发现尚未定位本机安装，可显式设置 `DSH_BASE` 为实际 `@deepseek-ai` 包目录；原生面板会先检查已知本机目录。

`patch_details` 是新的文件证据口径：`applied`、`pending`、`partial`、`drifted`、`no_needle`、`no_file`、`no_pkg`、`na`、`unknown`。每行附原因、建议和目标证据。旧 `patch_status` 等字段保留兼容。明确不存在的可选安装层不会拖累其他已核实文件；读取错误、文件缺失仍影响结论。

扫描声明 `coverage:enumerated-targets`：结论针对实际枚举到的目标和明确探测的包候选，不承诺发现所有未登记副本。文件标记不证明运行行为或模型输出效果。

原生面板仅在有人订阅时扫描，多个订阅共享一次扫描和一个定时器；关闭面板后停止轮询，扫描中的旧订阅结果也会丢弃。空闲间隔 45 秒，明确启动操作后间隔 1 秒。运行代码与磁盘代码分别显示；磁盘变化只提示待重载。

点击原有应用／还原动作后，`$DSH_HOME/dsh-purge/maintenance-receipt.json` 保存操作编号、真实退出码、信号、时间、错误摘要和有界输出。`exit 0` 记为 `completed_unverified`，进程消失且缺完成回执记为 `unknown`。只允许终止当前实例持有的子进程。跨进程原子锁防止重复启动；未知旧锁保留现场，等待人工核对，不按时间强抢。

## 显式快照、校验与恢复

快照只处理计划中列明的文件，没有默认宿主目录。例子中的路径和身份需替换为实际维护目标：

```json
{
  "storageRoot": "/absolute/maintenance-storage",
  "host": {
    "root": "/absolute/plugin-root",
    "id": "dsh-purge",
    "version": "1.1.73",
    "revision": "explicit-original-revision"
  },
  "files": ["package.json", "lib/mobile.js"],
  "snapshotId": "UUID-returned-by-create",
  "expected": [
    {"path": "package.json", "sha256": "CURRENT-64-HEX-SHA256"},
    {"path": "lib/mobile.js", "sha256": "CURRENT-64-HEX-SHA256"}
  ]
}
```

创建时省略 `snapshotId` 自动生成 UUID，或提供有效 UUID。包管理器使用硬链接安装时，计划可显式加 `"allowHardlinks":true`，允许只读捕获源文件与核对当前目标；备份对象继续要求独立普通文件，恢复采用原子替换，不改动其他硬链接别名。默认保持严格检查。文件不存在时需显式使用 `{ "path":"lib/new.js", "allowMissing":true }`。创建完成后将返回的 UUID 填入计划，再做校验和恢复。`host` 是快照捕获时登记的身份，后续操作必须一致。

```sh
node bin/dsh-purge-maintenance.js snapshot-create --plan /absolute/plan.json
node bin/dsh-purge-maintenance.js snapshot-verify --plan /absolute/plan.json
node bin/dsh-purge-maintenance.js snapshot-restore --plan /absolute/plan.json --dry-run
node bin/dsh-purge-maintenance.js snapshot-restore --plan /absolute/plan.json
```

快照记录 SHA256、rwx 权限和修改时间；恢复前先校验整批备份，检查宿主身份与当前文件摘要，恢复后复验。已与快照完全一致的文件跳过；其他文件必须提供 `expected` 当前摘要，`sha256:null` 明确表示当前应不存在。当前摘要失配时停止，保留新改动。

每个文件原子替换，多文件批次不是全有全无事务。中途失败会返回 `partial`、`touched`、`restored`、`failed`、`conflicts`、`notAttempted`，不会把失败记录为恢复成功。默认预算 64 MiB / 1000 项，不包含 uid/gid、ACL 或扩展属性。`--dry-run` 不修改目标，但会获取并释放合作式维护锁。

## 验证

```sh
node --test test/*.test.mjs
```

测试覆盖：安装布局分类、缺失／不可读文件、并发抢锁、回执未知状态、订阅释放、相同版本代码变化、离线更新保护、摘要损坏、恢复冲突、0755 权限恢复及中途失败。测试使用临时目录、虚构文本和替代进程；不运行真实宿主应用／还原动作。
