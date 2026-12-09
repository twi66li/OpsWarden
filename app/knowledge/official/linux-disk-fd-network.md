# Linux：磁盘 / inode 耗尽、文件句柄上限与端口 DNS 排查

## 1. 现象指纹与精确错误码

`No space left on device` 对应 `ENOSPC`，先查失败路径所在文件系统的块和 inode。`Too many open files` 通常对应进程打开文件上限 `EMFILE`，带 `in system` 的 `ENFILE` 走系统级文件表。`Address already in use` 对应绑定失败 `EADDRINUSE`，检查地址、端口、协议和监听者。`Temporary failure in name resolution` 常是 `getaddrinfo` 返回 `EAI_AGAIN`。保留精确错误及关联时间、PID 和路径或目标地址。[open 错误码](https://man7.org/linux/man-pages/man2/open.2.html) [bind](https://man7.org/linux/man-pages/man2/bind.2.html) [getaddrinfo](https://man7.org/linux/man-pages/man3/getaddrinfo.3.html)

## 2. 排查决策树与分步只读取证

1. 对失败路径或最近存在的父目录查挂载点、剩余块和 inode。inode 先耗尽时找大量生成小文件的任务；块耗尽时结合增长速度查日志、临时文件或批量写入。若磁盘满但目录统计解释不了占用，对受影响进程查已删除仍打开的文件。[df](https://man7.org/linux/man-pages/man1/df.1.html) [lsof](https://lsof.readthedocs.io/en/latest/manpage/)
2. 句柄问题查 `/proc/<pid>/limits` 和同 PID 的句柄计数。`ulimit -n` 是当前 shell 的软限制。确认能够读取 `fd` 目录后再使用计数。若为 `ENFILE`，对照 `file-nr` 的分配量与上限并保留两次间隔结果；检查 socket、文件或管道哪类占用持续上涨。[进程 limits](https://man7.org/linux/man-pages/man5/proc_pid_limits.5.html) [内核句柄参数](https://docs.kernel.org/admin-guide/sysctl/fs.html)
3. 在服务所在网络命名空间查监听地址与进程归属。进程信息可能需要额外授权。域名错误时在原调用环境执行 `getent hosts`，对照同一时刻正常域名、解析错误和 `resolv.conf`。`getent` 走系统 NSS，应用若自带解析器需另核对其连接配置。[ss](https://man7.org/linux/man-pages/man8/ss.8.html) [getent](https://man7.org/linux/man-pages/man1/getent.1.html)

```bash
path=/srv/example/data
pid=12345
host=db.example.invalid
findmnt --target "$path" -o TARGET,SOURCE,FSTYPE,OPTIONS
df -h -- "$path"
df -i -- "$path"
ulimit -n
grep -F 'Max open files' "/proc/$pid/limits"
ls -1 "/proc/$pid/fd" | wc -l
cat /proc/sys/fs/file-nr
lsof -nP -a -p "$pid" +L1
ss -lntp 'sport = :8080'
getent hosts "$host"
```

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 参考口径 | 判断条件 |
| --- | --- | --- |
| 块／inode 使用率 | 85% 预警、95% 升级作为初始经验阈值 | 以增长速度和耗尽时间排序，100% 时确认受影响挂载 |
| 进程 FD／soft limit | 80% 可作为经验告警 | 同负载持续增长时按资源类别找创建路径 |
| `file-nr` 第一／第三列 | 分配的文件句柄数／系统最大值 | 用于 `ENFILE`；现代 Linux 的第二列通常为 0 |
| TCP 监听地址 | 比较预期的进程、IP 和端口 | 分类核对回环、IPv4/IPv6 通配和实际命名空间 |
| 名称解析成功率 | 对照原应用同环境的健康窗口 | 记录失败时刻和返回地址，偶发失败另查上游日志 |

## 4. 典型日志样本与解读

```text
07:51:02Z writer-example error=ENOSPC path=/srv/example/data/job-01
07:51:04Z df target=/srv/example/data avail=11GiB inode_used=100%
07:52:42Z worker-example pid=12345 error=EMFILE syscall=accept4
07:52:43Z process_limits pid=12345 open_files=4096 soft=4096 hard=8192
07:53:10Z resolver-example target=db.example.invalid error="Temporary failure in name resolution"
```

上述为三组互相独立的脱敏样例。块还有 11 GiB、inode 使用率 100% 指向文件数量耗尽。`accept4` 显示在接收连接时达到 4096 的软上限，应查连接未关闭和并发尖峰。最后一行是该次解析失败，需查同环境解析器和时序。

## 5. 常见误判反例与止血红线

- 目录下看不到原日志时，进程仍可能持有文件。用 `lsof +L1` 对齐挂载与 PID，确认应用支持的日志重新打开方式，避免直接操作其持有的业务数据。
- 由 systemd 或容器管理时，以实际进程限制为准。登录 shell 的 `ulimit` 变化不会直接更新该服务。
- 端口冲突先确认监听进程用途及流量，避免直接强杀。解析失败时先修证实有问题的上游，避免全机覆盖 DNS 或用固定 IP 绕过服务发现。

## 6. 根治方案与恢复验收标准

按根因控制目标目录文件生成和保留、修复文件与 socket 关闭路径，或恢复正确的监听和 DNS 配置。先记录原限制、监听和解析源，在单实例验证。回滚配置后核实生效的进程限制与监听。

按原路径写入获批样例，或重跑原网络访问。比对同挂载块和 inode、同 PID 的 FD 增量、监听归属和同环境解析。覆盖一次原峰值或日志轮转后，确认无新错误且余量回到本机基线。
