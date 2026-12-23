# Docker：overlay2 可写层膨胀与宿主机磁盘排查

## 1. 现象指纹与精确错误码

日志出现 `no space left on device`、`ENOSPC`，镜像拉取、容器启动或写文件失败时，先确认报错路径实际所在挂载点。当前 SOP 适用于 Docker Engine 在 Linux 上使用经典 `overlay2` 驱动的情况；若使用 containerd image store 的 `overlayfs` snapshotter，保留磁盘与容器取证步骤，盘点目录以该存储后端为准。经典 overlay2 的 `copy_up` 会在首次修改镜像层大文件时把该文件复制到容器可写层。容器可写层、镜像共享层、驱动日志、卷和构建缓存分别占用空间。[OverlayFS 存储驱动](https://docs.docker.com/engine/storage/drivers/overlayfs-driver/) [Docker 存储分层](https://docs.docker.com/engine/storage/drivers/)

## 2. 排查决策树与分步只读取证

1. 核对当前 Docker context、存储驱动和 DockerRootDir。在实际守护进程所在主机上对根目录以及报错挂载路径运行 `df -h` 与 `df -i`。两条命令分别查数据块和 inode。数据块尚有余量但 inode 用尽时，先找持续生成小文件的任务；仍要核对卷或绑定挂载是否位于另一块盘。
2. 容量出现陡增时用一次 `docker system df -v` 盘点镜像共享、容器、卷和可见的构建缓存。只选相符容器查 `SizeRw` 与 `LogPath`，以及 `docker diff` 的少量样本。应用数据目录属于挂载时直接按目标卷核对，业务日志写 stdout 时另看日志驱动占用。[Docker 磁盘空间明细](https://docs.docker.com/reference/cli/docker/system/df/) [Docker 文件变更](https://docs.docker.com/reference/cli/docker/container/diff/)
3. `df` 告警且已知目录用量解释不了占用时，先验证是否算错挂载点或叠加共享层，然后针对可疑 PID 核对仍打开的已删除文件。占用在可写层且变更集中于镜像原有的大文件时，核对该进程是否在运行时改写原镜像副本。

```bash
ctr=worker-example
docker context show
docker info --format '{{.Driver}} {{.DockerRootDir}}'
docker_root=$(docker info --format '{{.DockerRootDir}}')
df -h -- "$docker_root"
df -i -- "$docker_root"
docker system df -v
docker inspect --size --format '{{.SizeRw}} {{.SizeRootFs}} {{.HostConfig.LogConfig.Type}} {{.LogPath}}' "$ctr"
docker inspect --format '{{json .Mounts}}' "$ctr"
docker diff "$ctr" | head -n 60
```

只有本地且日志路径存在时，用 `stat` 读取目标文件元数据，不打开日志文件内容。需要排查打开未释放的文件时，用 `lsof -nP -a -p "$pid" +L1`，`pid` 取受影响进程在宿主机的 PID。两项都按实际权限执行。[Docker 日志文件访问约束](https://docs.docker.com/engine/logging/drivers/json-file/) [lsof 链接数过滤](https://lsof.readthedocs.io/en/latest/manpage/)

## 3. 核心指标与参数阈值对照表

| 指标或参数 | 参考值或口径 | 判读 |
| --- | --- | --- |
| 块与 inode 利用率 | 可用 85% 预警、95% 处置作为初始经验值 | 按最差增长速率估算剩余处置时间，先处理快耗尽的一项 |
| `SizeRw` | 容器相对镜像增加或更改数据的大小 | 同一容器短时上升且日志量平稳时查看运行时写入 |
| 镜像 `SHARED SIZE` | 多镜像可共享只读层 | 容器虚拟大小求和会重复计算镜像层 |
| `LogPath` 与挂载卷 | 驱动日志和数据卷单独核对 | 仅观察 `SizeRw` 会漏掉这两类占用 |
| 剩余空间与增长率 | 将故障峰值写入率外推到下一个维护窗口 | 留出镜像解包、轮转和运行时写入的并发空间 |

## 4. 典型日志样本与解读

```text
2026-12-09T04:21:16Z app container=worker-example open /app/cache/model.bin: no space left on device
04:21:17Z df target=/docker-data use=99% avail=620MiB inode_use=12%
04:21:18Z inspect container=worker-example SizeRw=7516192768 log_driver=local
04:21:19Z docker diff C /app/cache/model.bin
```

`target` 对应 Docker 根目录的挂载，`inode_use=12%` 与块容量告警组成同一盘的取证结果。`SizeRw` 为约 7 GiB 的可写层数据，`C` 表示镜像原文件发生变更。如果变更前镜像内的该文件已很大，首写复制是主要候选，仍需检查其他改写路径，并另确认该路径没有挂载数据卷。

## 5. 常见误判反例与止血红线

- 镜像层已存在的大文件在容器内删除后通常由 whiteout 遮蔽，底层镜像空间仍占用。围绕该文件的重复重建也可能持续放大镜像或缓存占用。
- `RECLAIMABLE` 为 Docker 的资源统计口径。删之前逐项核对引用、卷业务归属与回滚用途。磁盘告警期间禁止直接删除 overlay2 目录、截断守护进程日志文件或执行全局清理。
- 卷或旧镜像承载唯一副本时优先扩盘或减少目标任务写入。保留必要取证，避免在 I/O 已告警时反复全盘递归扫描。

## 6. 根治方案与恢复验收标准

把持续写入的大文件迁到具有容量策略和备份的卷或合适的绑定挂载。若属日志膨胀，在单实例按业务保留需求试配轮转并核实已生效的驱动；已有容器需要按配置重新创建后才能应用新驱动设置。切换前核对目标文件校验和、权限及最后写入时间，保留原镜像摘要与已验证备份；仅在确认灰度数据可恢复时回滚原挂载。[Docker 日志配置生效时点](https://docs.docker.com/engine/logging/configure/)

复跑一次原写入流程，确认预期文件落在目标卷、原容器 `SizeRw` 增速回到基线、块和 inode 低于本机告警线。至少覆盖原任务并发和一个轮转窗口，校验无新增 ENOSPC、业务读写成功且主机有下次发布的空间余量。
