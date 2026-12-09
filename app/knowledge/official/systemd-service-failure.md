# systemd：Linux 服务启动失败与重启循环排查

## 1. 现象指纹与精确错误码

`systemctl status` 显示 `failed`、`activating (auto-restart)` 或 `Start request repeated too quickly` 时，记录单元名、机器、启动轮次和时间。`status=203/EXEC` 表示执行命令失败，可能是路径、权限或解释器问题。`status=217/USER` 表示无法确定或切换用户身份，也可能涉及用户命名空间。`Result=start-limit-hit` 说明达到了启动频率限制，查更早的首个退出原因。[进程退出状态](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html) [启动限制](https://www.freedesktop.org/software/systemd/man/latest/systemd.unit.html)

## 2. 排查决策树与分步只读取证

1. 查看 `ActiveState`、`SubState`、`Result`、`ExecMainCode`、`ExecMainStatus`、`MainPID` 和 `NRestarts`，缩窄日志窗口找第一次失败。`Failed at step EXEC` 时核对 `ExecStart` 路径、服务用户的文件与目录权限、解释器及挂载是否有 `noexec`。`Failed at step USER` 时核对 `User=`、名称解析和凭据变更。
2. 若已运行主进程且退出码是应用自报，找首个配置、依赖或监听错误。若为启动超时，核对 `TimeoutStartSec`、`Type=notify` 的就绪信号和冷启动基线。出现 `Dependency failed` 时沿实际依赖找最早错误；`After=` 只设置顺序。[service 启动语义](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)
3. 核对 `systemctl cat` 的主单元和 drop-in 与 manager 的加载状态。`NeedDaemonReload=yes` 时记录磁盘配置尚未同步。机器曾重启则按日志留存选择正确 boot。分享单元或日志时清除 `Environment`、命令行和路径内的凭据。[systemctl](https://www.freedesktop.org/software/systemd/man/latest/systemctl.html) [journalctl](https://www.freedesktop.org/software/systemd/man/latest/journalctl.html)

```bash
unit=worker-example.service
systemctl status "$unit" --no-pager
systemctl show "$unit" -p ActiveState -p SubState -p Result -p ExecMainCode -p ExecMainStatus \
  -p MainPID -p NRestarts -p Restart -p StartLimitIntervalUSec -p StartLimitBurst \
  -p FragmentPath -p DropInPaths -p NeedDaemonReload
journalctl -b -u "$unit" --utc --since '15 min ago' -o short-iso-precise --no-pager -n 120
systemctl cat "$unit"
```

## 3. 核心指标与参数阈值对照表

| 字段或参数 | 参考口径 | 判断条件 |
| --- | --- | --- |
| `203/EXEC` 或 `217/USER` | systemd 启动步骤对应的失败状态 | 用 `Failed at step ...` 详情区分应用自报状态 |
| StartLimitIntervalSec／StartLimitBurst | 取单元及管理器实际值 | 指定区间内超过启动次数上限会阻止再起 |
| RestartSec／NRestarts | 看实际策略与本轮增量 | 5 分钟增加 3 次可作经验告警，仍按首次失败归因 |
| TimeoutStartSec | 对照本服务冷启动与依赖基线 | 确认启动卡在哪一步再定时限 |
| MainPID／业务探测 | 常驻服务 PID 应稳定，业务达标 | oneshot 可能成功后 inactive，按单元类型判定 |

## 4. 典型日志样本与解读

```text
08:14:10.022000Z host-example systemd[12345]: worker-example.service: Failed at step EXEC spawning /opt/example/bin/worker: Permission denied
08:14:10.023000Z host-example systemd[1]: worker-example.service: Main process exited, code=exited, status=203/EXEC
08:14:14.100000Z host-example systemd[1]: worker-example.service: Start request repeated too quickly.
08:14:14.102000Z host-example systemd[1]: worker-example.service: Failed with result 'start-limit-hit'.
```

脱敏样例中 `EXEC`、`Permission denied` 指到命令拉起阶段，再查文件、父目录、挂载或安全策略的具体拒绝。`code=exited` 为进程退出形态，`203/EXEC` 是解码后的状态。后两行记录重启频率限制与本轮管理器结果，应向前找首次错误。

## 5. 常见误判反例与止血红线

- `enabled` 指单元的启用关系，当前运行看 `ActiveState` 和实际业务请求。读取原文件后还需看后置的 drop-in 是否覆盖参数。
- 登录 shell 能手工启动时，核对服务用户、工作目录和沙箱设置。避免为了处理权限错误就改为 root 或全面放开权限。
- 避免反复 restart、提高启动频率上限或清除 failed 状态掩盖原错。保存原单元、drop-in、依赖和日志。

## 6. 根治方案与恢复验收标准

修复实际用户、路径、依赖或环境。保留原配置；有已批准的 unit 变更时先 daemon-reload，再仅重启目标服务。若验证失败，恢复原单元内容与 drop-in 后重新加载，核对 `NeedDaemonReload` 和新的 MainPID。

常驻服务达到 `active (running)`，跨原故障窗口后 `NRestarts` 无新增，PID 稳定。在同一入口复测状态码和延迟。oneshot 需核实退出状态、预期输出及新增错误。
